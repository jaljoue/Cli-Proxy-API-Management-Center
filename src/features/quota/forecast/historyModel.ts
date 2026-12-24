/**
 * Locally recorded quota history.
 *
 * The management API only reports the current quota, never past values, so the page keeps its own
 * samples: one per limit each time a credential's quota loads. Pure functions only; persistence
 * lives in useQuotaHistoryStore.ts.
 */

import { DAY_MS, MINUTE_MS } from '@/utils/time/durations';

/** The chart starts at most a week back; the second week covers its trailing burn rate. */
export const HISTORY_RETENTION_MS = 14 * DAY_MS;
const MAX_SAMPLES = 1000;
/** Upstreams recompute reset instants per response, so the same window jitters slightly. */
const RESET_JITTER_MS = 5 * MINUTE_MS;

/** Stored as a tuple to keep localStorage small: [observedAtMs, remaining 0..100, resetAtMs]. */
export type QuotaSample = [at: number, remaining: number, resetAt: number | null];

export interface QuotaHistorySeries {
  label: string;
  periodHours: number | null;
  primary: boolean;
  samples: QuotaSample[];
}

/** Meter id -> series, for one credential. */
export type CredentialHistory = Record<string, QuotaHistorySeries>;
/** `historyKey(type, cacheKey)` -> credential history. */
export type QuotaHistory = Record<string, CredentialHistory>;

export interface QuotaReading {
  key: string;
  meterId: string;
  label: string;
  periodHours: number | null;
  primary: boolean;
  remaining: number;
  resetAtMs: number | null;
}

export const historyKey = (type: string, cacheKey: string) => `${type}:${cacheKey}`;

const sameWindow = (a: number | null, b: number | null) =>
  a === null || b === null ? a === b : Math.abs(a - b) <= RESET_JITTER_MS;

/** Append one sample. A flat run keeps only its two endpoints. */
export function appendSample(samples: readonly QuotaSample[], next: QuotaSample): QuotaSample[] {
  const last = samples[samples.length - 1];
  if (last && next[0] <= last[0]) return [...samples];
  const previous = samples[samples.length - 2];
  const flat =
    last &&
    previous &&
    last[1] === next[1] &&
    previous[1] === next[1] &&
    sameWindow(last[2], next[2]) &&
    sameWindow(previous[2], next[2]);
  return [...(flat ? samples.slice(0, -1) : samples), next].slice(-MAX_SAMPLES);
}

/** Record readings taken at `now` and drop everything past retention. */
export function recordReadings(
  history: QuotaHistory,
  readings: readonly QuotaReading[],
  now: number
): QuotaHistory {
  const next = pruneHistory(history, now);
  readings.forEach(
    ({ key, meterId, label, periodHours, primary, remaining, resetAtMs }: QuotaReading) => {
      const credential = next[key] ?? {};
      next[key] = {
        ...credential,
        [meterId]: {
          label,
          periodHours,
          primary,
          samples: appendSample(credential[meterId]?.samples ?? [], [now, remaining, resetAtMs]),
        },
      };
    }
  );
  return next;
}

export function pruneHistory(history: QuotaHistory, now: number): QuotaHistory {
  const cutoff = now - HISTORY_RETENTION_MS;
  const next: QuotaHistory = {};
  Object.entries(history).forEach(([key, credential]) => {
    const kept = Object.entries(credential)
      .map(([id, series]): [string, QuotaHistorySeries] => [
        id,
        { ...series, samples: series.samples.filter(([at]) => at >= cutoff) },
      ])
      .filter(([, series]) => series.samples.length > 0);
    if (kept.length > 0) next[key] = Object.fromEntries(kept);
  });
  return next;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSample = (value: unknown): value is QuotaSample =>
  Array.isArray(value) &&
  Number.isFinite(value[0]) &&
  Number.isFinite(value[1]) &&
  (value[2] === null || Number.isFinite(value[2]));

/** Browser storage is untrusted: keep only entries with the expected shape. */
export function parseHistory(raw: unknown): QuotaHistory {
  if (!isRecord(raw)) return {};
  const history: QuotaHistory = {};
  Object.entries(raw).forEach(([key, credential]) => {
    if (!isRecord(credential)) return;
    Object.entries(credential).forEach(([id, series]) => {
      if (!isRecord(series) || !Array.isArray(series.samples)) return;
      const samples = series.samples.filter(isSample);
      if (samples.length === 0) return;
      history[key] = {
        ...history[key],
        [id]: {
          label: typeof series.label === 'string' ? series.label : id,
          periodHours: typeof series.periodHours === 'number' ? series.periodHours : null,
          primary: series.primary === true,
          samples,
        },
      };
    });
  });
  return history;
}
