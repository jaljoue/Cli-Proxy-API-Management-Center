/**
 * Loads quota history from Usage Keeper when it is available on the proxy's origin.
 *
 * Refreshing reads Keeper's database only and never queries a quota provider, so it can repeat while
 * the page is open. Failures leave the charts on locally recorded samples.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuthStore } from '@/stores';
import { usageKeeperApi, resolveKeeperUrl, type KeeperSession } from '@/services/api/usageKeeper';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import { normalizeRecentRequestAuthIndex } from '@/utils/recentRequests';
import { MINUTE_MS } from '@/utils/time/durations';
import { historyKey } from '../forecast/historyModel';
import { keeperSupports, loadKeeperSamples, type KeeperHistory } from '../forecast/keeperHistory';
import type { QuotaFileEntry } from '../logic';
import type { QuotaProviderType } from '../providers/types';

const REFRESH_MS = 5 * MINUTE_MS;

interface KeeperState {
  /** The request identity this state answers; anything else is stale. */
  source: string;
  session: KeeperSession;
  history: KeeperHistory;
}

export function useKeeperHistory(entries: readonly QuotaFileEntry[]) {
  const apiBase = useAuthStore((state) => state.apiBase);
  const connected = useAuthStore((state) => state.connectionStatus === 'connected');
  const keeperUrl = connected ? resolveKeeperUrl(apiBase, window.location.origin) : null;
  const [state, setState] = useState<KeeperState | null>(null);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);

  // A string, so reloading an unchanged file list does not refetch.
  const targets = useMemo(
    () =>
      JSON.stringify(
        entries.flatMap(({ file, type }) => {
          const authIndex = normalizeRecentRequestAuthIndex(file.authIndex);
          return authIndex && keeperSupports(type)
            ? [[historyKey(type, getQuotaCacheKey(file)), type, authIndex]]
            : [];
        })
      ),
    [entries]
  );
  const source = `${keeperUrl} ${targets}`;

  useEffect(() => {
    if (!keeperUrl || targets === '[]') return;
    let active = true;
    const load = async () => {
      const session = await usageKeeperApi.session(keeperUrl);
      const loaded =
        session === 'connected'
          ? await Promise.all(
              (JSON.parse(targets) as [string, QuotaProviderType, string][]).map(
                async ([key, type, authIndex]) =>
                  [
                    key,
                    await loadKeeperSamples(keeperUrl, type, authIndex).catch(() => []),
                  ] as const
              )
            )
          : [];
      if (active) setState({ source, session, history: Object.fromEntries(loaded) });
    };
    void load();
    return () => {
      active = false;
    };
  }, [keeperUrl, revision, source, targets]);

  const current = state?.source === source ? state : null;
  const session = current?.session ?? 'unavailable';

  useEffect(() => {
    if (session === 'unavailable') return;
    const timer = window.setInterval(reload, REFRESH_MS);
    // Coming back from Keeper's sign-in page should pick the session up right away.
    if (session === 'signed-out') window.addEventListener('focus', reload);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', reload);
    };
  }, [reload, session]);

  return {
    history: current?.history ?? null,
    /** Keeper's own page; null while Keeper has not been found. */
    link:
      keeperUrl && session !== 'unavailable'
        ? { url: keeperUrl, connected: session === 'connected' }
        : null,
  };
}
