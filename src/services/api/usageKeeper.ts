/**
 * Optional CPA Usage Keeper integration (read-only, Keeper v2).
 *
 * Keeper is a separate service that records quota from live proxy traffic. It is only used when it
 * is served under /keeper on the same origin as the connected proxy: its session cookie then
 * authorizes the reads, and its data is known to describe this proxy. These requests deliberately
 * bypass apiClient so the management key is never sent to Keeper.
 */

const KEEPER_PATH = '/keeper/';
const TIMEOUT_MS = 10_000;

export type KeeperSession = 'connected' | 'signed-out' | 'unavailable';

export interface KeeperTransition {
  to_remaining_percent: number;
  interval_ended_at: string;
}

export interface KeeperCycle {
  window_seconds: number;
  reset_at: string;
  first_observed_at: string;
  last_observed_at: string;
  first_remaining_percent: number | null;
  last_remaining_percent: number | null;
  transitions: KeeperTransition[] | null;
}

export interface KeeperWindow {
  window_role: string;
  window_kind?: string;
  window_seconds: number;
}

export interface KeeperQuotaHistory {
  windows: KeeperWindow[] | null;
  selected_window: KeeperWindow | null;
  cycles: KeeperCycle[] | null;
}

/** Keeper's own page, where the user signs in. Null when the proxy is on another origin. */
export function resolveKeeperUrl(apiBase: string, pageOrigin: string): string | null {
  try {
    return new URL(apiBase).origin === pageOrigin ? `${pageOrigin}${KEEPER_PATH}` : null;
  } catch {
    return null;
  }
}

const getJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Usage Keeper responded with ${response.status}`);
  return response.json();
};

export const usageKeeperApi = {
  /** Any answer that isn't Keeper's session document means Keeper isn't deployed here. */
  async session(keeperUrl: string): Promise<KeeperSession> {
    try {
      const body = (await getJson(`${keeperUrl}api/v1/auth/session`)) as {
        authenticated?: unknown;
      } | null;
      if (typeof body?.authenticated !== 'boolean') return 'unavailable';
      return body.authenticated ? 'connected' : 'signed-out';
    } catch {
      return 'unavailable';
    }
  },

  /** Without a role Keeper picks one window and lists the others in `windows`. */
  async quotaHistory(
    keeperUrl: string,
    authIndex: string,
    windowRole?: string
  ): Promise<KeeperQuotaHistory> {
    const query = windowRole ? `?window_role=${encodeURIComponent(windowRole)}` : '';
    const url = `${keeperUrl}api/v1/quota/history/${encodeURIComponent(authIndex)}${query}`;
    return (await getJson(url)) as KeeperQuotaHistory;
  },
};
