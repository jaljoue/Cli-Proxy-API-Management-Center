/**
 * Pooled quota history and forecast.
 *
 * Every account's quota is a piecewise-linear line: it falls with use and jumps back to 100 at a
 * reset. Lines are lists of segments, so a jump is just two segments that meet at one instant with
 * different values, and a gap is a stretch no segment covers. The pool is the sum of those lines.
 *
 * Pure: `now` is always passed in.
 */

import { DAY_MS, HOUR_MS, MINUTE_MS } from '@/utils/time/durations';
import type { QuotaProviderType } from '../providers/types';
import type { TimelineMode } from '../quotaTimelineModel';
import type { QuotaHistorySeries } from './historyModel';

export const BURN_WINDOWS = [1, 3, 6] as const;
export type BurnWindow = (typeof BURN_WINDOWS)[number];

/** Future usage relative to the current burn rate. */
export const USAGE_SCENARIOS = { same: 1, half: 0.5, double: 2, none: 0 } as const;
export type UsageScenario = keyof typeof USAGE_SCENARIOS;

export interface Segment {
  startMs: number;
  startValue: number;
  endMs: number;
  endValue: number;
  /** Inferred from when the window opened rather than from recorded samples. */
  estimated: boolean;
}

const segment = (
  startMs: number,
  startValue: number,
  endMs: number,
  endValue: number,
  estimated = false
): Segment => ({ startMs, startValue, endMs, endValue, estimated });

const valueAt = (line: Segment, ms: number) =>
  line.endMs === line.startMs
    ? line.endValue
    : line.startValue +
      ((line.endValue - line.startValue) * (ms - line.startMs)) / (line.endMs - line.startMs);

const periodMsOf = (series: QuotaHistorySeries): number | null =>
  series.periodHours !== null && series.periodHours >= 1 ? series.periodHours * HOUR_MS : null;

/**
 * One account's line from its earliest known instant up to `now`.
 *
 * A window always opens at 100%, so the stretch between a window opening and its first sample can
 * be inferred. Time before that window is unknown and stays uncovered.
 */
export function historySegments(series: QuotaHistorySeries, now: number): Segment[] {
  const { samples } = series;
  if (samples.length === 0) return [];
  const periodMs = periodMsOf(series);
  const out: Segment[] = [];
  const push = (line: Segment) => {
    if (line.endMs > line.startMs) out.push(line);
  };
  const openedAt = (resetAt: number | null) =>
    resetAt !== null && periodMs !== null ? resetAt - periodMs : null;

  const [firstAt, firstValue, firstReset] = samples[0];
  const firstOpen = openedAt(firstReset);
  if (firstOpen !== null) push(segment(firstOpen, 100, firstAt, firstValue, true));

  for (let index = 1; index < samples.length; index += 1) {
    const [fromAt, fromValue, fromReset] = samples[index - 1];
    const [toAt, toValue, toReset] = samples[index];
    if (fromReset !== null && fromReset > fromAt && fromReset <= toAt) {
      push(segment(fromAt, fromValue, fromReset, fromValue));
      const open = openedAt(toReset) ?? fromReset;
      // Whole windows may have passed unobserved; leave those uncovered.
      const missed = open - fromReset > 5 * MINUTE_MS;
      const start = missed ? Math.min(open, toAt) : fromReset;
      push(segment(start, 100, toAt, toValue, missed));
    } else if (toValue > fromValue) {
      // Capacity came back outside the schedule, e.g. a manual reset.
      push(segment(fromAt, fromValue, toAt, fromValue));
    } else {
      push(segment(fromAt, fromValue, toAt, toValue));
    }
  }

  const [lastAt, lastValue, lastReset] = samples[samples.length - 1];
  if (lastReset !== null && lastReset > lastAt && lastReset <= now) {
    push(segment(lastAt, lastValue, lastReset, lastValue));
    push(segment(lastReset, 100, now, 100, true));
  } else {
    push(segment(lastAt, lastValue, now, lastValue));
  }
  return out;
}

/**
 * Sum several lines.
 *
 * Accounts are known over different stretches. While at least one has recorded samples, the
 * unknown ones count as full and the sum is marked estimated, so one account without history does
 * not hide what is known about the rest. Without any recorded sample every line must be covered.
 */
export function poolSegments(lines: readonly (readonly Segment[])[]): Segment[] {
  if (lines.length === 0) return [];
  const bounds = [
    ...new Set(lines.flatMap((line) => line.flatMap((part) => [part.startMs, part.endMs]))),
  ].sort((a, b) => a - b);
  const cursors = lines.map(() => 0);
  const out: Segment[] = [];

  for (let index = 1; index < bounds.length; index += 1) {
    const from = bounds[index - 1];
    const to = bounds[index];
    const parts = lines.map((line, lineIndex) => {
      while (cursors[lineIndex] < line.length && line[cursors[lineIndex]].endMs <= from) {
        cursors[lineIndex] += 1;
      }
      const part = line[cursors[lineIndex]];
      return part && part.startMs <= from ? part : null;
    });
    const complete = parts.every((part) => part !== null);
    if (!complete && !parts.some((part) => part && !part.estimated)) continue;
    out.push(
      segment(
        from,
        parts.reduce((total, part) => total + (part ? valueAt(part, from) : 100), 0),
        to,
        parts.reduce((total, part) => total + (part ? valueAt(part, to) : 100), 0),
        !complete || parts.some((part) => part?.estimated)
      )
    );
  }
  return out;
}

export interface BurnRate {
  /** Percentage points per hour. */
  perHour: number;
  estimated: boolean;
}

/** Average consumption over the trailing window. Resets add capacity and never count. */
export function burnRate(
  segments: readonly Segment[],
  endMs: number,
  hours: number
): BurnRate | null {
  const fromMs = endMs - hours * HOUR_MS;
  let used = 0;
  let coveredMs = 0;
  let estimated = false;
  for (const part of segments) {
    const start = Math.max(part.startMs, fromMs);
    const end = Math.min(part.endMs, endMs);
    if (end <= start) continue;
    coveredMs += end - start;
    used += Math.max(0, valueAt(part, start) - valueAt(part, end));
    estimated ||= part.estimated;
  }
  if (coveredMs === 0) return null;
  // Percentages arrive as integers, so a few minutes of coverage would exaggerate one step.
  return { perHour: used / Math.max(1, coveredMs / HOUR_MS), estimated };
}

export interface ForecastAccount {
  remaining: number;
  nextResetMs: number | null;
  periodMs: number | null;
  /** Percentage points per hour. */
  perHour: number;
}

/** Bounds the event loop against short periods in a bad payload. */
const MAX_FORECAST_EVENTS = 5000;

/**
 * Play the pool forward. Each account burns at its own rate until it is empty; its share then
 * moves to the accounts that still have quota, as routing would do.
 */
export function forecastPool(
  accounts: readonly ForecastAccount[],
  startMs: number,
  endMs: number
): { segments: Segment[]; emptyAtMs: number | null } {
  const pool = accounts.map((account) => ({ ...account }));
  const demand = pool.reduce((total, account) => total + account.perHour, 0);
  const sum = () => pool.reduce((total, account) => total + account.remaining, 0);
  const segments: Segment[] = [];
  let emptyAtMs: number | null = null;
  let at = startMs;

  for (let events = 0; at < endMs && events < MAX_FORECAST_EVENTS; events += 1) {
    const active = pool.filter((account) => account.remaining > 0);
    if (active.length === 0 && emptyAtMs === null) emptyAtMs = at;
    const shifted = demand - active.reduce((total, account) => total + account.perHour, 0);
    const rateOf = (account: ForecastAccount) =>
      account.remaining > 0 ? account.perHour + Math.max(0, shifted) / active.length : 0;

    let next = endMs;
    for (const account of pool) {
      if (account.nextResetMs !== null && account.nextResetMs > at) {
        next = Math.min(next, account.nextResetMs);
      }
      const rate = rateOf(account);
      if (rate > 0) next = Math.min(next, at + (account.remaining / rate) * HOUR_MS);
    }
    // Event times are fractional; always advance so rounding cannot stall the loop.
    next = Math.min(endMs, Math.max(next, at + 1));

    const before = sum();
    const rates = pool.map(rateOf);
    pool.forEach((account, index) => {
      const left = account.remaining - (rates[index] * (next - at)) / HOUR_MS;
      account.remaining = left < 1e-6 ? 0 : left;
    });
    segments.push(segment(at, before, next, sum()));
    pool.forEach((account) => {
      if (account.nextResetMs === null || account.nextResetMs > next) return;
      account.remaining = 100;
      account.nextResetMs =
        account.periodMs === null ? null : account.nextResetMs + account.periodMs;
    });
    at = next;
  }
  return { segments, emptyAtMs };
}

export interface PoolForecast {
  accountCount: number;
  /** Pooled remaining percent right now. */
  remaining: number;
  /** `100 × accounts`. */
  capacity: number;
  burn: BurnRate | null;
  nextResetMs: number | null;
  /** Oldest of the accounts' latest samples: how stale the headline can be. */
  observedAtMs: number;
  emptyAtMs: number | null;
  history: Segment[];
  forecast: Segment[];
}

export interface PoolForecastInput {
  series: readonly QuotaHistorySeries[];
  now: number;
  /** End of the forecast. */
  endMs: number;
  burnHours: number;
  usageFactor: number;
}

/**
 * Next scheduled reset after `now`, rolled forward when the recorded one already passed.
 * Session windows only open with the next use, so nothing is pending once one has passed.
 */
function nextResetAfter(resetAt: number | null, periodMs: number | null, now: number) {
  if (resetAt === null || resetAt > now) return resetAt;
  if (periodMs === null || periodMs < DAY_MS) return null;
  return resetAt + (Math.floor((now - resetAt) / periodMs) + 1) * periodMs;
}

export function buildPoolForecast(input: PoolForecastInput): PoolForecast | null {
  const { now, endMs, burnHours, usageFactor } = input;
  const accounts = input.series
    .filter((series) => series.samples.length > 0)
    .map((series) => {
      const [observedAt, lastValue, resetAt] = series.samples[series.samples.length - 1];
      const line = historySegments(series, now);
      const periodMs = periodMsOf(series);
      return {
        line,
        observedAt,
        periodMs,
        remaining: line[line.length - 1]?.endValue ?? lastValue,
        nextResetMs: nextResetAfter(resetAt, periodMs, now),
        // Measured back from the last sample: time since then is unobserved, not idle.
        burn: burnRate(line, observedAt, burnHours),
      };
    });
  if (accounts.length === 0) return null;

  const burns = accounts.flatMap((account) => (account.burn ? [account.burn] : []));
  const resets = accounts.flatMap((account) =>
    account.nextResetMs === null ? [] : [account.nextResetMs]
  );
  const { segments, emptyAtMs } = forecastPool(
    accounts.map((account) => ({
      remaining: account.remaining,
      // Without a pending reset, the use projected from now on is what opens the next window.
      nextResetMs:
        account.nextResetMs ?? (account.periodMs === null ? null : now + account.periodMs),
      periodMs: account.periodMs,
      perHour: (account.burn?.perHour ?? 0) * usageFactor,
    })),
    now,
    endMs
  );

  return {
    accountCount: accounts.length,
    remaining: accounts.reduce((total, account) => total + account.remaining, 0),
    capacity: accounts.length * 100,
    burn:
      burns.length === 0
        ? null
        : {
            perHour: burns.reduce((total, burn) => total + burn.perHour, 0),
            estimated: burns.some((burn) => burn.estimated),
          },
    nextResetMs: resets.length === 0 ? null : Math.min(...resets),
    observedAtMs: Math.min(...accounts.map((account) => account.observedAt)),
    emptyAtMs,
    history: poolSegments(accounts.map((account) => account.line)),
    forecast: segments,
  };
}

/** The same pool as a drain rate (percentage points per hour) instead of what remains. */
export function toDrainRate(
  pool: Pick<PoolForecast, 'history' | 'forecast' | 'observedAtMs'>,
  burnHours: number
): { history: Segment[]; forecast: Segment[] } {
  const history: Segment[] = [];
  const known = pool.history.filter((part) => part.startMs < pool.observedAtMs);
  for (const run of contiguousRuns(known)) {
    const start = run[0].startMs;
    const end = Math.min(run[run.length - 1].endMs, pool.observedAtMs);
    let at = start;
    let value = burnRate(run, Math.min(start + HOUR_MS, end), burnHours)?.perHour ?? 0;
    while (at < end) {
      const next = Math.min(end, at + HOUR_MS);
      const rate = burnRate(run, next, burnHours);
      const nextValue = rate?.perHour ?? 0;
      history.push(segment(at, value, next, nextValue, rate?.estimated));
      at = next;
      value = nextValue;
    }
  }
  const forecast = pool.forecast.map((part) => {
    const rate =
      ((part.startValue - part.endValue) / Math.max(1, part.endMs - part.startMs)) * HOUR_MS;
    return segment(part.startMs, rate, part.endMs, rate);
  });
  return { history, forecast };
}

/** Split at gaps, so nothing is averaged or drawn across unknown time. */
export function contiguousRuns(segments: readonly Segment[]): Segment[][] {
  const runs: Segment[][] = [];
  segments.forEach((part, index) => {
    if (index > 0 && segments[index - 1].endMs === part.startMs) runs[runs.length - 1].push(part);
    else runs.push([part]);
  });
  return runs;
}

/** Clip to a span, interpolating values at the cut. */
export function clipSegments(
  segments: readonly Segment[],
  startMs: number,
  endMs: number
): Segment[] {
  return segments.flatMap((part) => {
    const from = Math.max(part.startMs, startMs);
    const to = Math.min(part.endMs, endMs);
    return to > from
      ? [segment(from, valueAt(part, from), to, valueAt(part, to), part.estimated)]
      : [];
  });
}

/** Value and provenance at an instant, or null where nothing is known. */
export function readAt(segments: readonly Segment[], ms: number) {
  const part = segments.find((candidate) => ms >= candidate.startMs && ms <= candidate.endMs);
  return part ? { value: valueAt(part, ms), estimated: part.estimated } : null;
}

export interface LimitOption {
  id: string;
  label: string;
  series: QuotaHistorySeries[];
}

/** Every limit recorded for a provider, the provider's primary limit first. */
function pooledLimits(credentials: readonly Record<string, QuotaHistorySeries>[]): LimitOption[] {
  const byId = new Map<string, LimitOption & { primaryCount: number }>();
  credentials.forEach((credential) => {
    Object.entries(credential).forEach(([id, series]) => {
      const option = byId.get(id) ?? { id, label: series.label, series: [], primaryCount: 0 };
      option.series.push(series);
      if (series.primary) option.primaryCount += 1;
      byId.set(id, option);
    });
  });
  return [...byId.values()]
    .sort((a, b) => b.primaryCount - a.primaryCount)
    .map(({ id, label, series }) => ({ id, label, series }));
}

export interface ForecastLine extends LimitOption {
  /** Names the line where several can share a chart. */
  nameKey?: string;
}

/** One choice in a panel's limit toggle: the lines it draws and the span it covers. */
export interface ForecastView {
  id: string;
  label: string;
  /** Overrides `label`, which is stored in the language it was recorded in. */
  labelKey?: string;
  mode: TimelineMode;
  lines: ForecastLine[];
}

/**
 * Claude meters Fable separately within the 7-day window, so both 7-day limits share one chart.
 * The 5-hour window has no per-model limit: every model draws on the same one.
 */
const CLAUDE_VIEWS: readonly {
  id: string;
  labelKey: string;
  mode: TimelineMode;
  lines: readonly { id: string; nameKey?: string }[];
}[] = [
  {
    id: 'five-hour',
    labelKey: 'claude_quota.five_hour',
    mode: 'session',
    lines: [{ id: 'five-hour' }],
  },
  {
    id: 'seven-day',
    labelKey: 'claude_quota.seven_day',
    mode: 'weekly',
    lines: [
      { id: 'seven-day', nameKey: 'quota_management.forecast_line_all_models' },
      { id: 'seven-day-fable', nameKey: 'quota_management.forecast_line_fable' },
    ],
  },
];

/**
 * Views worth charting for a provider. Outside Claude that is one per limit of a day or longer: a
 * 5-hour window drawn across two weeks is noise; the quota windows chart covers those.
 */
export function forecastViews(
  type: QuotaProviderType,
  credentials: readonly Record<string, QuotaHistorySeries>[]
): ForecastView[] {
  const limits = pooledLimits(credentials);
  if (type === 'claude') {
    return CLAUDE_VIEWS.flatMap(({ lines, ...view }) => {
      const found = lines.flatMap(({ id, nameKey }) => {
        const limit = limits.find((candidate) => candidate.id === id);
        return limit ? [{ ...limit, nameKey }] : [];
      });
      return found.length > 0 ? [{ ...view, label: found[0].label, lines: found }] : [];
    });
  }
  return limits
    .filter(({ series }) => series.some(({ periodHours }) => (periodHours ?? 0) >= 24))
    .map((limit) => ({ id: limit.id, label: limit.label, mode: 'weekly', lines: [limit] }));
}
