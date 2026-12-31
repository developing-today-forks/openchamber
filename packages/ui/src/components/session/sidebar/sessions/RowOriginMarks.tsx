import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { RowMarkTooltip } from './RowMarkTooltip';
import { useFolderGoneLabel } from './useFolderGoneLabel';

export function FolderGoneMark({ directory }: { directory: string | null | undefined }): React.ReactNode {
  const label = useFolderGoneLabel(directory);
  if (!label) return null;
  return (
    <RowMarkTooltip label={label}>
      <span className="inline-flex flex-shrink-0 items-center" role="img" aria-label={label}>
        <Icon name="alert" className="h-3 w-3 text-status-warning" />
      </span>
    </RowMarkTooltip>
  );
}

export function HubOwnedMark({ hub }: { hub: string }): React.ReactNode {
  const { t } = useI18n();
  const label = t('sessions.sidebar.session.fromHub', { hub });
  return (
    <RowMarkTooltip label={label}>
      <span className="inline-flex flex-shrink-0 items-center" aria-label={label}>
        <Icon name="machine" className="h-3 w-3 text-muted-foreground" />
      </span>
    </RowMarkTooltip>
  );
}
