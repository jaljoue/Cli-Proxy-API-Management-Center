/** Local quota history: sampling, retention, untrusted storage, and store-driven recording. */

import { describe, expect, test } from 'bun:test';
import type { TFunction } from 'i18next';
import {
  appendSample,
  HISTORY_RETENTION_MS,
  parseHistory,
  recordReadings,
  type QuotaReading,
  type QuotaSample,
} from '@/features/quota/forecast/historyModel';
import { collectNewReadings } from '@/features/quota/forecast/useQuotaHistoryStore';
import { useQuotaStore } from '@/stores';
import { DAY_MS, HOUR_MS } from '@/utils/time/durations';

const NOW = Date.UTC(2026, 11, 23, 12);
const t = ((key: string) => key) as unknown as TFunction;

const reading = (overrides: Partial<QuotaReading> = {}): QuotaReading => ({
  key: 'claude:a.json',
  meterId: 'seven-day',
  label: '7-day',
  periodHours: 168,
  primary: true,
  remaining: 80,
  resetAtMs: NOW + DAY_MS,
  ...overrides,
});

describe('quota history', () => {
  test('a flat run keeps its endpoints, tolerating reset jitter', () => {
    const reset = NOW + DAY_MS;
    let samples: QuotaSample[] = [];
    [0, 1, 2, 3].forEach((hour) => {
      samples = appendSample(samples, [NOW + hour * HOUR_MS, 80, reset + hour * 1000]);
    });
    expect(samples.map(([at]) => at)).toEqual([NOW, NOW + 3 * HOUR_MS]);
    expect(appendSample(samples, [NOW + 4 * HOUR_MS, 79, reset])).toHaveLength(3);
    expect(appendSample(samples, [NOW, 10, reset])).toEqual(samples);
  });

  test('records per credential and drops samples past retention', () => {
    const old = recordReadings({}, [reading()], NOW - HISTORY_RETENTION_MS - 1);
    const next = recordReadings(old, [reading({ remaining: 70 })], NOW);
    expect(next['claude:a.json']['seven-day'].samples).toEqual([[NOW, 70, NOW + DAY_MS]]);
    expect(recordReadings(old, [], NOW)).toEqual({});
  });

  test('ignores malformed storage without losing valid series', () => {
    const valid = recordReadings({}, [reading()], NOW);
    expect(parseHistory(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
    expect(parseHistory('nope')).toEqual({});
    expect(
      parseHistory({
        a: null,
        b: { w: { samples: 'x' } },
        c: {
          w: {
            samples: [
              [NOW, 'x', null],
              [NOW, 5, null],
            ],
          },
        },
      })
    ).toEqual({
      c: { w: { label: 'w', periodHours: null, primary: false, samples: [[NOW, 5, null]] } },
    });
  });

  test('collects only credentials whose quota just finished loading', () => {
    const base = useQuotaStore.getState();
    const window = {
      id: 'seven-day',
      label: '7-day',
      usedPercent: 25,
      resetLabel: '',
      resetAtMs: NOW + DAY_MS,
      periodHours: 168,
    };
    const unchanged = { status: 'success' as const, windows: [window] };
    const previous = { ...base, claudeQuota: { 'old.json': unchanged } };
    const next = {
      ...base,
      claudeQuota: {
        'old.json': unchanged,
        'new.json': { status: 'success' as const, windows: [window] },
        'busy.json': { status: 'loading' as const, windows: [window] },
      },
    };
    expect(collectNewReadings(next, previous, t, NOW)).toEqual([
      reading({ key: 'claude:new.json', remaining: 75 }),
    ]);
  });
});
