/**
 * One pooled quota line over the visible fortnight: solid up to now, dashed for the forecast.
 *
 * The SVG stretches to its container and draws only strokes and fills (non-scaling, so widths stay
 * in screen pixels); every label, dot and tooltip is HTML positioned by percentage.
 */

import { useId, useMemo, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { HOUR_MS } from '@/utils/time/durations';
import { contiguousRuns, readAt, type Segment } from '../forecast/forecastModel';
import styles from './QuotaForecast.module.scss';

const VIEW_WIDTH = 1000;
const VIEW_HEIGHT = 100;
const KEYBOARD_STEP_MS = 6 * HOUR_MS;

export interface QuotaForecastChartProps {
  history: Segment[];
  forecast: Segment[];
  span: { startMs: number; endMs: number };
  cells: { at: number; durationMs: number }[];
  now: number;
  /** Top of the value axis. */
  max: number;
  formatValue: (value: number) => string;
  ariaLabel: string;
}

export function QuotaForecastChart({
  history,
  forecast,
  span,
  cells,
  now,
  max,
  formatValue,
  ariaLabel,
}: QuotaForecastChartProps) {
  const { t, i18n } = useTranslation();
  const gradientId = useId();
  const [cursorMs, setCursorMs] = useState<number | null>(null);

  const duration = span.endMs - span.startMs;
  const percentOf = (ms: number) => ((ms - span.startMs) / duration) * 100;
  const topOf = (value: number) => 100 - (Math.max(0, Math.min(max, value)) / max) * 100;

  const paths = useMemo(() => {
    const x = (ms: number) => (((ms - span.startMs) / duration) * VIEW_WIDTH).toFixed(2);
    const y = (value: number) =>
      (VIEW_HEIGHT - (Math.max(0, Math.min(max, value)) / max) * VIEW_HEIGHT).toFixed(2);
    const line = (run: readonly Segment[]) =>
      run
        .map(
          (part, index) =>
            `${index === 0 ? 'M' : 'L'}${x(part.startMs)} ${y(part.startValue)}` +
            `L${x(part.endMs)} ${y(part.endValue)}`
        )
        .join('');
    const lines = (segments: readonly Segment[]) => contiguousRuns(segments).map(line).join('');
    const area = (segments: readonly Segment[]) =>
      contiguousRuns(segments)
        .map(
          (run) =>
            `${line(run)}L${x(run[run.length - 1].endMs)} ${VIEW_HEIGHT}` +
            `L${x(run[0].startMs)} ${VIEW_HEIGHT}Z`
        )
        .join('');
    return {
      recorded: lines(history.filter((part) => !part.estimated)),
      estimated: lines(history.filter((part) => part.estimated)),
      forecast: lines(forecast),
      historyArea: area(history),
      forecastArea: area(forecast),
    };
  }, [duration, forecast, history, max, span.startMs]);

  const nowValue = readAt(forecast, now)?.value ?? history[history.length - 1]?.endValue ?? null;
  const reading = cursorMs === null ? null : readAt(cursorMs <= now ? history : forecast, cursorMs);

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0) return;
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    setCursorMs(span.startMs + fraction * duration);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      setCursorMs(null);
      return;
    }
    const direction = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (direction === 0) return;
    event.preventDefault();
    const next = (cursorMs ?? now) + direction * KEYBOARD_STEP_MS;
    setCursorMs(Math.max(span.startMs, Math.min(span.endMs, next)));
  };

  const cursorPercent = cursorMs === null ? 0 : percentOf(cursorMs);
  const readingKind =
    cursorMs !== null && cursorMs > now
      ? t('quota_management.forecast_projected')
      : reading?.estimated
        ? t('quota_management.forecast_estimated')
        : null;

  return (
    <div className={styles.chart}>
      <div className={styles.yAxis} aria-hidden="true">
        {[max, max / 2, 0].map((value) => (
          <span key={value} style={{ top: `${topOf(value)}%` }}>
            {formatValue(value)}
          </span>
        ))}
      </div>

      <div
        className={styles.plot}
        role="img"
        aria-label={ariaLabel}
        tabIndex={0}
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setCursorMs(null)}
        onKeyDown={handleKeyDown}
        onBlur={() => setCursorMs(null)}
      >
        <svg viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`} preserveAspectRatio="none">
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--forecast-accent)" stopOpacity="0.3" />
              <stop offset="1" stopColor="var(--forecast-accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[0, 50, 100].map((y) => (
            <line key={y} className={styles.gridLine} x1="0" x2={VIEW_WIDTH} y1={y} y2={y} />
          ))}
          <path d={paths.historyArea} fill={`url(#${gradientId})`} />
          <path
            className={styles.forecastArea}
            d={paths.forecastArea}
            fill={`url(#${gradientId})`}
          />
          <path className={styles.estimatedLine} d={paths.estimated} />
          <path className={styles.recordedLine} d={paths.recorded} />
          <path className={styles.forecastLine} d={paths.forecast} />
        </svg>

        <div className={styles.nowLine} style={{ left: `${percentOf(now)}%` }} aria-hidden="true">
          <span>{t('quota_management.forecast_now')}</span>
        </div>
        {nowValue !== null && (
          <span
            className={styles.nowDot}
            style={{ left: `${percentOf(now)}%`, top: `${topOf(nowValue)}%` }}
            aria-hidden="true"
          />
        )}

        {cursorMs !== null && (
          <>
            <span className={styles.crosshair} style={{ left: `${cursorPercent}%` }} />
            {reading && (
              <span
                className={styles.cursorDot}
                style={{ left: `${cursorPercent}%`, top: `${topOf(reading.value)}%` }}
              />
            )}
            <div
              className={styles.tooltip}
              style={{ left: `${cursorPercent}%`, transform: `translateX(-${cursorPercent}%)` }}
            >
              <strong>
                {reading ? formatValue(reading.value) : t('quota_management.forecast_no_data')}
              </strong>
              {readingKind && <span>{readingKind}</span>}
              <span>
                {new Date(cursorMs).toLocaleString(i18n.resolvedLanguage, {
                  weekday: 'short',
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
            </div>
          </>
        )}
      </div>

      <div className={styles.xAxis} aria-hidden="true">
        {cells.map((cell) => {
          const date = new Date(cell.at);
          return (
            <span key={cell.at} style={{ flexGrow: cell.durationMs / HOUR_MS }}>
              <span className={styles.weekday}>
                {date.toLocaleDateString(i18n.resolvedLanguage, { weekday: 'short' })}{' '}
              </span>
              {date.getDate()}
            </span>
          );
        })}
      </div>
    </div>
  );
}
