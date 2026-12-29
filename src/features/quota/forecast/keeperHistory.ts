/**
 * Usage Keeper history as forecast samples.
 *
 * Keeper stores one cycle per quota window with every observed percent change, which maps directly
 * onto the locally recorded samples. Pure except for `loadKeeperSamples`.
 */

import type { TFunction } from 'i18next';
import {
  usageKeeperApi,
  type KeeperCycle,
  type KeeperQuotaHistory,
  type KeeperWindow,
} from '@/services/api/usageKeeper';
import type { QuotaProviderType } from '../providers/types';
import type { QuotaHistory, QuotaSample } from './historyModel';

interface KeeperMeter {
  meterId: string;
  labelKey: string;
  primary: boolean;
}

/** Keeper window kind -> ledger meter, for the providers and charted limits Keeper records. */
const KEEPER_METERS: Partial<Record<QuotaProviderType, Record<string, KeeperMeter>>> = {
  codex: {
    weekly: { meterId: 'weekly', labelKey: 'codex_quota.secondary_window', primary: true },
    monthly: { meterId: 'monthly', labelKey: 'codex_quota.team_secondary_window', primary: true },
  },
  // Keeper has no model-scoped windows, so the Fable limit stays on local samples.
  claude: {
    five_hour: { meterId: 'five-hour', labelKey: 'claude_quota.five_hour', primary: false },
    weekly: { meterId: 'seven-day', labelKey: 'claude_quota.seven_day', primary: false },
  },
  xai: { weekly: { meterId: 'weekly', labelKey: 'xai_quota.weekly_limit', primary: true } },
};

export const keeperSupports = (type: QuotaProviderType) => KEEPER_METERS[type] !== undefined;

export interface KeeperSeries extends KeeperMeter {
  periodHours: number;
  samples: QuotaSample[];
}

/** `historyKey` -> the series Keeper recorded for that credential. */
export type KeeperHistory = Record<string, KeeperSeries[]>;

const isPercent = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= 100;

export function cyclesToSamples(cycles: readonly KeeperCycle[]): QuotaSample[] {
  const samples = cycles.flatMap((cycle) => {
    const resetAt = Date.parse(cycle.reset_at);
    if (!Number.isFinite(resetAt)) return [];
    const points: [string, number | null][] = [
      [cycle.first_observed_at, cycle.first_remaining_percent],
      ...(cycle.transitions ?? []).map((change): [string, number] => [
        change.interval_ended_at,
        change.to_remaining_percent,
      ]),
      [cycle.last_observed_at, cycle.last_remaining_percent],
    ];
    return points.flatMap(([observedAt, remaining]): QuotaSample[] => {
      const at = Date.parse(observedAt);
      return Number.isFinite(at) && isPercent(remaining) ? [[at, remaining, resetAt]] : [];
    });
  });
  return sortSamples(samples);
}

/** Oldest first, one sample per instant. The sort is stable, so later duplicates win. */
const sortSamples = (samples: readonly QuotaSample[]): QuotaSample[] =>
  [...samples]
    .sort((a, b) => a[0] - b[0])
    .filter((sample, index, all) => all[index + 1]?.[0] !== sample[0]);

/** Load every chartable window Keeper has for one credential. */
export async function loadKeeperSamples(
  keeperUrl: string,
  type: QuotaProviderType,
  authIndex: string
): Promise<KeeperSeries[]> {
  const meters = KEEPER_METERS[type];
  if (!meters) return [];
  const initial = await usageKeeperApi.quotaHistory(keeperUrl, authIndex);
  const chartable = (initial.windows ?? []).flatMap((window: KeeperWindow) => {
    const meter = window.window_kind ? meters[window.window_kind] : undefined;
    return meter ? [{ window, meter }] : [];
  });
  return Promise.all(
    chartable.map(async ({ window, meter }): Promise<KeeperSeries> => {
      const history: KeeperQuotaHistory =
        initial.selected_window?.window_role === window.window_role
          ? initial
          : await usageKeeperApi.quotaHistory(keeperUrl, authIndex, window.window_role);
      // One role can change length with the plan, e.g. a 5-hour window becoming a weekly one.
      const cycles = (history.cycles ?? []).filter(
        (cycle) => cycle.window_seconds === window.window_seconds
      );
      return {
        ...meter,
        periodHours: window.window_seconds / 3600,
        samples: cyclesToSamples(cycles),
      };
    })
  );
}

/** Interleave Keeper samples with the locally recorded ones. */
export function mergeKeeperHistory(
  history: QuotaHistory,
  keeper: KeeperHistory,
  t: TFunction
): QuotaHistory {
  const merged: QuotaHistory = { ...history };
  Object.entries(keeper).forEach(([key, seriesList]) => {
    seriesList.forEach(({ meterId, labelKey, primary, periodHours, samples }) => {
      if (samples.length === 0) return;
      const local = merged[key]?.[meterId];
      // Keeper rounds to whole percents. Match it, or alternating sources would look like use.
      const localSamples = (local?.samples ?? []).map(([at, remaining, resetAt]): QuotaSample => [
        at,
        Math.round(remaining),
        resetAt,
      ]);
      merged[key] = {
        ...merged[key],
        [meterId]: {
          ...(local ?? { label: t(labelKey), periodHours, primary }),
          samples: sortSamples([...samples, ...localSamples]),
        },
      };
    });
  });
  return merged;
}
