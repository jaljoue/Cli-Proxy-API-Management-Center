/** Pooled quota history and forecast maths. */

import { describe, expect, test } from 'bun:test';
import {
  buildPoolForecast,
  burnRate,
  clipSegments,
  forecastPool,
  forecastViews,
  historySegments,
  poolSegments,
  readAt,
  toDrainRate,
} from '@/features/quota/forecast/forecastModel';
import type { QuotaHistorySeries, QuotaSample } from '@/features/quota/forecast/historyModel';
import { DAY_MS, HOUR_MS } from '@/utils/time/durations';

const NOW = Date.UTC(2026, 11, 23, 12);
const WEEK = 7 * DAY_MS;

const series = (
  samples: QuotaSample[],
  overrides: Partial<QuotaHistorySeries> = {}
): QuotaHistorySeries => ({
  label: '7-day limit',
  periodHours: 168,
  primary: true,
  samples,
  ...overrides,
});

describe('historySegments', () => {
  test('infers only the current window before the first sample', () => {
    const line = historySegments(series([[NOW, 60, NOW + 3 * DAY_MS]]), NOW);
    expect(line).toEqual([
      {
        startMs: NOW - 4 * DAY_MS,
        startValue: 100,
        endMs: NOW,
        endValue: 60,
        estimated: true,
      },
    ]);
    expect(readAt(line, NOW - 5 * DAY_MS)).toBeNull();
  });

  test('knows nothing earlier when no reset is pending', () => {
    expect(historySegments(series([[NOW - HOUR_MS, 100, null]]), NOW)).toEqual([
      {
        startMs: NOW - HOUR_MS,
        startValue: 100,
        endMs: NOW,
        endValue: 100,
        estimated: false,
      },
    ]);
  });

  test('jumps to 100 at a scheduled reset between two samples', () => {
    const reset = NOW - 5 * HOUR_MS;
    const line = historySegments(
      series([
        [NOW - 10 * HOUR_MS, 20, reset],
        [NOW, 90, reset + WEEK],
      ]),
      NOW
    );
    expect(readAt(line, reset - 1)?.value).toBe(20);
    expect(readAt(line, reset + 1)?.value).toBeCloseTo(100, 3);
    expect(readAt(line, NOW)?.value).toBe(90);
  });

  test('leaves whole unobserved windows uncovered', () => {
    const oldReset = NOW - 10 * DAY_MS;
    const line = historySegments(
      series([
        [NOW - 11 * DAY_MS, 20, oldReset],
        [NOW, 90, NOW + 4 * DAY_MS],
      ]),
      NOW
    );
    expect(readAt(line, NOW - 5 * DAY_MS)).toBeNull();
    expect(readAt(line, NOW - DAY_MS)?.estimated).toBe(true);
  });

  test('treats an off-schedule increase as a jump, not as gradual refill', () => {
    const line = historySegments(
      series([
        [NOW - 2 * HOUR_MS, 10, NOW + DAY_MS],
        [NOW - HOUR_MS, 100, NOW + WEEK],
      ]),
      NOW
    );
    expect(readAt(line, NOW - 1.5 * HOUR_MS)?.value).toBe(10);
    expect(line[line.length - 1].endValue).toBe(100);
  });

  test('assumes a full window once the last known reset has passed', () => {
    const line = historySegments(series([[NOW - DAY_MS, 5, NOW - HOUR_MS]]), NOW);
    expect(line[line.length - 1]).toMatchObject({ endMs: NOW, endValue: 100, estimated: true });
  });
});

describe('pooling and burn', () => {
  const line = (startMs: number, startValue: number, endMs: number, endValue: number) => ({
    startMs,
    startValue,
    endMs,
    endValue,
    estimated: false,
  });

  test('sums accounts exactly where every one of them is known', () => {
    const pool = poolSegments([
      [line(50, 100, 100, 0)],
      [line(50, 100, 80, 40), line(80, 100, 100, 100)],
    ]);
    expect(pool.map((part) => part.estimated)).toEqual([false, false]);
    expect(pool[0]).toMatchObject({ startMs: 50, startValue: 200 });
    expect(pool[0].endValue).toBeCloseTo(80);
    expect(pool[1].startValue).toBeCloseTo(140);
    expect(pool[1].endValue).toBe(100);
  });

  test('an account without history counts as full and marks the sum estimated', () => {
    const pool = poolSegments([[line(0, 100, 100, 50)], [line(80, 90, 100, 90)]]);
    expect(pool[0]).toEqual({
      startMs: 0,
      startValue: 200,
      endMs: 80,
      endValue: 160,
      estimated: true,
    });
    expect(pool[1]).toMatchObject({ startValue: 150, endValue: 140, estimated: false });
  });

  test('nothing is drawn where only an inference exists for part of the pool', () => {
    const inferred = { ...line(0, 100, 80, 90), estimated: true };
    const pool = poolSegments([[inferred, line(80, 90, 100, 90)], [line(80, 70, 100, 70)]]);
    expect(pool).toHaveLength(1);
    expect(pool[0].startMs).toBe(80);
  });

  test('burn counts use and ignores the capacity a reset returns', () => {
    const segments = [
      line(NOW - 3 * HOUR_MS, 10, NOW - 2 * HOUR_MS, 4),
      line(NOW - 2 * HOUR_MS, 100, NOW, 97),
    ];
    expect(burnRate(segments, NOW, 3)).toEqual({ perHour: 3, estimated: false });
    expect(burnRate(segments, NOW, 1)?.perHour).toBeCloseTo(1.5);
    expect(burnRate([], NOW, 3)).toBeNull();
  });

  test('a one-point step over a few minutes is not blown up to an hourly rate', () => {
    expect(burnRate([line(NOW - HOUR_MS / 12, 100, NOW, 99)], NOW, 3)?.perHour).toBe(1);
  });
});

describe('forecastPool', () => {
  test('burns down, resets, and repeats every period', () => {
    const { segments, emptyAtMs } = forecastPool(
      [{ remaining: 50, nextResetMs: NOW + 10 * HOUR_MS, periodMs: 24 * HOUR_MS, perHour: 1 }],
      NOW,
      NOW + 40 * HOUR_MS
    );
    expect(emptyAtMs).toBeNull();
    expect(segments.map((part) => [part.startValue, part.endValue])).toEqual([
      [50, 40],
      [100, 76],
      [100, 94],
    ]);
  });

  test('moves an empty account share to the others and reports when the pool runs out', () => {
    const account = { nextResetMs: null, periodMs: null, perHour: 10 };
    const { segments, emptyAtMs } = forecastPool(
      [
        { ...account, remaining: 20 },
        { ...account, remaining: 60 },
      ],
      NOW,
      NOW + DAY_MS
    );
    // 80 points at 20/h lasts four hours, even though the first account is gone after two.
    expect((emptyAtMs as number) - NOW).toBeCloseTo(4 * HOUR_MS, -1);
    expect(segments[segments.length - 1].endValue).toBe(0);
  });

  test('no usage stays flat and a hostile period cannot hang the loop', () => {
    const flat = forecastPool(
      [{ remaining: 70, nextResetMs: null, periodMs: null, perHour: 0 }],
      NOW,
      NOW + DAY_MS
    );
    expect(flat.segments).toHaveLength(1);
    expect(flat.segments[0]).toMatchObject({ startValue: 70, endValue: 70 });
    const hostile = forecastPool(
      [{ remaining: 70, nextResetMs: NOW + 1, periodMs: 1, perHour: 1 }],
      NOW,
      NOW + 7 * DAY_MS
    );
    expect(hostile.segments.length).toBeLessThanOrEqual(5000);
  });
});

describe('buildPoolForecast', () => {
  const input = { now: NOW, endMs: NOW + WEEK, burnHours: 3, usageFactor: 1 };

  test('summarizes a pool and measures burn back from the last sample', () => {
    const at = NOW - 6 * HOUR_MS;
    const pool = buildPoolForecast({
      ...input,
      series: [
        series([
          [at - 3 * HOUR_MS, 80, NOW + DAY_MS],
          [at, 74, NOW + DAY_MS],
        ]),
        series([
          [at - 3 * HOUR_MS, 100, NOW + 2 * DAY_MS],
          [at + HOUR_MS, 100, NOW + 2 * DAY_MS],
        ]),
      ],
    });
    expect(pool).toMatchObject({
      accountCount: 2,
      remaining: 174,
      capacity: 200,
      burn: { perHour: 2, estimated: false },
      nextResetMs: NOW + DAY_MS,
      observedAtMs: at,
    });
    expect(pool?.forecast[0].startValue).toBe(pool?.history[pool.history.length - 1].endValue);
    expect(pool?.forecast[pool.forecast.length - 1].endMs).toBe(NOW + WEEK);
  });

  test('scales future usage without touching the reported burn', () => {
    const samples: QuotaSample[] = [
      [NOW - 3 * HOUR_MS, 80, null],
      [NOW, 74, null],
    ];
    const at = (usageFactor: number) =>
      buildPoolForecast({
        ...input,
        endMs: NOW + HOUR_MS,
        usageFactor,
        series: [series(samples)],
      });
    expect(at(2)?.burn?.perHour).toBe(2);
    expect(at(2)?.forecast[0].endValue).toBe(70);
    expect(at(0)?.forecast[0].endValue).toBe(74);
  });

  test('rolls a passed reset forward and returns null without samples', () => {
    const pool = buildPoolForecast({
      ...input,
      series: [series([[NOW - 2 * DAY_MS, 30, NOW - DAY_MS]])],
    });
    expect(pool?.remaining).toBe(100);
    expect(pool?.nextResetMs).toBe(NOW + 6 * DAY_MS);
    expect(buildPoolForecast({ ...input, series: [] })).toBeNull();
  });

  test('an idle session window has no pending reset; projected use opens the next one', () => {
    const pool = buildPoolForecast({
      ...input,
      endMs: NOW + DAY_MS,
      burnHours: 6,
      series: [
        series(
          [
            [NOW - 4 * HOUR_MS, 100, NOW - HOUR_MS],
            [NOW - 2 * HOUR_MS, 40, NOW - HOUR_MS],
          ],
          { periodHours: 5 }
        ),
      ],
    });
    expect(pool?.remaining).toBe(100);
    expect(pool?.nextResetMs).toBeNull();
    // Full again five hours after the projected use starts, not flat at zero.
    expect(readAt(pool!.forecast, NOW + 5 * HOUR_MS + 1)?.value).toBeCloseTo(100, 2);
  });

  test('drain rate follows consumption and never goes negative at a reset', () => {
    const reset = NOW - 4 * HOUR_MS;
    const pool = buildPoolForecast({
      ...input,
      series: [
        series([
          [NOW - 8 * HOUR_MS, 50, reset],
          [NOW, 92, reset + WEEK],
        ]),
      ],
    });
    const drain = toDrainRate(pool!, 3);
    const values = [...drain.history, ...drain.forecast].map((part) => part.endValue);
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
    expect(drain.history[drain.history.length - 1].endValue).toBeCloseTo(2);
    expect(drain.forecast[0].startValue).toBeCloseTo(2);
  });
});

describe('chart selection', () => {
  test('charts day-or-longer limits with the primary one first', () => {
    const views = forecastViews('codex', [
      {
        'five-hour': series([[NOW, 100, null]], { periodHours: 5, primary: false }),
        'seven-day': series([[NOW, 100, null]], { primary: false }),
        fable: series([[NOW, 100, null]], { label: 'Fable' }),
      },
      { 'seven-day': series([[NOW, 90, null]], { primary: false }) },
    ]);
    expect(views.map(({ id, mode, lines }) => [id, mode, lines[0].series.length])).toEqual([
      ['fable', 'weekly', 1],
      ['seven-day', 'weekly', 2],
    ]);
  });

  test('Claude toggles 5-hour and 7-day, with Fable as a second 7-day line', () => {
    const fiveHour = series([[NOW, 80, null]], { periodHours: 5, primary: false });
    const week = series([[NOW, 60, null]], { primary: false });
    const shape = (credential: Record<string, QuotaHistorySeries>) =>
      forecastViews('claude', [credential]).map(({ id, mode, lines }) => [
        id,
        mode,
        lines.map((line) => line.id),
      ]);
    expect(
      shape({ 'seven-day-fable': series([]), 'five-hour': fiveHour, 'seven-day': week })
    ).toEqual([
      ['five-hour', 'session', ['five-hour']],
      ['seven-day', 'weekly', ['seven-day', 'seven-day-fable']],
    ]);
    expect(shape({ 'seven-day': week })).toEqual([['seven-day', 'weekly', ['seven-day']]]);
  });

  test('clips with interpolated edges', () => {
    const [part] = clipSegments(
      [{ startMs: 0, startValue: 100, endMs: 100, endValue: 0, estimated: false }],
      25,
      75
    );
    expect(part).toMatchObject({ startValue: 75, endValue: 25 });
  });
});
