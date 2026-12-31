import { z } from 'zod';
import { runtimeFetch } from '@/lib/runtime-fetch';

const ObjectiveResponseSchema = z.object({ content: z.string() });
// `length` arrived in 2026-10; an older server answers `{ ok: true }` alone.
// `versionId` (the recorded history version, null when unchanged) arrived with
// #1830; an older server omits it. `goalId` confirms the server checked the
// goal an edit names; an older server ignores it.
const WriteResponseSchema = z.object({
  length: z.number().int().nonnegative().optional(),
  versionId: z.string().nullable().optional(),
  goalId: z.string().optional().catch(undefined),
}).catch({});
// What an OpenChamber server from before the goal length setting keeps of an objective.
const LEGACY_SERVER_OBJECTIVE_LIMIT = 5_000;

const objectiveUrl = (sessionId: string): string =>
  `/api/goals/objective/${encodeURIComponent(sessionId)}`;

export type GoalObjectiveFileWrite =
  /** `refused`: the named goal completed or was replaced, so nothing was written. */
  | { saved: false; refused?: boolean }
  /**
   * `truncated`: the server kept less than was sent, so the goal lost its end.
   * `checked`: the server confirmed the named goal before writing.
   */
  | { saved: true; truncated: boolean; versionId: string | null; checked?: boolean };

/**
 * Write the session's objective file. `record: false` restores the file
 * without recording a history version — an internal rollback, not a save.
 * `goalId` names the goal an edit was made for.
 */
export async function writeGoalObjectiveFile(
  sessionId: string,
  content: string,
  { record = true, goalId }: { record?: boolean; goalId?: string } = {},
): Promise<GoalObjectiveFileWrite> {
  const body: { content: string; record?: false; goalId?: string } = { content };
  if (!record) body.record = false;
  if (goalId !== undefined) body.goalId = goalId;
  try {
    const response = await runtimeFetch(objectiveUrl(sessionId), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (goalId !== undefined && response.status === 409) return { saved: false, refused: true };
    if (!response.ok) return { saved: false };
    const parsed = WriteResponseSchema.parse(await response.json().catch(() => ({})));
    const kept = parsed.length ?? Math.min(content.trim().length, LEGACY_SERVER_OBJECTIVE_LIMIT);
    const write: GoalObjectiveFileWrite = { saved: true, truncated: kept < content.trim().length, versionId: parsed.versionId ?? null };
    if (goalId !== undefined) write.checked = parsed.goalId === goalId;
    return write;
  } catch {
    return { saved: false };
  }
}

/** Drop one recorded version; a rolled-back save must not read as history. */
export async function deleteGoalObjectiveVersion(sessionId: string, versionId: string): Promise<void> {
  await runtimeFetch(`${versionsUrl(sessionId)}/${encodeURIComponent(versionId)}`, { method: 'DELETE' })
    .catch(() => undefined);
}

export function deleteGoalObjectiveFile(sessionId: string): void {
  void runtimeFetch(objectiveUrl(sessionId), { method: 'DELETE' }).catch(() => undefined);
}

/**
 * The objective file read as a snapshot: `content` when a file was read,
 * `missing` only when the server answered 404 (its confirmed-absence
 * answer), and `unavailable` for every other failure — a transient error is
 * not evidence that no file exists, and a caller that needs to restore or
 * delete the file must be able to tell the two apart.
 */
export type GoalObjectiveSnapshot =
  | { kind: 'content'; content: string }
  | { kind: 'missing' }
  | { kind: 'unavailable' };

export async function fetchGoalObjectiveSnapshot(sessionId: string): Promise<GoalObjectiveSnapshot> {
  try {
    const response = await runtimeFetch(objectiveUrl(sessionId));
    if (response.status === 404) return { kind: 'missing' };
    if (!response.ok) return { kind: 'unavailable' };
    const parsed = ObjectiveResponseSchema.safeParse(await response.json().catch(() => null));
    return parsed.success ? { kind: 'content', content: parsed.data.content } : { kind: 'unavailable' };
  } catch {
    return { kind: 'unavailable' };
  }
}

export async function fetchGoalObjectiveContent(sessionId: string): Promise<string | null> {
  const snapshot = await fetchGoalObjectiveSnapshot(sessionId);
  return snapshot.kind === 'content' ? snapshot.content : null;
}

// --- Objective version history (#1830) ------------------------------------
// The server records a version on every save that changes the text, capped at
// 20 with the oldest pruned. Listing carries no text; one version's text is
// fetched on demand. A restore is an ordinary save of the older text, so it
// appends the restored text as a new version instead of rewriting the past.

const VersionListSchema = z.object({
  versions: z.array(z.object({ id: z.string(), savedAt: z.number() })),
});
const VersionContentSchema = z.object({ id: z.string(), savedAt: z.number(), content: z.string() });

export type GoalObjectiveVersion = z.infer<typeof VersionListSchema>['versions'][number];

const versionsUrl = (sessionId: string): string =>
  `/api/goals/objective/${encodeURIComponent(sessionId)}/versions`;

/**
 * The retained versions, newest first. An empty list is a confirmed answer;
 * null means the list could not be read (an older server without the route,
 * or a transient failure), which a caller must not show as "no history".
 */
export async function fetchGoalObjectiveVersions(sessionId: string): Promise<GoalObjectiveVersion[] | null> {
  try {
    const response = await runtimeFetch(versionsUrl(sessionId));
    if (!response.ok) return null;
    const parsed = VersionListSchema.safeParse(await response.json().catch(() => null));
    return parsed.success ? parsed.data.versions : null;
  } catch {
    return null;
  }
}

/** One version's text, or null when it is gone or unreadable. */
export async function fetchGoalObjectiveVersionContent(sessionId: string, versionId: string): Promise<string | null> {
  try {
    const response = await runtimeFetch(`${versionsUrl(sessionId)}/${encodeURIComponent(versionId)}`);
    if (!response.ok) return null;
    const parsed = VersionContentSchema.safeParse(await response.json().catch(() => null));
    return parsed.success ? parsed.data.content : null;
  } catch {
    return null;
  }
}
