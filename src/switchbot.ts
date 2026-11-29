import crypto from 'crypto';

import type { SwitchBotConfig } from './types.ts';

// SwitchBot Cloud API (OpenAPI v1.1) client.
// https://github.com/OpenWonderLabs/SwitchBotAPI

const BASE_URL = 'https://api.switch-bot.com/v1.1';

type ApiResponse<T> = {
    statusCode: number;
    message: string;
    body?: T;
};

function signedHeaders(config: SwitchBotConfig): Record<string, string> {
    const t = Date.now().toString();
    const nonce = crypto.randomUUID();
    const sign = crypto
        .createHmac('sha256', config.secret)
        .update(Buffer.from(config.token + t + nonce, 'utf-8'))
        .digest('base64');
    return {
        Authorization: config.token,
        sign,
        t,
        nonce,
        'Content-Type': 'application/json; charset=utf8',
    };
}

// Retry policy. The router may be rebooted (e.g. 04:00) and the internet is gone for several
// minutes; requests are retried until `maxWaitMs` has passed since the first attempt, then fail.
export type HttpOptions = {
    /** Timeout of each attempt, in milliseconds. */
    timeoutMs: number;
    /** Give up after this long in total (all attempts and waits), in milliseconds. */
    maxWaitMs: number;
    /** Wait before the first retry, in milliseconds (doubled each time, at most 30 s). */
    retryDelayMs: number;
};

export const DEFAULT_HTTP: HttpOptions = { timeoutMs: 15_000, maxWaitMs: 15 * 60_000, retryDelayMs: 2_000 };

let http: HttpOptions = DEFAULT_HTTP;

export function setHttpOptions(options: HttpOptions): void {
    http = options;
}

const MAX_DELAY_MS = 30_000;
// SwitchBot body statusCode: 161 / 171 = device (hub) offline, 190 = device internal error.
// They can clear up by themselves after the network comes back.
const RETRYABLE_STATUS_CODES = new Set([161, 171, 190]);

async function request<T>(
    config: SwitchBotConfig,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
): Promise<T> {
    const label = `SwitchBot ${method} ${path}`;
    const startedAt = Date.now();

    for (let attempt = 1; ; attempt++) {
        let reason: string;
        let retryable: boolean;
        let waitMs = Math.min(http.retryDelayMs * 2 ** (attempt - 1), MAX_DELAY_MS);

        try {
            // Signed again for every attempt (new timestamp and nonce)
            const response = await fetch(BASE_URL + path, {
                method,
                headers: signedHeaders(config),
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(http.timeoutMs),
            });
            if (response.ok) {
                const json = (await response.json()) as ApiResponse<T>;
                if (json.statusCode === 100) {
                    if (attempt > 1) {
                        console.info(`[INFO] ${label}: succeeded on attempt ${attempt} (${Date.now() - startedAt} ms)`);
                    }
                    return json.body as T;
                }
                reason = `statusCode ${json.statusCode}: ${json.message}`;
                retryable = RETRYABLE_STATUS_CODES.has(json.statusCode);
            } else {
                reason = `HTTP ${response.status} ${response.statusText}`;
                retryable = response.status === 429 || response.status >= 500;
                const retryAfter = Number(response.headers.get('retry-after'));
                if (Number.isFinite(retryAfter) && retryAfter > 0) {
                    waitMs = Math.min(retryAfter * 1000, MAX_DELAY_MS);
                }
                await response.body?.cancel();
            }
        } catch (error) {
            // Network down (DNS, connection refused/reset), timeout
            retryable = true;
            reason =
                error instanceof Error
                    ? error.name === 'TimeoutError'
                        ? `timeout (${http.timeoutMs} ms)`
                        : `${error.name}: ${error.message}`
                    : String(error);
        }

        const elapsed = Date.now() - startedAt;
        if (!retryable) {
            throw new Error(`[ERROR] ${label}: ${reason}`);
        }
        if (elapsed + waitMs > http.maxWaitMs) {
            throw new Error(`[ERROR] ${label}: ${reason} (gave up after ${attempt} attempts, ${Math.round(elapsed / 1000)} s)`);
        }
        console.warn(`[WARN] ${label}: ${reason}; retrying in ${waitMs} ms (attempt ${attempt + 1}, ${Math.round(elapsed / 1000)} s elapsed)`);
        await Bun.sleep(waitMs);
    }
}

export type DeviceList = {
    deviceList: { deviceId: string; deviceName: string; deviceType: string }[];
    infraredRemoteList: { deviceId: string; deviceName: string; remoteType: string }[];
};

export function getDevices(config: SwitchBotConfig): Promise<DeviceList> {
    return request<DeviceList>(config, 'GET', '/devices');
}

// Returns true/false when the device reports its power state, null when it doesn't
// (e.g. infrared remote lights have no status) or the lookup fails.
export async function getPower(config: SwitchBotConfig, deviceId: string): Promise<boolean | null> {
    try {
        const status = await request<{ power?: string }>(
            config,
            'GET',
            `/devices/${encodeURIComponent(deviceId)}/status`,
        );
        if (status?.power === 'on') return true;
        if (status?.power === 'off') return false;
        return null;
    } catch (error) {
        console.error(`[ERROR] Could not read the power state of ${deviceId}:`, error);
        return null;
    }
}

export async function setPower(
    config: SwitchBotConfig,
    deviceId: string,
    on: boolean,
): Promise<void> {
    await request(config, 'POST', `/devices/${encodeURIComponent(deviceId)}/commands`, {
        command: on ? 'turnOn' : 'turnOff',
        parameter: 'default',
        commandType: 'command',
    });
}
