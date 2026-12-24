/**
 * Persisted quota history, isolated per connection.
 *
 * Samples are recorded from a quota-store subscription, so every load path (quota page, auth-file
 * cards, background enrichment) contributes with its real observation time.
 */

import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { create } from 'zustand';
import { obfuscatedStorage } from '@/services/storage/secureStorage';
import { useAuthStore, useQuotaStore } from '@/stores';
import { STORAGE_KEY_QUOTA_HISTORY } from '@/utils/constants';
import { buildLedgerRow } from '../ledger/rowModel';
import { QUOTA_ADAPTERS } from '../providers';
import type { QuotaStore } from '../providers/types';
import {
  historyKey,
  parseHistory,
  recordReadings,
  type QuotaHistory,
  type QuotaReading,
} from './historyModel';

type StoredHistories = Record<string, unknown>;

const readAll = (): StoredHistories => {
  try {
    const stored = obfuscatedStorage.getItem<unknown>(STORAGE_KEY_QUOTA_HISTORY);
    return stored && typeof stored === 'object' ? (stored as StoredHistories) : {};
  } catch {
    return {};
  }
};

interface QuotaHistoryState {
  scope: string;
  history: QuotaHistory;
  open: (scope: string) => void;
  record: (scope: string, readings: readonly QuotaReading[], now: number) => void;
}

export const useQuotaHistoryStore = create<QuotaHistoryState>()((set) => ({
  scope: '',
  history: {},
  open: (scope) => set({ scope, history: parseHistory(readAll()[scope]) }),
  record: (scope, readings, now) => {
    if (!scope || readings.length === 0) return;
    // Re-read storage so samples written by another tab survive.
    const all = readAll();
    const history = recordReadings(parseHistory(all[scope]), readings, now);
    try {
      obfuscatedStorage.setItem(STORAGE_KEY_QUOTA_HISTORY, { ...all, [scope]: history });
    } catch {
      // Storage is full or blocked: the chart still works for this session.
    }
    set((state) => (state.scope === scope ? { history } : state));
  },
}));

/** Readings for every credential whose quota finished loading between two store states. */
export function collectNewReadings(
  state: QuotaStore,
  previous: QuotaStore,
  t: TFunction,
  now: number
): QuotaReading[] {
  return Object.values(QUOTA_ADAPTERS).flatMap((adapter) => {
    const quotas = adapter.storeSelector(state);
    const before = adapter.storeSelector(previous);
    if (quotas === before) return [];
    return Object.entries(quotas).flatMap(([cacheKey, quota]) => {
      if (quota === before[cacheKey] || quota.status !== 'success') return [];
      return buildLedgerRow({ type: adapter.type, quota, t, now }).meters.flatMap((meter) =>
        meter.remaining === null
          ? []
          : [
              {
                key: historyKey(adapter.type, cacheKey),
                meterId: meter.id,
                label: meter.label,
                periodHours: meter.periodHours,
                primary: meter.primary,
                remaining: meter.remaining,
                resetAtMs: meter.resetAtMs,
              },
            ]
      );
    });
  });
}

/** Mount once inside the authenticated shell. */
export function useQuotaHistoryRecorder() {
  const { t } = useTranslation();
  const scope = useAuthStore((state) => state.apiBase);

  useEffect(() => {
    useQuotaHistoryStore.getState().open(scope);
    return useQuotaStore.subscribe((state, previous) => {
      const now = Date.now();
      useQuotaHistoryStore
        .getState()
        .record(scope, collectNewReadings(state, previous, t, now), now);
    });
  }, [scope, t]);
}
