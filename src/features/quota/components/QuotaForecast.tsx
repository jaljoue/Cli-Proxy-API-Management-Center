/**
 * Pooled quota charts, one panel per provider: how much the whole pool has left, how it got there,
 * and where it is heading at the current burn rate.
 *
 * Reads only the locally recorded history, so a panel appears as soon as a credential has loaded
 * once and still shows its last known state on the next visit, without contacting any upstream.
 */

import { useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Select } from '@/components/ui/Select';
import {
  getAuthFileIcon,
  getThemeSurfaceIconBackground,
  getTypeLabel,
  isThemeSurfaceIconProvider,
} from '@/features/authFiles/constants';
import { useNow } from '@/hooks/useNow';
import type { ResolvedTheme } from '@/types';
import { formatInstantShort, formatRelativeInstant, TYPE_COLORS } from '@/utils/quota';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import { MINUTE_MS } from '@/utils/time/durations';
import { QUOTA_TAB_ORDER } from '../constants';
import {
  BURN_WINDOWS,
  USAGE_SCENARIOS,
  buildPoolForecast,
  chartableLimits,
  clipSegments,
  toDrainRate,
  type BurnWindow,
  type LimitOption,
  type UsageScenario,
} from '../forecast/forecastModel';
import { historyKey, type QuotaHistory } from '../forecast/historyModel';
import type { QuotaFileEntry } from '../logic';
import type { QuotaProviderType } from '../providers/types';
import { timelineCells, timelineSpan } from '../quotaTimelineModel';
import {
  FORECAST_METRICS,
  readQuotaUiState,
  writeQuotaUiState,
  type ForecastMetric,
} from '../uiState';
import { QuotaForecastChart } from './QuotaForecastChart';
import styles from './QuotaForecast.module.scss';

/** Claude's chart uses its logo coral; the shared chip color is too pale for a line. */
const ACCENT_OVERRIDES: Partial<Record<QuotaProviderType, Record<ResolvedTheme, string>>> = {
  claude: { light: '#c8553d', dark: '#e5735c' },
};

const accentFor = (type: QuotaProviderType, theme: ResolvedTheme): string => {
  const colors = TYPE_COLORS[type] ?? TYPE_COLORS.unknown;
  return (
    ACCENT_OVERRIDES[type]?.[theme] ?? ((theme === 'dark' && colors.dark) || colors.light).text
  );
};

/** Round an axis maximum up to a readable number whose half is readable too. */
const niceMax = (value: number): number => {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const step = [1, 2, 4, 6, 8, 10].find((candidate) => value <= candidate * magnitude) ?? 10;
  return step * magnitude;
};

export interface QuotaForecastProps {
  entries: QuotaFileEntry[];
  history: QuotaHistory;
  resolvedTheme: ResolvedTheme;
  /** Usage Keeper's page and whether this browser is signed in there; null when not available. */
  keeper?: { url: string; connected: boolean } | null;
  /** Injectable for tests; defaults to the shared minute clock. */
  now?: number;
}

export function QuotaForecast({
  entries,
  history,
  resolvedTheme,
  keeper,
  now: nowProp,
}: QuotaForecastProps) {
  const { t, i18n } = useTranslation();
  const [metric, setMetric] = useState<ForecastMetric>(
    () => readQuotaUiState()?.metric ?? 'remaining'
  );
  const [burnHours, setBurnHours] = useState<BurnWindow>(() => readQuotaUiState()?.burnHours ?? 3);
  const [scenario, setScenario] = useState<UsageScenario>(
    () => readQuotaUiState()?.scenario ?? 'same'
  );
  const tick = useNow(nowProp === undefined);
  const now = nowProp ?? tick;

  const panels = useMemo(
    () =>
      QUOTA_TAB_ORDER.map((type) => {
        const credentials = entries.filter((entry) => entry.type === type);
        const limits = chartableLimits(
          credentials.flatMap((entry) => {
            const recorded = history[historyKey(type, getQuotaCacheKey(entry.file))];
            return recorded ? [recorded] : [];
          })
        );
        return { type, credentialCount: credentials.length, limits };
      }).filter((panel) => panel.limits.length > 0),
    [entries, history]
  );

  const span = useMemo(() => timelineSpan('weekly', 0, now), [now]);
  const keeperLink = keeper && (
    <a className={styles.keeper} href={keeper.url} target="_blank" rel="noreferrer">
      {t(
        keeper.connected
          ? 'quota_management.forecast_keeper_connected'
          : 'quota_management.forecast_keeper_sign_in'
      )}
    </a>
  );
  // Keep the link reachable: a fresh browser has no charts until Keeper supplies them.
  if (panels.length === 0) {
    return keeperLink ? <div className={styles.controls}>{keeperLink}</div> : null;
  }

  const formatDate = (ms: number) =>
    new Date(ms).toLocaleDateString(i18n.resolvedLanguage, { month: 'short', day: 'numeric' });

  return (
    <section className={styles.forecast} aria-label={t('quota_management.forecast_title')}>
      <div className={styles.controls}>
        <div
          className={styles.segmented}
          role="group"
          aria-label={t('quota_management.forecast_metric')}
        >
          {FORECAST_METRICS.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={metric === value}
              onClick={() => {
                setMetric(value);
                writeQuotaUiState({ metric: value });
              }}
            >
              {t(`quota_management.forecast_metric_${value}`)}
            </button>
          ))}
        </div>

        <div className={styles.control}>
          <span aria-hidden="true">{t('quota_management.forecast_burn_rate')}</span>
          <div
            className={styles.segmented}
            role="group"
            aria-label={t('quota_management.forecast_burn_rate')}
          >
            {BURN_WINDOWS.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={burnHours === value}
                onClick={() => {
                  setBurnHours(value);
                  writeQuotaUiState({ burnHours: value });
                }}
              >
                {t('quota_management.forecast_hours', { hours: value })}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.control}>
          <span aria-hidden="true">{t('quota_management.forecast_usage')}</span>
          <Select
            className={styles.scenario}
            size="sm"
            value={scenario}
            options={(Object.keys(USAGE_SCENARIOS) as UsageScenario[]).map((value) => ({
              value,
              label: t(`quota_management.forecast_usage_${value}`),
            }))}
            ariaLabel={t('quota_management.forecast_usage')}
            onChange={(value) => {
              setScenario(value as UsageScenario);
              writeQuotaUiState({ scenario: value as UsageScenario });
            }}
          />
        </div>

        {keeperLink}

        <span className={styles.range}>
          {t('quota_management.forecast_range', {
            from: formatDate(span.startMs),
            to: formatDate(span.endMs - 1),
          })}
        </span>
      </div>

      {panels.map((panel) => (
        <ForecastPanel
          key={panel.type}
          {...panel}
          metric={metric}
          burnHours={burnHours}
          scenario={scenario}
          span={span}
          now={now}
          resolvedTheme={resolvedTheme}
        />
      ))}
    </section>
  );
}

interface ForecastPanelProps {
  type: QuotaProviderType;
  credentialCount: number;
  limits: LimitOption[];
  metric: ForecastMetric;
  burnHours: BurnWindow;
  scenario: UsageScenario;
  span: { startMs: number; endMs: number; days: number };
  now: number;
  resolvedTheme: ResolvedTheme;
}

function ForecastPanel({
  type,
  credentialCount,
  limits,
  metric,
  burnHours,
  scenario,
  span,
  now,
  resolvedTheme,
}: ForecastPanelProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const pools = useMemo(
    () =>
      limits.flatMap((limit) => {
        const pool = buildPoolForecast({
          series: limit.series,
          now,
          endMs: span.endMs,
          burnHours,
          usageFactor: USAGE_SCENARIOS[scenario],
        });
        return pool ? [{ limit, pool }] : [];
      }),
    [burnHours, limits, now, scenario, span.endMs]
  );
  const selected = pools.find(({ limit }) => limit.id === selectedId) ?? pools[0];
  const pool = selected?.pool;

  const lines = useMemo(() => {
    if (!pool) return null;
    const source = metric === 'drain' ? toDrainRate(pool, burnHours) : pool;
    return {
      history: clipSegments(source.history, span.startMs, span.endMs),
      forecast: clipSegments(source.forecast, span.startMs, span.endMs),
    };
  }, [burnHours, metric, pool, span.endMs, span.startMs]);

  const cells = useMemo(() => timelineCells('weekly', span), [span]);
  if (!pool || !lines) return null;

  const label = getTypeLabel(t, type);
  const iconSrc = getAuthFileIcon(type, resolvedTheme);
  const formatPercent = (value: number) => `${Math.round(value)}%`;
  const formatRate = (value: number) =>
    t('quota_management.forecast_per_hour', {
      value: value.toLocaleString(locale, {
        maximumFractionDigits: value < 0.1 ? 2 : value < 10 ? 1 : 0,
      }),
    });
  const peakRate = [...lines.history, ...lines.forecast].reduce(
    (peak, part) => Math.max(peak, part.startValue, part.endValue),
    1
  );
  const remainingLabel = formatPercent(pool.remaining);
  const capacityLabel = t('quota_management.forecast_of', { total: pool.capacity });
  const burnLabel = pool.burn
    ? `${pool.burn.estimated ? '~' : ''}${formatRate(pool.burn.perHour)}`
    : '--';
  const instant = (ms: number) =>
    `${formatRelativeInstant(ms, now, locale)} · ${formatInstantShort(ms)}`;

  return (
    <article
      className={styles.panel}
      style={{ '--forecast-accent': accentFor(type, resolvedTheme) } as CSSProperties}
    >
      <header className={styles.panelHead}>
        <h2 className={styles.provider}>
          <span
            className={styles.icon}
            style={
              isThemeSurfaceIconProvider(type)
                ? { background: getThemeSurfaceIconBackground(resolvedTheme) }
                : undefined
            }
          >
            {iconSrc ? <img src={iconSrc} alt="" /> : label.slice(0, 1).toUpperCase()}
          </span>
          {label}
          <span className={styles.accounts}>
            {pool.accountCount < credentialCount
              ? t('quota_management.forecast_accounts_partial', {
                  loaded: pool.accountCount,
                  count: credentialCount,
                })
              : t('quota_management.forecast_accounts', { count: credentialCount })}
          </span>
        </h2>
        <div
          className={styles.segmented}
          role="group"
          aria-label={t('quota_management.forecast_limit', { provider: label })}
        >
          {pools.map(({ limit, pool: option }) => (
            <button
              key={limit.id}
              type="button"
              aria-pressed={limit.id === selected.limit.id}
              onClick={() => setSelectedId(limit.id)}
            >
              {limit.label} <span>{formatPercent(option.remaining)}</span>
            </button>
          ))}
        </div>
      </header>

      <div className={styles.figures}>
        <div>
          <p className={styles.headline}>
            <strong>{remainingLabel}</strong> <span>{capacityLabel}</span>
          </p>
          <p className={styles.facts}>
            {pool.nextResetMs !== null && (
              <span>
                {t('quota_management.forecast_next_reset', { time: instant(pool.nextResetMs) })}
              </span>
            )}
            {pool.emptyAtMs !== null && (
              <span className={styles.runsOut}>
                {t('quota_management.forecast_runs_out', { time: instant(pool.emptyAtMs) })}
              </span>
            )}
            <span>
              {/* The minute clock can trail a sample that was just taken. */}
              {now - pool.observedAtMs < MINUTE_MS
                ? t('quota_management.forecast_updated_now')
                : t('quota_management.forecast_updated', {
                    time: formatRelativeInstant(pool.observedAtMs, now, locale),
                  })}
            </span>
          </p>
        </div>
        <p
          className={styles.burn}
          title={pool.burn?.estimated ? t('quota_management.forecast_burn_estimated') : undefined}
        >
          <span>{t('quota_management.forecast_burn_last', { hours: burnHours })}</span>
          <strong>{burnLabel}</strong>
        </p>
      </div>

      <QuotaForecastChart
        {...lines}
        span={span}
        cells={cells}
        now={now}
        max={metric === 'drain' ? niceMax(peakRate) : pool.capacity}
        formatValue={metric === 'drain' ? formatRate : formatPercent}
        ariaLabel={t('quota_management.forecast_chart_label', {
          provider: label,
          limit: selected.limit.label,
          remaining: `${remainingLabel} ${capacityLabel}`,
          burn: burnLabel,
        })}
      />
    </article>
  );
}
