import React from 'react';
import type { Message, Part } from '@/lib/opencode/model';
import { useI18n } from '@/lib/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { readRecordedEntrySpan, useSessionActivityTimestampsStore } from '@/sync/session-activity-timestamps';
import { ENTRY_TIMES_CLASS, entryTimesId, resolveEntryTimes, type EntryTimeValue } from './entryTimesParts';

export const EntryTimes: React.FC<{ message?: Message; part?: Part; running?: boolean }> = (source) => {
  const { t } = useI18n();
  const preference = useUIStore((state) => state.timeFormatPreference);
  const { part } = source;
  const recorded = useSessionActivityTimestampsStore((state) => part ? readRecordedEntrySpan(state, part.sessionID, part.id) : undefined);
  const times = resolveEntryTimes(source, recorded, preference);
  const value = (entry: EntryTimeValue) => entry.kind === 'label'
    ? t(entry.key)
    : <time dateTime={entry.iso} title={entry.title}>{entry.text}</time>;
  return <div className={ENTRY_TIMES_CLASS} data-entry-times={entryTimesId(source)}>
    <span>{t('activityTime.start')}: {value(times.start)}</span>
    <span>{t('activityTime.end')}: {value(times.end)}</span>
  </div>;
};
