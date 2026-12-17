/**
 * Reduced telemetry server metrics route (`GET /telemetry/metrics`).
 */

import { buildMetricsPayload, type MetricsPayload, unavailablePayload } from "../metrics";
import { type Env, jsonResponse, WORKER_USER_AGENT } from "./shared";

const METRICS_CACHE_TTL_SECONDS = 15;
const METRICS_CACHE_CONTROL = `public, max-age=${METRICS_CACHE_TTL_SECONDS}`;
const DEFAULT_TELEMETRY_URL = "https://vt-autoboat-telemetry.uk";
const TELEMETRY_UPSTREAM_TIMEOUT_MS = 5_000;

interface MetricsCacheEntry {
    storedAt: number;
    payload: MetricsPayload;
}

const metricsCache = new Map<string, MetricsCacheEntry>();

/** Drop cached metrics payloads. Used by tests to isolate runs. */
export function clearMetricsCache(): void {
    metricsCache.clear();
}

function telemetryBaseUrl(env: Env): string {
    return (env.TELEMETRY_URL || DEFAULT_TELEMETRY_URL).replace(/\/+$/, "");
}

function readMetricsCache(base: string, now: Date): MetricsPayload | null {
    const entry = metricsCache.get(base);
    if (!entry?.payload.ok) return null;
    if (now.getTime() - entry.storedAt >= METRICS_CACHE_TTL_SECONDS * 1_000) {
        metricsCache.delete(base);
        return null;
    }
    return entry.payload;
}

function writeMetricsCache(base: string, now: Date, payload: MetricsPayload): void {
    if (metricsCache.size >= 16 && !metricsCache.has(base)) {
        metricsCache.clear();
    }
    metricsCache.set(base, { storedAt: now.getTime(), payload });
}

async function fetchTelemetryMetrics(base: string, now: Date): Promise<MetricsPayload> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TELEMETRY_UPSTREAM_TIMEOUT_MS);
    try {
        const res = await fetch(`${base}/metrics`, {
            method: "GET",
            headers: { Accept: "text/plain", "User-Agent": WORKER_USER_AGENT },
            signal: controller.signal,
        });
        if (!res.ok) return unavailablePayload(now);

        return buildMetricsPayload(await res.text(), now);
    } catch {
        return unavailablePayload(now);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * `GET /telemetry/metrics` -- a reduced view of the telemetry server's metrics.
 */
export async function handleGetTelemetryMetrics(env: Env, now: Date): Promise<Response> {
    const base = telemetryBaseUrl(env);
    const cached = readMetricsCache(base, now);
    if (cached) {
        return jsonResponse(cached, { status: 200, headers: { "Cache-Control": METRICS_CACHE_CONTROL } }, env);
    }

    const payload = await fetchTelemetryMetrics(base, now);

    if (payload.ok) {
        writeMetricsCache(base, now, payload);
    }

    return jsonResponse(
        payload,
        { status: 200, headers: { "Cache-Control": payload.ok ? METRICS_CACHE_CONTROL : "no-store" } },
        env,
    );
}
