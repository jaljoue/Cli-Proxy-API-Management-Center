/** Optional Usage Keeper history: origin rules, session detection, conversion, and merging. */

import { afterEach, describe, expect, test } from 'bun:test';
import type { TFunction } from 'i18next';
import {
  cyclesToSamples,
  loadKeeperSamples,
  mergeKeeperHistory,
  type KeeperHistory,
} from '@/features/quota/forecast/keeperHistory';
import { burnRate, historySegments } from '@/features/quota/forecast/forecastModel';
import type { QuotaHistory } from '@/features/quota/forecast/historyModel';
import { resolveKeeperUrl, usageKeeperApi, type KeeperCycle } from '@/services/api/usageKeeper';

const t = ((key: string) => key) as unknown as TFunction;
const KEEPER = 'https://proxy.example/keeper/';
const at = (hours: number) => Date.UTC(2026, 11, 20) + hours * 3_600_000;
const iso = (hours: number) => new Date(at(hours)).toISOString();
const WEEK_SECONDS = 604_800;

const cycle = (overrides: Partial<KeeperCycle> = {}): KeeperCycle => ({
  window_seconds: WEEK_SECONDS,
  reset_at: iso(168),
  first_observed_at: iso(0),
  last_observed_at: iso(10),
  first_remaining_percent: 100,
  last_remaining_percent: 95,
  transitions: [{ to_remaining_percent: 95, interval_ended_at: iso(8) }],
  ...overrides,
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const stubFetch = (handler: (url: string, init?: RequestInit) => Response) => {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return calls;
};

describe('availability', () => {
  test('is only used on the connected proxy origin', () => {
    expect(resolveKeeperUrl('https://proxy.example', 'https://proxy.example')).toBe(KEEPER);
    expect(resolveKeeperUrl('https://other.example', 'https://proxy.example')).toBeNull();
    expect(resolveKeeperUrl('', 'https://proxy.example')).toBeNull();
  });

  test('tells signed in, signed out, and not deployed apart without credentials in headers', async () => {
    const calls = stubFetch(() => Response.json({ authenticated: true }));
    expect(await usageKeeperApi.session(KEEPER)).toBe('connected');
    expect(calls[0].url).toBe(`${KEEPER}api/v1/auth/session`);
    expect(calls[0].init?.headers).toEqual({ Accept: 'application/json' });

    stubFetch(() => Response.json({ authenticated: false }));
    expect(await usageKeeperApi.session(KEEPER)).toBe('signed-out');
    stubFetch(() => new Response('404 page not found', { status: 404 }));
    expect(await usageKeeperApi.session(KEEPER)).toBe('unavailable');
    stubFetch(() => new Response('<html></html>'));
    expect(await usageKeeperApi.session(KEEPER)).toBe('unavailable');
  });
});

describe('conversion', () => {
  test('orders observations across cycles and skips malformed ones', () => {
    const samples = cyclesToSamples([
      cycle({
        reset_at: iso(190),
        first_observed_at: iso(22),
        last_observed_at: iso(23),
        last_remaining_percent: 100,
        transitions: null,
      }),
      cycle(),
      cycle({ reset_at: 'never' }),
      cycle({ first_remaining_percent: null, last_remaining_percent: 400, transitions: [] }),
    ]);
    expect(samples).toEqual([
      [at(0), 100, at(168)],
      [at(8), 95, at(168)],
      [at(10), 95, at(168)],
      [at(22), 100, at(190)],
      [at(23), 100, at(190)],
    ]);
  });

  test('a manual reset between cycles is a jump, never negative or gradual use', () => {
    const samples = cyclesToSamples([
      cycle(),
      cycle({ reset_at: iso(180), first_observed_at: iso(12), last_observed_at: iso(13) }),
    ]);
    const line = historySegments({ label: '', periodHours: 168, primary: true, samples }, at(13));
    const jump = line.find((part) => part.endMs === at(12));
    expect(jump).toMatchObject({ startValue: 95, endValue: 95 });
    expect(burnRate(line, at(12), 2)?.perHour).toBe(0);
  });

  test('loads both Claude windows, reusing the one Keeper already selected', async () => {
    const session = { window_role: 'primary', window_kind: 'five_hour', window_seconds: 18_000 };
    const weekly = {
      window_role: 'secondary',
      window_kind: 'weekly',
      window_seconds: WEEK_SECONDS,
    };
    const calls = stubFetch((url) =>
      Response.json(
        url.includes('window_role=secondary')
          ? {
              windows: [session, weekly],
              selected_window: weekly,
              cycles: [cycle(), cycle({ window_seconds: 18_000 })],
            }
          : {
              windows: [session, weekly],
              selected_window: session,
              cycles: [cycle({ window_seconds: 18_000 })],
            }
      )
    );
    const [fiveHour, series, ...rest] = await loadKeeperSamples(KEEPER, 'claude', 'a/b');
    expect(rest).toEqual([]);
    expect(fiveHour).toMatchObject({ meterId: 'five-hour', periodHours: 5 });
    expect(fiveHour.samples).toHaveLength(3);
    expect(series).toMatchObject({ meterId: 'seven-day', periodHours: 168 });
    expect(series.samples).toHaveLength(3);
    expect(calls.map((call) => call.url)).toEqual([
      `${KEEPER}api/v1/quota/history/a%2Fb`,
      `${KEEPER}api/v1/quota/history/a%2Fb?window_role=secondary`,
    ]);
  });

  test('never asks for providers Keeper does not record', async () => {
    const calls = stubFetch(() => Response.json({}));
    expect(await loadKeeperSamples(KEEPER, 'opencode-go', 'x')).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('merging', () => {
  const keeper: KeeperHistory = {
    'codex:a.json': [
      {
        meterId: 'weekly',
        labelKey: 'codex_quota.secondary_window',
        primary: true,
        periodHours: 168,
        samples: [
          [at(0), 100, at(168)],
          [at(8), 95, at(168)],
        ],
      },
    ],
  };

  test('interleaves with local samples and leaves other limits alone', () => {
    const local: QuotaHistory = {
      'codex:a.json': {
        weekly: {
          label: 'Weekly limit',
          periodHours: 168,
          primary: true,
          samples: [
            [at(4), 97.4, at(168)],
            [at(9), 94.6, at(168)],
          ],
        },
      },
      'opencode-go:b.json': {
        weekly: { label: 'W', periodHours: 168, primary: true, samples: [[at(1), 50, null]] },
      },
    };
    const merged = mergeKeeperHistory(local, keeper, t);
    expect(merged['codex:a.json'].weekly.label).toBe('Weekly limit');
    expect(merged['codex:a.json'].weekly.samples.map(([, remaining]) => remaining)).toEqual([
      100, 97, 95, 95,
    ]);
    expect(merged['opencode-go:b.json']).toBe(local['opencode-go:b.json']);
    expect(local['codex:a.json'].weekly.samples).toHaveLength(2);
  });

  test('charts a credential this browser has never loaded', () => {
    expect(mergeKeeperHistory({}, keeper, t)['codex:a.json'].weekly).toMatchObject({
      label: 'codex_quota.secondary_window',
      periodHours: 168,
      primary: true,
    });
  });
});
