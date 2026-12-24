import { useTranslation } from 'react-i18next';
import { IconEye, IconEyeOff, IconRefreshCw } from '@/components/ui/icons';
import { useCountUp } from '@/hooks/motion';
import styles from './QuotaHeader.module.scss';

export type QuotaHeaderProps = {
  totalCount: number;
  loadedCount: number;
  attentionCount: number;
  refreshing: boolean;
  disableControls: boolean;
  /** Emails inside credential names are masked (screen-share safe). */
  maskEmails: boolean;
  onToggleMaskEmails: () => void;
  onRefreshAll: () => void;
};

/**
 * Quota page header: title with inline counts, the email toggle, and "Refresh all".
 *
 * Entrance: the three `data-reveal` spots are orchestrated by the page shell's useRevealGroup
 * (title 0ms -> meta 70ms -> actions 140ms -> tabs 210ms).
 */
export function QuotaHeader(props: QuotaHeaderProps) {
  const {
    totalCount,
    loadedCount,
    attentionCount,
    refreshing,
    disableControls,
    maskEmails,
    onToggleMaskEmails,
    onRefreshAll,
  } = props;
  const { t } = useTranslation();
  // As batch results land, "loaded" is the only number on the page that ticks
  const displayLoadedCount = useCountUp(loadedCount);

  return (
    <header className={styles.header}>
      <div className={styles.copy}>
        <h1 className={styles.title} data-reveal>
          {t('quota_management.title')}
        </h1>
        <p className={styles.meta} data-reveal>
          <span>{t('quota_management.meta_credentials', { count: totalCount })}</span>
          <span className={styles.metaDot} aria-hidden="true">
            ·
          </span>
          <span>{t('quota_management.meta_loaded', { count: displayLoadedCount })}</span>
          {attentionCount > 0 && (
            <>
              <span className={styles.metaDot} aria-hidden="true">
                ·
              </span>
              <span className={styles.metaAttention}>
                {t('quota_management.meta_attention', { count: attentionCount })}
              </span>
            </>
          )}
        </p>
      </div>
      <div className={styles.actions} data-reveal>
        <button
          type="button"
          className={styles.secondaryAction}
          onClick={onToggleMaskEmails}
          aria-pressed={!maskEmails}
          title={t('quota_management.mask_hint')}
        >
          {maskEmails ? <IconEye size={14} /> : <IconEyeOff size={14} />}
          {maskEmails ? t('quota_management.show_emails') : t('quota_management.hide_emails')}
        </button>
        <button
          type="button"
          className={styles.primaryAction}
          onClick={onRefreshAll}
          disabled={disableControls || refreshing}
        >
          <IconRefreshCw size={14} className={refreshing ? styles.spinning : undefined} />
          {t('quota_management.refresh_all_credentials')}
        </button>
      </div>
    </header>
  );
}
