import React from 'react';
import { toast } from '@/components/ui';
import { useI18n } from '@/lib/i18n';
import { useDeviceInfo } from '@/lib/device';
import { isDesktopShell, isVSCodeRuntime } from '@/lib/desktop';
import { sessionEvents } from '@/lib/sessionEvents';
import { cn } from '@/lib/utils';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { useUIStore } from '@/stores/useUIStore';
import { guardGuestPageLeave } from '@/lib/guests/page-dirty';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { useGitStore, useGitAllBranches, useGitRepoStatusMap } from '@/stores/useGitStore';
import { TooltipProvider } from '@/components/ui/tooltip';
import { NewWorktreeDialog } from './NewWorktreeDialog';
import { useSessionSearchEffects } from './sidebar/shell/useSessionSearchEffects';
import { useNestedSessionDiscovery } from '@/hooks/useNestedSessionDiscovery';
import { useSessionProjectViewState } from './sidebar/projects/useSessionProjectViewState';
import { useProjectRepoStatus } from './sidebar/projects/useProjectRepoStatus';
import { ProjectEditDialog } from '@/components/layout/ProjectEditDialog';
import { UpdateDialog } from '@/components/ui/UpdateDialog';
import { SidebarHeader } from './sidebar/shell/SidebarHeader';
import { SidebarFooter } from './sidebar/shell/SidebarFooter';
import { SidebarSearchEmptyState } from './sidebar/shell/SidebarSearchEmptyState';
import { SessionProjectCollection } from './sidebar/list/SessionProjectCollection';
import { AgentTerminalsSection } from '@/components/terminal/AgentTerminalsSection';
import { useUpdateStore } from '@/stores/useUpdateStore';
import { useShallow } from 'zustand/react/shallow';
import {
  listProjectWorktrees,
  partitionWorktreesByRegisteredProject,
  worktreeMapsEqual,
  type ProjectRef,
} from '@/lib/worktrees/worktreeManager';
import { getProjectWorktreeDiscovery } from '@/lib/worktrees/worktreeTopologyRefresh';
import type { WorktreeMetadata } from '@/types/worktree';
import { checkIsGitRepository } from '@/lib/gitApi';
import { useSessionDisplayStore } from '@/stores/useSessionDisplayStore';
import { normalizePath } from './sidebar/utils';
import { recordWorktreesSeen } from './sidebar/projects/worktreeFirstSeen';
import { useWorktreeTopologyEvents } from '@/hooks/useWorktreeTopologyEvents';
import { captureRuntimeInstance, getRuntimeKey } from '@/lib/runtime-switch';
import { streamPerfCount, streamPerfMark } from '@/stores/utils/streamDebug';
import { runBackgroundNetworkTask } from '@/lib/background-network';
import { buildKnownSessionDirectories } from './sidebar/list/sessionListDirectories';
import { useMachineProjects, useOwnWorktreesByProject } from './sidebar/list/useMachineProjects';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { sidebarOpensVSCodeSessionTabs } from '@/lib/vscodeBootstrap';
import type { ProjectIdentitySaveData } from '@/components/sections/projects/useProjectIdentityForm';
import { sortProjectsByOrder } from './sidebar/list/projectSort';
import { z } from 'zod';
import {
  commitDiscoveredRawWorktreesByProject,
  ensureRawWorktreesByProjectScope,
  resolveSessionWorktreeMenuProject,
  startSessionWorktreeMenuLoad,
  type RawWorktreesByProjectScope,
  type StartSessionWorktreeMenuLoadArgs,
} from './sidebar/sessionWorktreeMenu';
import { createWorktreeDiscoveryForce, readProjectWorktrees } from './sidebar/worktreeDiscoveryForce';
import { resolveProjectRef } from '@/lib/worktreeSessionCreator';

const PROJECT_ACTIVE_SESSION_STORAGE_KEY = 'oc.sessions.activeSessionByProject';
const activeSessionByProjectSchema = z.record(z.string(), z.string().min(1).catch(''));

interface SessionSidebarProps {
  isVisible?: boolean;
  mobileVariant?: boolean;
  onSessionSelected?: (sessionId: string) => void;
  allowReselect?: boolean;
  hideDirectoryControls?: boolean;
  showOnlyMainWorkspace?: boolean;
}

const SessionSidebarComponent: React.FC<SessionSidebarProps> = ({
  isVisible = true,
  mobileVariant = false,
  onSessionSelected,
  allowReselect = false,
  hideDirectoryControls = false,
  showOnlyMainWorkspace = false,
}) => {
  streamPerfMark('react.session_sidebar_render');
  streamPerfCount('ui.session_sidebar.render');
  streamPerfCount(`ui.session_sidebar.render.${mobileVariant ? 'mobile' : 'desktop'}`);
  streamPerfCount(`ui.session_sidebar.render.${isVisible ? 'visible' : 'hidden'}`);
  const { t } = useI18n();
  const [isSessionSearchOpen, setIsSessionSearchOpen] = React.useState(false);
  const [sessionSearchQuery, setSessionSearchQuery] = React.useState('');
  const openSessionSearch = React.useCallback(() => setIsSessionSearchOpen(true), []);
  // The field and its query go together: once the field is hidden, a query
  // still filtering the list would have no place to be cleared from.
  const resetSessionSearch = React.useCallback(() => {
    setSessionSearchQuery('');
    setIsSessionSearchOpen(false);
  }, []);
  // Reported by the session list below: the header cannot see what matched.
  const [searchMatchCount, setSearchMatchCount] = React.useState(0);
  const sessionSearchContainerRef = React.useRef<HTMLDivElement | null>(null);
  const sessionSearchInputRef = React.useRef<HTMLInputElement | null>(null);
  const [editingProjectDialogId, setEditingProjectDialogId] = React.useState<string | null>(null);
  const safeStorage = React.useMemo(() => getDeferredSafeStorage(), []);
  const [projectRepoStatus, setProjectRepoStatus] = React.useState<Map<string, boolean | null>>(new Map());
  const newWorktreeDialogOpen = useUIStore((state) => state.isNewWorktreeDialogOpen);
  const setNewWorktreeDialogOpen = useUIStore((state) => state.setNewWorktreeDialogOpen);
  const newWorktreeProject = useUIStore((state) => state.newWorktreeDialogProject);
  const agentTerminalsPlacement = useUIStore((state) => state.agentTerminalsPlacement);
  const [updateDialogOpen, setUpdateDialogOpen] = React.useState(false);
  const initialActiveSessionByProject = React.useMemo<Map<string, string>>(() => {
    try {
      const raw = safeStorage.getItem(PROJECT_ACTIVE_SESSION_STORAGE_KEY);
      if (!raw) {
        return new Map();
      }
      const parsed = activeSessionByProjectSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return new Map();
      const next = new Map<string, string>();
      Object.entries(parsed.data).forEach(([projectId, sessionId]) => {
        if (sessionId) next.set(projectId, sessionId);
      });
      return next;
    } catch {
      return new Map();
    }
  }, [safeStorage]);
  const persistActiveSessionByProject = React.useCallback((value: Map<string, string>) => {
    try {
      safeStorage.setItem(PROJECT_ACTIVE_SESSION_STORAGE_KEY, JSON.stringify(Object.fromEntries(value.entries())));
    } catch { /* ignored */ }
  }, [safeStorage]);

  const [projectRootBranches, setProjectRootBranches] = React.useState<Map<string, string>>(new Map());

  const homeDirectory = useDirectoryStore((state) => state.homeDirectory);

  const projects = useProjectsStore((state) => state.projects);
  const activeProjectId = useProjectsStore((state) => state.activeProjectId);
  const removeProject = useProjectsStore((state) => state.removeProject);
  const setActiveProjectIdOnly = useProjectsStore((state) => state.setActiveProjectIdOnly);
  const updateProjectMeta = useProjectsStore((state) => state.updateProjectMeta);
  const reorderProjects = useProjectsStore((state) => state.reorderProjects);

  const setSettingsDialogOpen = useUIStore((state) => state.setSettingsDialogOpen);
  const toggleHelpDialog = useUIStore((state) => state.toggleHelpDialog);
  const setAboutDialogOpen = useUIStore((state) => state.setAboutDialogOpen);
  const setSessionSwitcherOpen = useUIStore((state) => state.setSessionSwitcherOpen);
  const setWorktreesPageProjectId = useUIStore((state) => state.setWorktreesPageProjectId);
  const notifyOnSubtasks = useUIStore((state) => state.notifyOnSubtasks);

  const normalizedSessionSearchQuery = React.useMemo(
    () => sessionSearchQuery.trim().toLowerCase(),
    [sessionSearchQuery],
  );

  const hasSessionSearchQuery = normalizedSessionSearchQuery.length > 0;


  useSessionSearchEffects({
    enabled: isVisible,
    isSessionSearchOpen,
    openSessionSearch,
    closeSessionSearch: resetSessionSearch,
    sessionSearchInputRef,
    sessionSearchContainerRef,
  });

  const gitBranches = useGitAllBranches(isVisible);

  const isVSCode = React.useMemo(() => isVSCodeRuntime(), []);
  // sessionAttentionStates removed — now using notification-store directly in SessionNodeItem
  const worktreeMetadata = useSessionUIStore((state) => state.worktreeMetadata);
  const availableWorktreesByProject = useOwnWorktreesByProject();
  const vscodeApi = React.useContext(RuntimeAPIContext)?.vscode;
  const openNewSessionDraft = useSessionUIStore((state) => state.openNewSessionDraft);
  const knownSessionDirectories = React.useMemo(
    () => buildKnownSessionDirectories(projects, availableWorktreesByProject, { includeWorktrees: !isVSCode }),
    [availableWorktreesByProject, isVSCode, projects],
  );
  // The sidebar tree's +-buttons (project / group / folder) open a draft but,
  // unlike selecting an existing session, don't navigate. VS Code's compact view
  // is driven by the openchamber:navigate event, so switch to chat explicitly
  // (a no-op in the expanded side-by-side layout, which is always showing chat).
  const openNewSessionDraftFromTree = React.useCallback<typeof openNewSessionDraft>((options) => {
    if (vscodeApi && sidebarOpensVSCodeSessionTabs()) {
      void vscodeApi.executeCommand('openchamber.newSessionTab', {
        directory: options?.directoryOverride ?? undefined,
        targetFolderId: options?.targetFolderId,
        lead: options?.lead,
      });
      return;
    }
    guardGuestPageLeave(() => {
      // Starting a draft always leaves any full-page surface, even when a
      // draft was already open (no store transition fires in that case).
      useUIStore.getState().closeMainSurfaces();
      openNewSessionDraft(options);
      if (isVSCode) {
        window.dispatchEvent(new CustomEvent('openchamber:navigate', { detail: { view: 'chat' } }));
      }
    });
  }, [isVSCode, openNewSessionDraft, vscodeApi]);
  const updateStore = useUpdateStore(useShallow((s) => ({
    checkForUpdates: s.checkForUpdates,
    available: s.available,
    runtimeType: s.runtimeType,
    info: s.info,
    downloading: s.downloading,
    downloaded: s.downloaded,
    installing: s.installing,
    idlePhase: s.idlePhase,
    idleReason: s.idleReason,
    idleRemainingMs: s.idleRemainingMs,
    progress: s.progress,
    error: s.error,
    downloadUpdate: s.downloadUpdate,
    restartToUpdate: s.restartToUpdate,
    queueIdleInstall: s.queueIdleInstall,
    cancelIdleInstall: s.cancelIdleInstall,
  })));

  const runtimeKey = getRuntimeKey();
  const projectWorktreeDiscoveryKey = React.useMemo(() => getProjectWorktreeDiscovery(projects, runtimeKey), [projects, runtimeKey]);
  const [resolvedWorktreeTopologyKey, setResolvedWorktreeTopologyKey] = React.useState<string | null>(
    isVSCode ? projectWorktreeDiscoveryKey : null,
  );
  const [worktreeDiscoveryRevision, bumpWorktreeDiscoveryRevision] = React.useReducer((revision) => revision + 1, 0);
  // A forced discovery bypasses the worktree list cache: after a reconnect or
  // a return to the window, and for projects whose last read failed.
  const worktreeDiscoveryForceRef = React.useRef(createWorktreeDiscoveryForce());
  const requestWorktreeDiscovery = React.useCallback((force = false) => {
    worktreeDiscoveryForceRef.current.request(force);
    bumpWorktreeDiscoveryRevision();
  }, []);
  const isWorktreeTopologyLoading = !isVSCode && resolvedWorktreeTopologyKey !== projectWorktreeDiscoveryKey;
  const [unresolvedWorktreeProjectPaths, setUnresolvedWorktreeProjectPaths] = React.useState<ReadonlySet<string>>(new Set());
  const unresolvedWorktreeProjectPathsRef = React.useRef(unresolvedWorktreeProjectPaths);
  unresolvedWorktreeProjectPathsRef.current = unresolvedWorktreeProjectPaths;
  const isConnected = useConfigStore((state) => state.isConnected);
  useNestedSessionDiscovery(!isVSCode);
  const rawWorktreesByProjectRef = React.useRef<RawWorktreesByProjectScope>({
    runtimeKey: null,
    revision: 0,
    worktreesByProject: new Map(),
  });

  React.useEffect(() => {
    let cancelled = false;

    const discoverWorktrees = async () => {
      const isCurrent = captureRuntimeInstance();
      const discoveryRun = worktreeDiscoveryForceRef.current.begin();
      const connectedAtStart = useConfigStore.getState().isConnected;
      const projectEntries = useProjectsStore.getState().projects;
      // A forced re-list keeps the rows as they are while it reads.
      if (!discoveryRun.forceAll) {
        useSessionUIStore.setState({ worktreeDiscoveryByProject: new Map(projectEntries.map((project) => [normalizePath(project.path) ?? project.path, 'loading'])) });
      }
      if (projectEntries.length === 0 || isVSCode) {
        worktreeDiscoveryForceRef.current.settle([]);
        if (!cancelled) {
          rawWorktreesByProjectRef.current = {
            runtimeKey: null,
            revision: 0,
            worktreesByProject: new Map(),
          };
          setUnresolvedWorktreeProjectPaths(new Set());
          setResolvedWorktreeTopologyKey(projectWorktreeDiscoveryKey);
        }
        return;
      }

      const knownPublishedWorktreesByProject = useSessionUIStore.getState().availableWorktreesByProject;
      const seededRawScope = ensureRawWorktreesByProjectScope({
        rawWorktreesByProjectRef,
        publishedWorktreesByProject: knownPublishedWorktreesByProject,
        runtimeKey,
      });
      const capturedRawRevision = seededRawScope.revision;
      const worktreesByProject = new Map(seededRawScope.worktreesByProject);

      // Read every project at once. The repository check and worktree list
      // inside coalesce into one `/api/git/projects` batch, and the server
      // bounds how many git processes run concurrently, so the reads share one
      // background-lane slot instead of taking one each.
      const unresolvedProjectPaths = await runBackgroundNetworkTask(() => readProjectWorktrees({
        projects: projectEntries,
        run: discoveryRun,
        worktreesByProject,
        normalizePath,
        isStale: () => cancelled || !isCurrent(),
        // Use store-cached isGitRepo when available; fall back to a direct
        // check for projects the Git store hasn't seen yet.
        isGitRepository: async (projectPath) => useGitStore.getState().directories.get(projectPath)?.isGitRepo
          ?? checkIsGitRepository(projectPath),
        listWorktrees: listProjectWorktrees,
        runTask: (task) => task(),
      })) ?? new Set<string>();

      if (cancelled || !isCurrent() || getRuntimeKey() !== runtimeKey) return;

      const activeProjectPaths = new Set(projectEntries.map((project) => normalizePath(project.path)).filter(Boolean));
      for (const projectPath of worktreesByProject.keys()) {
        if (!activeProjectPaths.has(projectPath)) {
          worktreesByProject.delete(projectPath);
        }
      }
      const committed = commitDiscoveredRawWorktreesByProject({
        rawWorktreesByProjectRef,
        runtimeKey,
        capturedRevision: capturedRawRevision,
        nextRawWorktreesByProject: worktreesByProject,
        publishedWorktreesByProject: useSessionUIStore.getState().availableWorktreesByProject,
        partitionWorktreesByRegisteredProject,
        projects: projectEntries,
        worktreeMapsEqual,
        recordWorktreesSeen,
        publishTopology: (next) => {
          useSessionUIStore.setState(next);
        },
        requestRediscovery: () => {
          requestWorktreeDiscovery();
        },
        now: () => Date.now(),
      });
      if (!committed) {
        worktreeDiscoveryForceRef.current.cancel();
        return;
      }
      worktreeDiscoveryForceRef.current.settle(unresolvedProjectPaths);
      setUnresolvedWorktreeProjectPaths(unresolvedProjectPaths);
      useSessionUIStore.setState({ worktreeDiscoveryByProject: new Map(projectEntries.map((project) => {
        const path = normalizePath(project.path) ?? project.path;
        return [path, unresolvedProjectPaths.has(path) ? 'error' : 'ready'];
      })) });
      setResolvedWorktreeTopologyKey(projectWorktreeDiscoveryKey);
      // Projects come from the local cache right after an instance switch, so
      // discovery can run before the instance answers. Failures from before the
      // connection was up say nothing about the instance: ask once more.
      if (unresolvedProjectPaths.size > 0 && !connectedAtStart && useConfigStore.getState().isConnected) {
        requestWorktreeDiscovery(true);
      }
    };

    void discoverWorktrees();

    return () => {
      cancelled = true;
      worktreeDiscoveryForceRef.current.cancel();
    };
  }, [isVSCode, projectWorktreeDiscoveryKey, requestWorktreeDiscovery, runtimeKey, worktreeDiscoveryRevision]);

  // A discovery that failed while the instance was unreachable (switch,
  // reconnect) is retried when the connection comes up; a discovery still in
  // flight at that moment retries itself above.
  React.useEffect(() => {
    if (isConnected && unresolvedWorktreeProjectPathsRef.current.size > 0) {
      requestWorktreeDiscovery(true);
    }
  }, [isConnected, requestWorktreeDiscovery]);

  const isDesktopShellRuntime = React.useMemo(() => isDesktopShell(), []);

  const { isTablet } = useDeviceInfo();
  const alwaysShowSidebarActions = mobileVariant || isTablet;


  const emptyState = React.useMemo(() => (
    <div className="py-6 text-center text-muted-foreground">
      <p className="typography-ui-label font-medium">{t('sessions.sidebar.empty.noSessions.title')}</p>
      <p className="typography-meta mt-1">{t('sessions.sidebar.empty.noSessions.description')}</p>
    </div>
  ), [t]);

  const editingProject = React.useMemo(
    () => projects.find((project) => project.id === editingProjectDialogId) ?? null,
    [projects, editingProjectDialogId],
  );

  const handleSaveProjectEdit = React.useCallback((data: ProjectIdentitySaveData) => {
    if (!editingProjectDialogId) {
      return;
    }
    updateProjectMeta(editingProjectDialogId, data);
  }, [editingProjectDialogId, updateProjectMeta]);

  const openNewWorktreeDialog = React.useCallback((project: { id: string; path: string }) => {
    setNewWorktreeDialogOpen(true, project);
  }, [setNewWorktreeDialogOpen]);

  const handleOpenUpdateDialog = React.useCallback(() => {
    const current = useUpdateStore.getState();
    if ((current.available && current.info) || current.idlePhase === 'waiting' || current.idlePhase === 'counting') {
      setUpdateDialogOpen(true);
      return;
    }

    void updateStore.checkForUpdates().then(() => {
      const { available, error } = useUpdateStore.getState();
      if (error) {
        toast.error(t('sessions.sidebar.updateCheck.errorTitle'), { description: error });
        return;
      }
      if (!available) {
        toast.success(t('sessions.sidebar.updateCheck.latestVersion'));
        return;
      }
      setUpdateDialogOpen(true);
    });
  }, [t, updateStore]);

  const handleOpenSettings = React.useCallback(() => {
    if (mobileVariant) {
      setSessionSwitcherOpen(false);
    }
    setSettingsDialogOpen(true);
  }, [mobileVariant, setSessionSwitcherOpen, setSettingsDialogOpen]);

  const showSidebarUpdateButton =
    (updateStore.available && (updateStore.runtimeType === 'desktop' || updateStore.runtimeType === 'web'))
    || updateStore.idlePhase === 'waiting' || updateStore.idlePhase === 'counting';

  const handleOpenDirectoryDialog = React.useCallback(() => {
    sessionEvents.requestDirectoryDialog();
  }, []);


  const normalizedProjects = React.useMemo(() => {
    return projects.flatMap((project) => {
      const normalizedPath = normalizePath(project.path);
      if (!normalizedPath) return [];
      return [{
        id: project.id,
        path: project.path,
        label: project.label,
        normalizedPath,
        icon: project.icon ?? undefined,
        color: project.color ?? undefined,
        iconImage: project.iconImage ?? undefined,
        iconBackground: project.iconBackground ?? undefined,
        addedAt: project.addedAt,
        lastOpenedAt: project.lastOpenedAt,
        sidebarCollapsed: project.sidebarCollapsed,
        hiddenFromWork: project.hiddenFromWork,
        hiddenFromAllSessions: project.hiddenFromAllSessions,
      }];
    });
  }, [projects]);

  const machineProjects = useMachineProjects(normalizedProjects);
  const sidebarProjects = React.useMemo(() => [...normalizedProjects, ...machineProjects], [machineProjects, normalizedProjects]);
  const normalizedProjectPaths = React.useMemo(
    () => sidebarProjects.map((project) => project.normalizedPath),
    [sidebarProjects],
  );

  const gitRepoStatus = useGitRepoStatusMap(normalizedProjectPaths, isVisible);
  useProjectRepoStatus({
    enabled: isVisible,
    normalizedProjects: sidebarProjects,
    gitRepoStatus,
    setProjectRepoStatus,
    setProjectRootBranches,
  });

  const isSessionsLoading = useSessionUIStore((state) => state.isLoading);
  // Keep last-known repo status to avoid UI jiggling during project switch
  const lastRepoStatusRef = React.useRef(false);
  if (activeProjectId && projectRepoStatus.has(activeProjectId)) {
    lastRepoStatusRef.current = Boolean(projectRepoStatus.get(activeProjectId));
  }

  const showArchivedSessions = useSessionDisplayStore((state) => state.showArchivedSessions);
  const storedProjectSortOrder = useSessionDisplayStore((state) => state.projectSortOrder);
  const rawSidebarViewMode = useSessionDisplayStore((state) => state.sidebarViewMode);
  // VS Code keeps the projects view only; the mode switch is hidden there.
  const sidebarViewMode = isVSCode ? 'projects' : rawSidebarViewMode;
  // Headerless draws the same order with no headers; VS Code keeps its headers.
  const storedHeaderlessSidebar = useSessionDisplayStore((state) => state.headerlessSidebar);
  const headerlessSidebar = !isVSCode && storedHeaderlessSidebar;
  // The timeline keeps projects in the user's own order; dragging is its only sort.
  const projectSortOrder = sidebarViewMode === 'timeline' ? 'manual' : storedProjectSortOrder;
  const manualProjectOrder = useProjectsStore((state) => state.manualProjectOrder);

  const sidebarRenderSources = {
    isVisible,
    mobileVariant,
    onSessionSelected,
    allowReselect,
    hideDirectoryControls,
    showOnlyMainWorkspace,
    t,
    isTablet,
    projects,
    activeProjectId,
    manualProjectOrder,
    worktreeMetadata,
    availableWorktreesByProject,
    gitBranches,
    gitRepoStatus,
    updateStore,
    showArchivedSessions,
    projectSortOrder,
    projectRepoStatus,
    projectRootBranches,
    resolvedWorktreeTopologyKey,
    unresolvedWorktreeProjectPaths,
    isSessionSearchOpen,
    sessionSearchQuery,
    editingProjectDialogId,
    updateDialogOpen,
  };
  const previousSidebarRenderSourcesRef = React.useRef<typeof sidebarRenderSources | null>(null);
  const previousSidebarRenderSources = previousSidebarRenderSourcesRef.current;
  if (previousSidebarRenderSources) {
    let attributed = false;
    // SAFETY: Object.keys is constrained to the immediately constructed object's own keys.
    for (const source of Object.keys(sidebarRenderSources) as Array<keyof typeof sidebarRenderSources>) {
      if (!Object.is(previousSidebarRenderSources[source], sidebarRenderSources[source])) {
        streamPerfCount(`ui.session_sidebar.source.${source}`);
        attributed = true;
      }
    }
    if (!attributed) {
      streamPerfCount('ui.session_sidebar.source.parent_or_context');
    }
  }
  previousSidebarRenderSourcesRef.current = sidebarRenderSources;

  const sortedProjects = React.useMemo(
    () => [...sortProjectsByOrder(normalizedProjects, projectSortOrder, manualProjectOrder), ...machineProjects],
    [machineProjects, normalizedProjects, projectSortOrder, manualProjectOrder],
  );
  const projectView = useSessionProjectViewState({ isVSCode, projects: sortedProjects });

  // VS Code has no Archive page: its archived sessions sit inline behind the header toggle.
  const searchEmptyState = React.useMemo(() => (
    <SidebarSearchEmptyState query={sessionSearchQuery} showArchive={!isVSCode} resetSessionSearch={resetSessionSearch} />
  ), [isVSCode, resetSessionSearch, sessionSearchQuery]);

  // Web/desktop route archived sessions to the Archive page; only the VS Code
  // compact webview keeps inline archived buckets behind its toggle.
  const showInlineArchived = isVSCode && showArchivedSessions;
  // The projects view always groups by worktree (parallel-work overview).
  // VS Code has no worktree groups, so it renders the merged per-project list.
  const useGroupedSections = !isVSCode;
  const desktopHeaderActionButtonClass =
    'inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md leading-none text-muted-foreground hover:text-foreground oc-control-focus outline-none disabled:cursor-not-allowed';
  const mobileHeaderActionButtonClass =
    'inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md leading-none text-muted-foreground hover:text-foreground oc-control-focus outline-none disabled:cursor-not-allowed';
  const headerActionButtonClass = mobileVariant ? mobileHeaderActionButtonClass : desktopHeaderActionButtonClass;
  const headerActionIconClass = 'h-4 w-4';

  const worktreeRefreshDependencies = React.useMemo(() => ({
    projects,
    getCurrentProjects: () => useProjectsStore.getState().projects,
    rawWorktreesByProjectRef,
    getPublishedWorktreesByProject: () => useSessionUIStore.getState().availableWorktreesByProject,
    resolveProject: (directory: string) => resolveProjectRef(directory),
    listProjectWorktrees,
    partitionWorktreesByRegisteredProject,
    worktreeMapsEqual,
    recordWorktreesSeen,
    publishTopology: (next: {
      availableWorktrees: WorktreeMetadata[];
      availableWorktreesByProject: Map<string, WorktreeMetadata[]>;
    }) => {
      useSessionUIStore.setState(next);
    },
    getRuntimeKey,
    now: () => Date.now(),
  }), [projects]);

  const handleSessionWorktreeMenuLoad = React.useCallback((args: StartSessionWorktreeMenuLoadArgs) => {
    const resolvedProject: ProjectRef | null = resolveSessionWorktreeMenuProject(args, {
      projects,
      resolveProject: resolveProjectRef,
    });
    return startSessionWorktreeMenuLoad(args, {
      ...worktreeRefreshDependencies,
      projectRootBranch: resolvedProject ? (projectRootBranches.get(resolvedProject.id) ?? null) : null,
    });
  }, [projectRootBranches, projects, worktreeRefreshDependencies]);

  // `session-created` and `worktree-changed` refresh the projects they name;
  // a reconnect or a return to the window re-lists every project, because a
  // worktree made meanwhile sent its only event into the gap.
  useWorktreeTopologyEvents({
    enabled: !isVSCode,
    runtimeKey,
    dependencies: worktreeRefreshDependencies,
    requestDiscovery: requestWorktreeDiscovery,
    setUnresolvedProjectPaths: setUnresolvedWorktreeProjectPaths,
  });

  return (
    // One shared tooltip provider for the whole sidebar, matching the opencode
    // sidebar feel: 400ms before the first tooltip opens, instant close on
    // leave, and grouping — moving between rows within 600ms hands the tooltip
    // over to the next row without replaying the open delay or exit/enter
    // animation.
    <TooltipProvider delay={400} closeDelay={0} timeout={300}>
    <div
      ref={sessionSearchContainerRef}
      className={cn(
        'relative flex h-full flex-col text-foreground overflow-x-hidden',
        mobileVariant ? '' : 'bg-transparent',
      )}
    >
      <SidebarHeader
        hideDirectoryControls={hideDirectoryControls}
        showProjectDisplayControls={!isVSCode}
        showSectionControls={!isVSCode}
        handleOpenDirectoryDialog={handleOpenDirectoryDialog}
        // A desktop page: phones have their own shell, VS Code no source pickers.
        showSourceBoard={!mobileVariant && !isVSCode}
        headerActionIconClass={headerActionIconClass}
        headerActionButtonClass={headerActionButtonClass}
        isSessionSearchOpen={isSessionSearchOpen}
        openSessionSearch={openSessionSearch}
        closeSessionSearch={resetSessionSearch}
        sessionSearchInputRef={sessionSearchInputRef}
        sessionSearchQuery={sessionSearchQuery}
        setSessionSearchQuery={setSessionSearchQuery}
        hasSessionSearchQuery={hasSessionSearchQuery}
        searchMatchCount={searchMatchCount}
        collapseAll={projectView.actions.collapseAll}
        expandAll={projectView.actions.expandAll}
      />

      {agentTerminalsPlacement === 'sidebar' ? <AgentTerminalsSection /> : null}
      <SessionProjectCollection
        topology={{
          projects: sortedProjects,
          availableWorktreesByProject,
          knownDirectories: knownSessionDirectories,
          isVSCode,
          worktreeMetadata,
          gitBranches,
          projectRepoStatus,
          projectRootBranches,
          lastRepoStatus: lastRepoStatusRef.current,
        }}
        view={{
          isVisible,
          hasSessionSearchQuery,
          normalizedSessionSearchQuery,
          activeProjectId,
          showInlineArchived,
          useGroupedSections,
          homeDirectory,
          mobileVariant,
          hideDirectoryControls,
          showOnlyMainWorkspace,
          isDesktopShellRuntime,
          projectSortOrder,
          sidebarViewMode,
          headerlessSidebar,
          emptyState,
          searchEmptyState,
          isSessionsLoading,
          isWorktreeTopologyLoading,
          unresolvedWorktreeProjectPaths,
          projectView: projectView.state,
          onSearchMatchCountChange: setSearchMatchCount,
        }}
        actions={{
          rowActions: {
            allowReselect,
            onSessionSelected,
            resetSessionSearch,
          },
          alwaysShowActions: alwaysShowSidebarActions,
          notifyOnSubtasks,
          setActiveProjectIdOnly,
          setSessionSwitcherOpen,
          openNewSessionDraft: openNewSessionDraftFromTree,
          openNewWorktreeDialog,
          openWorktreesPage: (projectId) => {
            if (mobileVariant) setSessionSwitcherOpen(false);
            setWorktreesPageProjectId(projectId);
          },
          openProjectEditDialog: setEditingProjectDialogId,
          removeProject,
          reorderProjects,
          startSessionWorktreeMenuLoad: handleSessionWorktreeMenuLoad,
          initialActiveSessionByProject,
          persistActiveSessionByProject,
          projectViewActions: projectView.actions,
        }}
      />

      <SidebarFooter
        onOpenSettings={handleOpenSettings}
        onOpenShortcuts={toggleHelpDialog}
        onOpenAbout={() => setAboutDialogOpen(true)}
        onOpenUpdate={handleOpenUpdateDialog}
        showRuntimeButtons={!isVSCode}
        showUpdateButton={showSidebarUpdateButton}
      />

      <UpdateDialog
        open={updateDialogOpen}
        onOpenChange={setUpdateDialogOpen}
        info={updateStore.info}
        downloading={updateStore.downloading}
        downloaded={updateStore.downloaded}
        installing={updateStore.installing}
        idlePhase={updateStore.idlePhase}
        idleReason={updateStore.idleReason}
        idleRemainingMs={updateStore.idleRemainingMs}
        progress={updateStore.progress}
        error={updateStore.error}
        onDownload={updateStore.downloadUpdate}
        onRestart={updateStore.restartToUpdate}
        onInstallWhenIdle={updateStore.queueIdleInstall}
        onCancelIdleInstall={updateStore.cancelIdleInstall}
        runtimeType={updateStore.runtimeType}
      />

      <ProjectEditDialog
        open={Boolean(editingProject)}
        onOpenChange={(open) => {
          if (!open) {
            setEditingProjectDialogId(null);
          }
        }}
        project={editingProject}
        onSave={handleSaveProjectEdit}
      />

      <NewWorktreeDialog
        open={newWorktreeDialogOpen}
        onOpenChange={setNewWorktreeDialogOpen}
        project={newWorktreeProject ?? undefined}
        guardDraftOpen={guardGuestPageLeave}
        onWorktreeCreated={(worktreePath) => {
          useUIStore.getState().closeMainSurfaces();
          if (mobileVariant) {
            setSessionSwitcherOpen(false);
          }
          openNewSessionDraft({ selectedProjectId: newWorktreeProject?.id, directoryOverride: worktreePath, preserveDirectoryOverride: true });
        }}
      />

    </div>
    </TooltipProvider>
  );
};

export const SessionSidebar = React.memo(SessionSidebarComponent);
