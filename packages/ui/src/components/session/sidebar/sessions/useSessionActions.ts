import React from 'react';
import type { Session } from '@/lib/opencode/model';
import { toast } from '@/components/ui';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useI18n } from '@/lib/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { guardGuestPageLeave } from '@/lib/guests/page-dirty';
import { streamPerfMark } from '@/stores/utils/streamDebug';
import { selectSession } from '@/sync/session-select';
import { useSessionUIStore } from '@/sync/session-ui-store';
import type { DeleteSessionConfirmState } from '../shell/ConfirmDialogs';
import { collectSessionSubtreeIds, resolveSessionSubtreeIds, runSessionSubtreeAction } from './sessionSubtreeActions';
import { areChildSessionsWindowed } from '@/stores/childSessionsWindow';
import { describeSessionActionError } from './sessionActionError';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { sidebarOpensVSCodeSessionTabs } from '@/lib/vscodeBootstrap';
import { useGlobalSessionsStore } from '@/stores/useGlobalSessionsStore';

type DeleteSessionSource = {
  archivedBucket?: boolean;
  hardDelete?: boolean;
  /** Bypass the confirmation dialog and delete/archive immediately. */
  skipConfirm?: boolean;
};

const removesForGood = (session: Session, source: DeleteSessionSource | undefined): boolean => (
  source?.hardDelete === true || (source?.archivedBucket === true && Boolean(session.time?.archived))
);

type Args = {
  mobileVariant: boolean;
  allowReselect: boolean;
  onSessionSelected?: (sessionId: string) => void;
  resetSessionSearch: () => void;
  descendantIds: readonly string[];
  showDeletionDialog: boolean;
  setDeleteSessionConfirm: (value: DeleteSessionConfirmState) => void;
  deleteSessionConfirm: DeleteSessionConfirmState;
  setEditingId: (id: string | null) => void;
  setEditingRowKey: (key: string | null) => void;
  editingSessionId: string;
  editingOccurrenceKey: string;
  setEditTitle: (value: string) => void;
  editingId: string | null;
  editTitle: string;
};

export const useSessionActions = (args: Args) => {
  const { t } = useI18n();
  const vscodeApi = React.useContext(RuntimeAPIContext)?.vscode;
  const editingIdRef = React.useRef(args.editingId);
  const editTitleRef = React.useRef(args.editTitle);
  const deleteSessionConfirmRef = React.useRef(args.deleteSessionConfirm);
  editingIdRef.current = args.editingId;
  editTitleRef.current = args.editTitle;
  deleteSessionConfirmRef.current = args.deleteSessionConfirm;

  const setSessionSwitcherOpen = useUIStore((state) => state.setSessionSwitcherOpen);
  const setCurrentSession = useSessionUIStore((state) => state.setCurrentSession);
  const updateSessionTitle = useSessionUIStore((state) => state.updateSessionTitle);
  const deleteSessions = useSessionUIStore((state) => state.deleteSessions);
  const archiveSession = useSessionUIStore((state) => state.archiveSession);
  const archiveSessions = useSessionUIStore((state) => state.archiveSessions);
  const unarchiveSession = useSessionUIStore((state) => state.unarchiveSession);

  const {
    mobileVariant,
    allowReselect,
    onSessionSelected,
    resetSessionSearch,
    descendantIds,
    showDeletionDialog,
    setDeleteSessionConfirm,
    setEditingId,
    setEditingRowKey,
    editingSessionId,
    editingOccurrenceKey,
    setEditTitle,
  } = args;

  const handleSessionSelect = React.useCallback(
    (sessionId: string, sessionDirectory?: string | null) => {
      streamPerfMark('navigation.session_select');
      if (vscodeApi && sidebarOpensVSCodeSessionTabs()) {
        const title = useGlobalSessionsStore.getState().entityById.get(sessionId)?.title;
        void vscodeApi.executeCommand('openchamber.openSessionInEditor', sessionId, title);
        resetSessionSearch();
        return;
      }
      guardGuestPageLeave(() => {
        // Selecting a session always leaves any full-page surface, even when
        // the session is already the current one (no store transition fires).
        useUIStore.getState().closeMainSurfaces();
        if (mobileVariant) {
          setSessionSwitcherOpen(false);
        }

        const { currentSessionId } = useSessionUIStore.getState();
        if (!mobileVariant) selectSession(sessionId, sessionDirectory ?? null);
        if (sessionId === currentSessionId) {
          if (allowReselect) {
            onSessionSelected?.(sessionId);
          }
          resetSessionSearch();
          return;
        }
        streamPerfMark('navigation.session_state_set');
        if (mobileVariant) setCurrentSession(sessionId, sessionDirectory ?? null);
        onSessionSelected?.(sessionId);
        resetSessionSearch();
      });
    },
    [allowReselect, mobileVariant, onSessionSelected, resetSessionSearch, setCurrentSession, setSessionSwitcherOpen, vscodeApi],
  );

  const handleSessionDoubleClick = React.useCallback((sessionId: string, sessionTitle: string) => {
    setEditingId(sessionId);
    setEditingRowKey(editingOccurrenceKey);
    setEditTitle(sessionTitle);
  }, [editingOccurrenceKey, setEditTitle, setEditingId, setEditingRowKey]);

  const handleSaveEdit = React.useCallback(async (titleOverride?: string) => {
    const editingId = editingIdRef.current;
    if (!editingId) return;
    const trimmed = (titleOverride ?? editTitleRef.current).trim();
    // The form closes at the click and the row shows the new title at once;
    // the store rolls the title back if OpenCode refuses it.
    editingIdRef.current = null;
    setEditingId(null);
    setEditingRowKey(null);
    setEditTitle('');
    if (!trimmed) return;
    try {
      await updateSessionTitle(editingSessionId, trimmed);
    } catch (error) {
      // The toast says what OpenCode answered, with its log ref, so the
      // failure can be looked up.
      console.error('[session-actions] rename failed', error);
      toast.error(t('sessions.sidebar.session.rename.error', {
        detail: describeSessionActionError(error instanceof Error ? error : new Error(String(error)), t),
      }));
    }
  }, [editingSessionId, setEditTitle, setEditingId, setEditingRowKey, t, updateSessionTitle]);

  const handleCancelEdit = React.useCallback(() => {
    setEditingId(null);
    setEditingRowKey(null);
    setEditTitle('');
  }, [setEditTitle, setEditingId, setEditingRowKey]);

  const handleCopySessionId = React.useCallback((sessionId: string) => {
    void copyTextToClipboard(sessionId)
      .then((result) => {
        if (result.ok) {
          toast.success(t('sessions.sidebar.session.copyId.success'));
          return;
        }
        toast.error(t('sessions.sidebar.session.copyId.error'));
      })
      .catch(() => toast.error(t('sessions.sidebar.session.copyId.error')));
  }, [t]);

  const executeDeleteSession = React.useCallback(
    async (
      session: Session,
      source?: DeleteSessionSource,
      precomputed?: { descendantIds: string[] },
    ) => {
      const shouldHardDelete = removesForGood(session, source);
      // Use the snapshot taken when the dialog opened (if any) so the
      // executed list matches what the user was told. Fall back to a fresh
      // collection for direct-execute (no-dialog) callers.
      const effectiveDescendantIds = precomputed?.descendantIds
        ?? descendantIds;
      await runSessionSubtreeAction(
        shouldHardDelete ? 'delete' : 'archive',
        session,
        effectiveDescendantIds,
        { archiveSession, archiveSessions, deleteSessions },
        t,
      );
    },
    [archiveSession, archiveSessions, deleteSessions, descendantIds, t],
  );

  const handleDeleteSession = React.useCallback(
    (session: Session, source?: DeleteSessionSource) => {
      const shouldHardDelete = removesForGood(session, source);
      const confirmOrRun = (resolvedDescendantIds: string[]) => {
        if (!showDeletionDialog || source?.skipConfirm === true) {
          void executeDeleteSession(session, source, { descendantIds: resolvedDescendantIds });
          return;
        }
        setDeleteSessionConfirm({
          session,
          descendantIds: resolvedDescendantIds,
          archivedBucket: shouldHardDelete,
        });
      };
      // With child sessions windowed the window may hold only part of the
      // subtree, so the whole lineage loads before the targets are chosen.
      if (areChildSessionsWindowed()) {
        void resolveSessionSubtreeIds(session.id, descendantIds, shouldHardDelete).then((resolved) => {
          if (!resolved) toast.error(shouldHardDelete ? t('sessions.sidebar.session.delete.error') : t('sessions.sidebar.session.archive.error'));
          else confirmOrRun(resolved);
        });
        return;
      }
      confirmOrRun(collectSessionSubtreeIds(session.id, descendantIds, shouldHardDelete));
    },
    [descendantIds, executeDeleteSession, setDeleteSessionConfirm, showDeletionDialog, t],
  );

  const confirmDeleteSession = React.useCallback(async () => {
    const deleteSessionConfirm = deleteSessionConfirmRef.current;
    if (!deleteSessionConfirm) return;
    const { session, archivedBucket, descendantIds } = deleteSessionConfirm;
    setDeleteSessionConfirm(null);
    await executeDeleteSession(session, { hardDelete: archivedBucket }, { descendantIds });
  }, [executeDeleteSession, setDeleteSessionConfirm]);

  const handleRestoreSession = React.useCallback(
    async (session: Session) => {
      const success = await unarchiveSession(session.id);
      if (success) {
        toast.success(t('sessions.sidebar.session.restore.success'));
      } else {
        toast.error(t('sessions.sidebar.session.restore.error'));
      }
    },
    [t, unarchiveSession],
  );

  return React.useMemo(() => ({
    handleSessionSelect,
    handleSessionDoubleClick,
    handleSaveEdit,
    handleCancelEdit,
    handleCopySessionId,
    handleDeleteSession,
    handleRestoreSession,
    confirmDeleteSession,
  }), [handleCancelEdit, handleCopySessionId, handleDeleteSession,
    handleRestoreSession, handleSaveEdit, handleSessionDoubleClick, handleSessionSelect,
    confirmDeleteSession]);
};
