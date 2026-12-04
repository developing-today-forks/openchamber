import { readRecordedEntrySpan, useSessionActivityTimestampsStore } from '@/sync/session-activity-timestamps';
import { ENTRY_TIMES_CLASS, entryTimesId, resolveEntryTimes, type EntryTimeValue, type EntryTimesSource } from '../../message/entryTimesParts';
import { el, syncAttribute, syncText } from './dom';
import type { NativeContext } from './types';

function createSide() {
    const element = el('span');
    const text = document.createTextNode('');
    const time = el('time');
    const timeText = document.createTextNode('');
    time.append(timeText);
    element.append(text);
    return {
        element,
        update(label: string, value: EntryTimeValue, t: NativeContext['i18n']['t']) {
            if (value.kind === 'label') {
                syncText(text, `${label}: ${t(value.key)}`);
                time.remove();
                return;
            }
            syncText(text, `${label}: `);
            syncAttribute(time, 'datetime', value.iso);
            syncAttribute(time, 'title', value.title);
            syncText(timeText, value.text);
            if (time.parentNode !== element) element.append(time);
        },
    };
}

export function createEntryTimes() {
    const element = el('div', ENTRY_TIMES_CLASS);
    const start = createSide();
    const end = createSide();
    element.append(start.element, end.element);
    return {
        element,
        update(source: EntryTimesSource, context: NativeContext) {
            const { part } = source;
            const recorded = part ? readRecordedEntrySpan(useSessionActivityTimestampsStore.getState(), part.sessionID, part.id) : undefined;
            const times = resolveEntryTimes(source, recorded, context.settings?.timeFormatPreference ?? 'auto');
            const { t } = context.i18n;
            syncAttribute(element, 'data-entry-times', entryTimesId(source));
            start.update(t('activityTime.start'), times.start, t);
            end.update(t('activityTime.end'), times.end, t);
        },
    };
}
