import type { Message, Part } from '@/lib/opencode/model';
import { isInvisibleText } from '@/lib/invisibleText';
import { formatActivityTimestamp } from '@/lib/activityTimestampFormat';
import { formatTimeForPreference } from '@/lib/timeFormat';
import type { TimeFormatPreference } from '@/stores/useUIStore';
import { spanFromPart } from '@/sync/session-activity-timestamps';

export type EntryTimesSource = { message?: Message; part?: Part; running?: boolean };
type Span = { start?: number; end?: number };

/** One side of the line: a `<time>` with its text and, when the date was dropped, the full value for its title; or a label key. */
export type EntryTimeValue =
  | { kind: 'time'; iso: string; text: string; title?: string }
  | { kind: 'label'; key: 'activityTime.running' | 'activityTime.unavailable' };

export const partShowsOwnTimes = (part: Part): boolean => (
  part.type === 'tool'
  || ((part.type === 'text' || part.type === 'reasoning') && !isInvisibleText(part.text))
);

const sameLocalDay = (left: number, right: number): boolean => {
  const a = new Date(left);
  const b = new Date(right);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
};

export const entryTimesId = ({ message, part }: EntryTimesSource): string | undefined => part?.id ?? message?.id;

export const resolveEntryTimes = (
  { message, part, running = false }: EntryTimesSource,
  recorded: Span | undefined,
  preference: TimeFormatPreference,
): { start: EntryTimeValue; end: EntryTimeValue } => {
  let start: number | undefined;
  let end: number | undefined;
  let inProgress = running;
  if (part) {
    const span = spanFromPart(part);
    start = span.start ?? recorded?.start;
    end = span.end ?? recorded?.end;
    if (part.type === 'tool') inProgress = part.state.status === 'running' || part.state.status === 'pending';
    if (inProgress) end = undefined;
  } else if (message) {
    start = message.time.created;
    if (message.role === 'assistant' || message.role === 'shell' || message.role === 'compaction') {
      end = message.role === 'assistant' && message.closedLocally ? undefined : message.time.completed;
      inProgress = message.role === 'assistant' ? !message.time.completed : message.status === 'running';
    }
    // Atomic user/notices have a recorded creation, but no separate end time.
  }
  const value = (at: number | undefined, ending: boolean): EntryTimeValue => {
    if (at === undefined || !Number.isFinite(at) || at <= 0 || (ending && start !== undefined && at < start)) {
      return { kind: 'label', key: ending && inProgress ? 'activityTime.running' : 'activityTime.unavailable' };
    }
    const full = formatActivityTimestamp(at, preference);
    const shown = ending && start !== undefined && start > 0 && sameLocalDay(start, at)
      ? formatTimeForPreference(at, preference, { precision: 'second' })
      : full;
    return { kind: 'time', iso: new Date(at).toISOString(), text: shown, title: shown === full ? undefined : full };
  };
  return { start: value(start, false), end: value(end, true) };
};

export const ENTRY_TIMES_CLASS = 'flex min-w-0 flex-wrap items-center gap-x-3 typography-micro text-muted-foreground tabular-nums';
