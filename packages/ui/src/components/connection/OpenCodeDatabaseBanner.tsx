import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { useOpenCodeDatabaseStore } from '@/lib/openCodeDatabaseHealth';

/**
 * Stays over the app for as long as the server reports OpenCode's database as
 * broken. It has no dismiss button on purpose: on 2026-12-14 the failure ran
 * for two hours with nothing on screen, and data was lost after it.
 */
export const OpenCodeDatabaseBanner: React.FC = () => {
  const { t } = useI18n();
  const failure = useOpenCodeDatabaseStore((store) => store.failure);

  if (!failure) {
    return null;
  }

  return (
    <div
      className="pointer-events-none fixed inset-x-0 z-[200] flex justify-center px-4"
      style={{ top: 'calc(var(--oc-header-height, 56px) + 8px)' }}
    >
      <div
        role="alert"
        className="oc-glass-popover oc-glass-floating pointer-events-auto flex max-w-2xl items-start gap-3 rounded-lg px-3 py-2"
        style={{ borderColor: 'var(--status-error)' }}
      >
        <Icon name="error-warning" className="mt-0.5 size-4 flex-shrink-0" style={{ color: 'var(--status-error)' }} />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="typography-ui-label text-foreground">{t('opencode.database.banner.title')}</span>
          <span className="typography-meta text-muted-foreground">{t('opencode.database.banner.description')}</span>
          {failure.reason ? <span className="typography-meta break-words text-muted-foreground">{failure.reason}</span> : null}
        </div>
      </div>
    </div>
  );
};
