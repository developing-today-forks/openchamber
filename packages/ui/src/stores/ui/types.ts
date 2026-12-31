import type { SidebarSection } from '@/constants/sidebar';
import type { ShortcutCombo } from '@/lib/shortcuts';
import type { DraftStarterRef } from '@/lib/draftStarters';
import type { CustomProviderIcon } from '@/lib/customProviderIcons';
import type { CustomProviderLogo } from '@/lib/customProviderLogos';
import type { MonoFontOption, UiFontOption, UiFontWeight } from '@/lib/fontOptions';
import type { MobileKeyboardMode } from '@/lib/mobileKeyboardMode';
import type { TerminalShell } from '@/lib/api/types';
import type { PermissionMode } from '../utils/permissionAutoAccept';
import type { ContextPanelMode, PluginContextPanelMode } from '@/lib/surfaces/modes';
import type { MobileWorkspaceTab } from '@/lib/mobileWorkspaceTabs';
import type { ContextZone, ContextZonePlacement, MovedZoneViews, RailDock } from '@/lib/workspace/zones';
import type { WorkStatusPanelSectionId } from '@/components/chat/work-status/sections';
import type { CommentLocationRequest } from '@/lib/commentLocation';
import type { UpstreamKey } from '@/lib/locations/location';
import type { SelectionQuickReply } from '@/lib/selectionQuickReplies';
import type { StateCreator } from 'zustand';
import type { ContinueWorkMode } from '@/lib/opencode/model-handoff';
import type { SharedContextPanels } from './sharedPanels';

export type PendingDiffScope = 'working' | 'staged' | 'turn' | 'branch' | 'commit' | 'pr';

export type ParallelRunPlan = { projectRef: { id: string; path: string }; planId: string };

type MermaidRenderingMode = 'svg' | 'ascii';

type UserMessageRenderingMode = 'markdown' | 'plain';

export type SessionRetentionAction = 'archive' | 'delete';

export type TimeFormatPreference = 'auto' | '12h' | '24h';

type WeekStartPreference = 'auto' | 'sunday' | 'monday';

type DesktopWindowControlsPosition = 'left' | 'right';

type DesktopWindowControlsStyle = 'classic' | 'traffic-lights';

export type MobileKeepScreenAwake = 'off' | 'working' | 'always';

export type FileEditorKeymap = 'default' | 'vim';

export type LargeTextPasteBehavior = 'ask' | 'attach' | 'inline' | 'inline-double-paste';

export type DocumentAttachBehavior = 'ask' | 'save' | 'convert';
export type AttachmentSaveMode = 'none' | 'pasted-images' | 'all';

export type ImageExportTarget = 'file' | 'clipboard' | 'both';

export type ChatWidth = 'default' | 'wider' | 'full';

export type SessionGoalChecker = 'classifier' | 'small-model';
import type { SessionGoalAuditTimeout } from '@/lib/sessionGoalTurnLimit';

export type AgentTerminalsPlacement = 'terminal-panel' | 'sidebar';

/** How sessions enter In work: only by Track, on every sent message, or when Jev says work started. */
export type SessionWorkEntry = 'off' | 'every-message' | 'jev';

/** What an approved goal spec does on send: it rides along with the typed message, or it is the message. */
export type SessionGoalWriterSendMode = 'with-message' | 'goal-as-message';

/** Whether a session without a goal turns the next message into one: never, after review, or straight away. */
export type SessionGoalAutoCreate = 'off' | 'review' | 'auto';

export type ActiveRunModelChangeBehavior = 'next-message' | 'restart';

export type ContextPanelTab = {
  id: string;
  mode: ContextPanelMode;
  targetPath: string | null;
  targetDirectory: string | null;
  targetSessionId: string | null;
  dedupeKey: string;
  label: string | null;
  sessionTitleFallback: string | null;
  readOnly: boolean;
  stagedDiff: boolean;
  diffScope: PendingDiffScope | null;
  preview: boolean;
  ownerSessionId: string | null;
  usesUserLogins?: boolean;
  touchedAt: number;
};

export type ContextPanelTabDescriptor = {
  mode: ContextPanelMode;
  targetPath?: string | null;
  targetDirectory?: string | null;
  targetSessionId?: string | null;
  dedupeKey?: string | null;
  label?: string | null;
  sessionTitleFallback?: string | null;
  readOnly?: boolean;
  stagedDiff?: boolean;
  diffScope?: PendingDiffScope | null;
  preview?: boolean;
  ownerSessionId?: string | null;
  usesUserLogins?: boolean;
};

export type ContextPanelDirectoryState = {
  isOpen: boolean;
  expanded: boolean;
  tabs: ContextPanelTab[];
  activeTabId: string | null;
  zones: MovedZoneViews;
  touchedAt: number;
};

export type ContextZoneReturnEntry = {
  tabId: string;
  mode: ContextPanelMode;
};

export type ContextZoneReturnStacks = Record<string, Partial<Record<ContextZone, ContextZoneReturnEntry[]>>>;

export type ContextPanelByDirectory = Record<string, ContextPanelDirectoryState>;

type PendingFileNavigation = {
  path: string;
  line: number;
  column: number;
};

type EventStreamStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'paused'
  | 'offline'
  | 'error';

export type LegacyZoneSizes = { sizes: Partial<Record<ContextZone, number>>; touchedAt: number };

export interface UIStore {

  theme: 'light' | 'dark' | 'system';
  runOverviewKey: string | null;
  parallelComposerRequest: { id: number; prompt: string; isolate: boolean; plan: ParallelRunPlan | null } | null;
  isSidebarOpen: boolean;
  sidebarFoldedForExpandedZone: boolean;
  sidebarFoldedForSide: 'left' | 'right' | null;
  sidebarWidth: number;
  contextPanelByDirectory: ContextPanelByDirectory;
  contextZoneReturnStack: ContextZoneReturnStacks;
  contextRailOrder: string[];
  contextRailHiddenSurfaces: string[];
  mobileWorkspaceTabOrder: string[];
  mobileWorkspaceHiddenTabs: string[];
  mobileWorkStatusHiddenSections: string[];
  contextSurfaceZones: ContextZonePlacement;
  sharedContextPanels: SharedContextPanels | null;
  sharedPanelsFollowedChat: boolean;
  contextEditorTreeVisible: boolean;
  fileTreeSide: 'left' | 'right';
  contextEditorVisible: boolean;
  contextEditorTreeWidth: number;
  gitSidebarWidth: number;
  workflowsSidebarWidth: number;
  contextZoneSizes: Partial<Record<ContextZone, number>>;
  expandedContextZone: ContextZone | null;
  contextZoneExpandedChatSizes: Partial<Record<ContextZone, number>>;
  workStatusExpandedSections: Record<string, boolean>;
  messageQueueExpanded: boolean;
  workStatusScrollTop: number;
  workStatusPanelEnabled: boolean;
  workStatusPanelVisible: boolean;
  workStatusPanelFits: boolean;
  workStatusOverlayOpen: boolean;
  workStatusHiddenSections: string[];
  workStatusSectionOrder: WorkStatusPanelSectionId[];
  workStatusSectionOrderExplicit: boolean;
  workStatusHiddenSectionsExplicit: boolean;
  isSessionSwitcherOpen: boolean;
  isSessionDropdownOpen: boolean;
  pendingDiffFile: string | null;
  pendingDiffStaged: boolean;
  pendingDiffScope: PendingDiffScope | null;
  pendingCommentLocation: CommentLocationRequest | null;
  pendingTurnDiffFile: { file: string; sessionId: string | null; turnId?: string; panelSessionId: string | null } | null;
  pendingFileNavigation: PendingFileNavigation | null;
  pendingFileFocusPath: string | null;
  isMobile: boolean;
  isCommandPaletteOpen: boolean;
  isFileContentSearchOpen: boolean;
  isHelpDialogOpen: boolean;
  isProjectActionsDialogOpen: boolean;
  isAboutDialogOpen: boolean;
  isOpenCodeStatusDialogOpen: boolean;
  openCodeStatusText: string;
  isSessionCreateDialogOpen: boolean;
  isScheduledTasksDialogOpen: boolean;
  isArchivePageOpen: boolean;
  isIntegrationsCatalogOpen: boolean;
  archivePageOpenCount: number;
  /** The search the Archive page opens with, handed over by the sidebar's no-match state. */
  archivePageSearch: string;
  isUsageStatsPageOpen: boolean;
  isSourceBoardOpen: boolean;
  isOverviewOpen: boolean;
  openGuestPageId: string | null;
  worktreesPageProjectId: string | null;
  spacesPageProjectId: string | null;
  isSettingsDialogOpen: boolean;
  isNewWorktreeDialogOpen: boolean;
  newWorktreeDialogProject: { id: string; path: string } | null;
  isModelSelectorOpen: boolean;
  sidebarSection: SidebarSection;

  settingsPage: string;
  settingsHasOpenedOnce: boolean;
  settingsProjectsSelectedId: string | null;
  settingsProjectPath: string | null;
  settingsProvidersConnectRequested: boolean;
  settingsProvidersClassificationRequested: boolean;
  /**
   * One-shot request from settings search to open Settings -> Providers in
   * custom-provider create mode (#1765): the anchored field lives only
   * inside CustomProviderForm, which renders only in that mode. The page
   * consumes and clears it.
   */
  settingsProvidersCustomRequested: boolean;
  settingsProvidersOpenRequested: string | null;
  /**
   * One-shot VIEW-ONLY request from settings search for the Tunnel page to
   * reveal a managed mode section (#1764): the managed mode to display, or
   * null. The Tunnel page consumes and clears it; revealing never persists
   * a mode change — the saved tunnel mode is untouched until the user
   * picks a mode in the selector themselves.
   */
  settingsTunnelModeRequested: string | null;
  settingsJumpRequest: { page: string; itemId: string | null } | null;
  settingsRemoteInstancesSelectedId: string | null;
  eventStreamStatus: EventStreamStatus;
  eventStreamHint: string | null;
  showReasoningTraces: boolean;
  leadModelApprovalEnabled: boolean;
  sessionRecapEnabled: boolean;
  sessionSuggestionEnabled: boolean;
  sessionWorkEnabled: boolean;
  /** What "Continue with another model" does by default with the session's running shell commands and subagents. */
  continueWithModelMode: ContinueWorkMode;
  /** How sessions enter In work besides Track; the server acts on it. */
  sessionWorkEntry: SessionWorkEntry;
  sessionDoneHintEnabled: boolean;
  sessionWorkAutoDoneDays: number;
  sessionReviewOfferEnabled: boolean;
  sessionGoalEnabled: boolean;
  sessionGoalChecker: SessionGoalChecker;
  sessionGoalMaxAutoTurns: number;
  sessionGoalAuditTimeout: SessionGoalAuditTimeout;
  sessionGoalAuditTimeoutSeconds: number;
  sessionGoalDefaultBudgetEnabled: boolean;
  sessionGoalDefaultBudget: number;
  /** A model writes the goal spec from the armed message (the composer's sparkle switch). */
  sessionGoalWriterEnabled: boolean;
  /** Show the written spec for approval before sending; off sends it straight away. */
  sessionGoalWriterReview: boolean;
  sessionGoalWriterSendMode: SessionGoalWriterSendMode;
  /** Every goal objective, from any entry point, goes through the goal writer. */
  sessionGoalRewriteAll: boolean;
  /** Whether a model pick during a run waits for the next prompt or restarts the current one. */
  activeRunModelChangeBehavior: ActiveRunModelChangeBehavior;
  sessionGoalAutoCreate: SessionGoalAutoCreate;
  /** The most characters a goal objective keeps; a longer one is condensed when saved. */
  sessionGoalObjectiveCharLimit: number;
  /** The most of an objective the progress check reads. */
  sessionGoalCheckObjectiveCharLimit: number;
  /** A writer model or effort chosen in a goal window becomes the Settings default. */
  sessionGoalWriterRememberChoice: boolean;
  collapsibleThinkingBlocks: boolean;
  expandReasoningWhileStreaming: boolean;
  showDeletionDialog: boolean;
  autoDeleteEnabled: boolean;
  autoSaveEnabled: boolean;
  fileEditorWrapLines: boolean;
  fileEditorLineBlame: boolean;
  confirmFileTreeMove: boolean;
  layoutAnimations: boolean;
  sidebarEdgePeekEnabled: boolean;
  openLinksInBrowserPanel: boolean;
  liveBrowserTabLimit: number;
  agentBrowserSharesLogins: boolean;
  openTrackerLinksOnBoard: boolean;
  /** Minutes an agent's question waits before it closes unanswered; 0 never closes it. */
  questionTimeoutMinutes: number;
  /** An agent's question closes as soon as it is asked, so the agent goes on; the user answers it later from the chat. */
  questionsInBackground: boolean;
  autoDeleteAfterDays: number;
  sessionRetentionAction: SessionRetentionAction;
  sessionRetentionOnlyArchived: boolean;
  sessionRetentionIncludeInWork: boolean;
  mergedWorktreeCleanupEnabled: boolean;
  worktreeArchiveOnDoneEnabled: boolean;
  autoDeleteLastRunAt: number | null;
  messageLimit: number;
  fontSize: number;
  chatFontSize: number;
  chatLineHeight: number;
  globalDraftStarters: DraftStarterRef[] | null;
  draftStartersVisible: boolean;
  terminalFontSize: number;
  terminalShell: TerminalShell;
  terminalLoginShells: TerminalShell[];
  terminalCloseOnExit: boolean;
  terminalOpenOnProjectAction: boolean;
  editorFontSize: number;
  uiFont: UiFontOption;
  monoFont: MonoFontOption;
  customUiFont: string;
  customMonoFont: string;
  uiFontWeight: UiFontWeight;
  padding: number;
  cornerRadius: number;
  inputBarOffset: number;
  mobileKeyboardMode: MobileKeyboardMode;

  favoriteModels: Array<{ providerID: string; modelID: string }>;
  hiddenModels: Array<{ providerID: string; modelID: string }>;
  providerOrder: string[];
  collapsedModelProviders: string[];
  customProviderIcons: Record<string, CustomProviderIcon>;
  customProviderLogos: Record<string, CustomProviderLogo>;
  recentModels: Array<{ providerID: string; modelID: string }>;
  lastSelectedModel: string | undefined;
  lastSelectedModelOrigin: { model: string; upstream: UpstreamKey } | undefined;
  recentAgents: string[];
  favoriteAgents: string[];
  recentEfforts: Record<string, string[]>;
  /** Per-model baseline effort. An absent key sends no effort unless another explicit default applies. */
  modelDefaultVariants: Record<string, string>;
  /** `provider/model` keys whose default effort is locked: every send to the model runs at it. */
  modelDefaultVariantLocks: string[];
  lastUsedEfforts: Record<string, string | null>;

  diffLayoutPreference: 'dynamic' | 'inline' | 'side-by-side';
  diffFileLayout: Record<string, 'inline' | 'side-by-side'>;
  diffWrapLines: boolean;
  diffHideWhitespace: boolean;
  diffFileListMode: 'flat' | 'tree';
  diffFileTreeWidth: number;
  walkthroughTocWidth: number;
  gitChangesViewMode: 'flat' | 'tree';
  gitChangesViewModeExplicit: boolean;
  gitShowAllRepositories: boolean;
  lastGitPanelScope: Exclude<PendingDiffScope, 'staged'>;
  toolJsonViewMode: 'summary' | 'formatted' | 'raw';
  isTimelineDialogOpen: boolean;
  isPromptNavigatorPanelOpen: boolean;
  isImagePreviewOpen: boolean;
  nativeNotificationsEnabled: boolean;
  notificationMode: 'always' | 'hidden-only';
  suppressMobilePushWhileDesktopActive: boolean;
  notifyOnSubtasks: boolean;
  dockBadgeEnabled: boolean;
  alwaysShowScrollbars: boolean;
  mobileKeepScreenAwake: MobileKeepScreenAwake;
  questionsInChat: boolean;

  notifyOnCompletion: boolean;
  notifyOnWorkDone: boolean;
  notifyOnWaitingOnYou: boolean;
  notifyOnPullRequests: boolean;
  notifyOnError: boolean;
  notifyOnSubagentErrors: boolean;
  notifyOnQuestion: boolean;

  notificationTemplates: {
    completion: { title: string; message: string };
    error: { title: string; message: string };
    question: { title: string; message: string };
    subtask: { title: string; message: string };
    workDone: { title: string; message: string };
    waitingOnYou: { title: string; message: string };
  };

  summarizeLastMessage: boolean;
  summaryThreshold: number;
  summaryLength: number;
  maxLastMessageLength: number;

  showTerminalQuickKeysOnDesktop: boolean;
  sessionTabsEnabled: boolean;
  sessionTabsPerWorkspace: boolean;
  showOpenCodeUpdateNotifications: boolean;
  agentControlToolEnabled: boolean;
  agentScheduleToolEnabled: boolean;
  agentWebToolEnabled: boolean;
  messageSearchEnabled: boolean;
  /** Keep a local history of manual model and effort choices, for notes and Settings suggestions. On by default. */
  modelChoiceRecordingEnabled: boolean;
  browserProvider: string;
  agentMemoryToolEnabled: boolean;
  agentKnowledgeToolEnabled: boolean;
  agentNotifyToolEnabled: boolean;
  agentUsageToolEnabled: boolean;
  agentTerminalToolEnabled: boolean;
  agentActionsToolEnabled: boolean;
  agentImageToolEnabled: boolean;
  agentImageModel: string;
  agentMemoryDreamingEnabled: boolean;
  agentMemoryDreamingModel: string;
  agentMemoryDreamingVariant: string;
  agentRenderToolEnabled: boolean;
  agentSecretToolEnabled: boolean;
  agentWorkflowToolEnabled: boolean;
  agentWorkflowAutoApprove: boolean;
  agentWorkflowAutoApproveLeads: boolean;
  leadsAutoCompact: boolean;
  isolatedSpacesEnabled: boolean;
  permissionDefaultMode: PermissionMode;
  agentMemoryFeatureAvailable: boolean;
  agentWorkflowFeatureAvailable: boolean;
  routingFeatureAvailable: boolean;
  /**
   * Whether OpenChamber's tool switches reach the running OpenCode without a
   * restart. Server-owned and not persisted, like the flags above.
   */
  managedToolsApplyLive: boolean;
  overviewFeatureAvailable: boolean;
  agentMemoryViewedAt: Record<string, number>;
  projectContextTab: string;
  projectKnowledgePlanRequest: { projectContextId: string; planId: string } | null;
  projectKnowledgeNoteRequest: { projectContextId: string; noteId: string; runtimeKey: string } | null;
  inputSpellcheckEnabled: boolean;
  largeTextPasteBehavior: LargeTextPasteBehavior;
  agentTerminalsPlacement: AgentTerminalsPlacement;
  agentTerminalNames: Record<string, string>;
  documentAttachBehavior: DocumentAttachBehavior;
  enterToSend: boolean;
  enterToSendConfigured: boolean;
  mobileReturnKeySends: boolean;
  chatWidth: ChatWidth;
  codeBlockLineWrap: boolean;
  tableCellWrap: boolean;
  copyMessagesAsPlainText: boolean;
  imageExportTarget: ImageExportTarget;
  selectionQuickReplies: SelectionQuickReply[];
  showToolFileIcons: boolean;
  showTurnChangedFiles: boolean;
  keepEarlierReplies: boolean;
  keepStepNotes: boolean;
  expandAllSteps: boolean;
  timeFormatPreference: TimeFormatPreference;
  weekStartPreference: WeekStartPreference;
  desktopWindowControlsPosition: DesktopWindowControlsPosition;
  desktopWindowControlsStyle: DesktopWindowControlsStyle;
  mermaidRenderingMode: MermaidRenderingMode;
  userMessageRenderingMode: UserMessageRenderingMode;
  collapsibleUserMessages: boolean;
  stickyUserHeader: boolean;
  promptNavigatorEnabled: boolean;
  showSplitAssistantMessageActions: boolean;
  allowPromptingSubagentSessions: boolean;
  attachmentSaveMode: AttachmentSaveMode;
  snippetPickerEnabled: boolean;
  keepModelOnAgentSwitch: boolean;
  isExpandedInput: boolean;
  reportUsage: boolean;
  shortcutOverrides: Record<string, ShortcutCombo>;
  fileEditorKeymap: FileEditorKeymap;
  fileEditorVimMappings: string;

  setTheme: (theme: 'light' | 'dark' | 'system') => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarFoldedForExpandedZone: (folded: boolean) => void;
  setSidebarFoldedForSide: (side: 'left' | 'right' | null) => void;
  setSidebarWidth: (width: number) => void;
  setContextRailOrder: (order: string[]) => void;
  toggleContextEditorTree: () => void;
  toggleContextEditor: () => void;
  setContextEditorTreeWidth: (width: number) => void;
  setGitSidebarWidth: (width: number) => void;
  setWorkflowsSidebarWidth: (width: number) => void;
  openContextSurface: (directory: string, mode: ContextPanelMode) => void;
  openContextPanelTab: (directory: string, tab: ContextPanelTabDescriptor, options?: { reveal?: boolean; recordReturn?: boolean }) => void;
  openTrackerItem: (directory: string, item: { url: string; key: string; label: string; targetDirectory: string | null }) => string | null;
  openContextDiff: (directory: string, filePath: string, staged?: boolean, scope?: PendingDiffScope | null) => void;
  openCommentLocation: (request: CommentLocationRequest) => void;
  openContextFile: (directory: string, filePath: string, options?: { preview?: boolean; expanded?: boolean }) => void;
  pinContextPanelTab: (directory: string, tabID: string) => void;
  openContextFileAtLine: (directory: string, filePath: string, line: number, column?: number, options?: { preview?: boolean }) => void;
  openContextOverview: (directory: string) => void;
  openContextPreview: (directory: string, url: string) => void;
  openContextBrowser: (directory: string, url?: string, options?: { reveal?: boolean }) => void;
  openNewContextBrowserTab: (directory: string) => void;
  openAgentBrowserTab: (directory: string, url: string, ownerSessionId: string | null, options?: { usesUserLogins?: boolean }) => string | null;
  setContextPanelTabTargetPath: (directory: string, tabID: string, targetPath: string) => void;
  moveContextFilePaths: (directory: string, fromPath: string, toPath: string, filesRoot?: string) => void;
  setActiveContextPanelTab: (directory: string, tabID: string) => void;
  reorderContextPanelTabs: (directory: string, activeTabID: string, overTabID: string) => void;
  closeContextPanelTab: (directory: string, tabID: string) => void;
  closeContextFile: (directory: string, filePath: string) => void;
  closeContextPanelTabs: (directory: string, tabIds: readonly string[], options?: { onlyHere?: boolean }) => void;
  closeContextPanel: (directory: string) => void;
  toggleContextPanel: (directory: string) => void;
  closeContextZone: (
    directory: string,
    zone: ContextZone,
    options?: { returnToPrevious?: boolean; eligibleTabIds?: ReadonlySet<string>; onlyHere?: boolean },
  ) => void;
  toggleContextPanelExpanded: (directory: string, zone?: ContextZone) => void;
  setContextZoneSize: (zone: ContextZone, size: number) => void;
  setContextZoneExpandedChatSize: (zone: ContextZone, size: number) => void;
  moveContextSurfaceToZone: (mode: ContextPanelMode, zone: ContextZone) => void;
  setPanelsRememberedPerFolder: (directory: string, remembered: boolean) => void;
  showSharedContextPanels: (directory: string, available: readonly ContextPanelMode[], arrived?: readonly ContextPanelMode[]) => void;
  setContextRailDock: (dock: RailDock) => void;
  setWorkStatusSectionExpanded: (sectionId: string, expanded: boolean) => void;
  setMessageQueueExpanded: (expanded: boolean) => void;
  setWorkStatusScrollTop: (scrollTop: number) => void;
  setWorkStatusPanelEnabled: (enabled: boolean) => void;
  setWorkStatusPanelVisible: (visible: boolean) => void;
  setWorkStatusPanelFits: (fits: boolean) => void;
  setWorkStatusOverlayOpen: (open: boolean) => void;
  setWorkStatusSectionVisible: (sectionId: string, visible: boolean) => void;
  setWorkStatusHiddenSections: (sectionIds: string[]) => void;
  setWorkStatusSectionOrder: (sectionIds: readonly string[]) => void;
  setContextRailSurfaceVisible: (surfaceId: string, visible: boolean) => void;
  setContextRailHiddenSurfaces: (surfaceIds: string[]) => void;
  setMobileWorkspaceTabOrder: (order: readonly string[]) => void;
  setMobileWorkspaceTabVisible: (tab: MobileWorkspaceTab, visible: boolean, extensions?: readonly PluginContextPanelMode[]) => void;
  setMobileWorkStatusSectionVisible: (sectionId: string, visible: boolean) => void;
  setMobileWorkStatusHiddenSections: (sectionIds: string[]) => void;
  setSessionSwitcherOpen: (open: boolean) => void;
  setSessionDropdownOpen: (open: boolean) => void;
  setPendingDiffFile: (filePath: string | null, staged?: boolean, scope?: PendingDiffScope | null) => void;
  setPendingCommentLocation: (location: CommentLocationRequest | null) => void;
  setPendingTurnDiffFile: (request: { file: string; sessionId: string | null; turnId?: string; panelSessionId: string | null } | null) => void;
  setPendingFileNavigation: (navigation: PendingFileNavigation | null) => void;
  setPendingFileFocusPath: (path: string | null) => void;
  navigateToDiff: (filePath: string, staged?: boolean, scope?: PendingDiffScope | null) => void;
  consumePendingDiffFile: () => string | null;
  setIsMobile: (isMobile: boolean) => void;
  toggleCommandPalette: () => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setFileContentSearchOpen: (open: boolean) => void;
  toggleHelpDialog: () => void;
  setHelpDialogOpen: (open: boolean) => void;
  setProjectActionsDialogOpen: (open: boolean) => void;
  setAboutDialogOpen: (open: boolean) => void;
  setOpenCodeStatusDialogOpen: (open: boolean) => void;
  setOpenCodeStatusText: (text: string) => void;
  setSessionCreateDialogOpen: (open: boolean) => void;
  setScheduledTasksDialogOpen: (open: boolean) => void;
  setArchivePageOpen: (open: boolean, search?: string) => void;
  setIntegrationsCatalogOpen: (open: boolean) => void;
  setUsageStatsPageOpen: (open: boolean) => void;
  setSourceBoardOpen: (open: boolean) => void;
  setOverviewOpen: (open: boolean) => void;
  setOpenGuestPage: (id: string | null) => void;
  forceCloseGuestPage: (expectedId?: string) => void;
  setWorktreesPageProjectId: (projectId: string | null) => void;
  setSpacesPageProjectId: (projectId: string | null) => void;
  closeMainSurfaces: () => void;
  setSettingsDialogOpen: (open: boolean) => void;
  setNewWorktreeDialogOpen: (open: boolean, project?: UIStore['newWorktreeDialogProject']) => void;
  setModelSelectorOpen: (open: boolean) => void;
  applyTheme: () => void;
  setSidebarSection: (section: SidebarSection) => void;
  setSettingsPage: (slug: string) => void;
  setSettingsProjectsSelectedId: (projectId: string | null) => void;
  setSettingsProjectPath: (path: string | null) => void;
  setSettingsProvidersConnectRequested: (requested: boolean) => void;
  setSettingsProvidersClassificationRequested: (requested: boolean) => void;
  setSettingsProvidersCustomRequested: (requested: boolean) => void;
  setSettingsProvidersOpenRequested: (providerId: string | null) => void;
  setSettingsTunnelModeRequested: (mode: string | null) => void;
  requestSettingsJump: (page: string, itemId?: string | null) => void;
  openSettingsAt: (page: string, itemId?: string | null) => void;
  clearSettingsJumpRequest: () => void;
  setSettingsRemoteInstancesSelectedId: (instanceId: string | null) => void;
  setEventStreamStatus: (status: EventStreamStatus, hint?: string | null) => void;
  setShowReasoningTraces: (value: boolean) => void;
  setSessionRecapEnabled: (value: boolean) => void;
  setSessionSuggestionEnabled: (value: boolean) => void;
  setSessionWorkEnabled: (value: boolean) => void;
  setContinueWithModelMode: (value: ContinueWorkMode) => void;
  setSessionWorkEntry: (value: SessionWorkEntry) => void;
  setSessionDoneHintEnabled: (value: boolean) => void;
  setSessionWorkAutoDoneDays: (days: number) => void;
  setSessionReviewOfferEnabled: (value: boolean) => void;
  setSessionGoalEnabled: (value: boolean) => void;
  setSessionGoalChecker: (value: SessionGoalChecker) => void;
  setSessionGoalMaxAutoTurns: (value: number) => void;
  setSessionGoalAuditTimeout: (value: SessionGoalAuditTimeout) => void;
  setSessionGoalAuditTimeoutSeconds: (value: number) => void;
  setSessionGoalDefaultBudgetEnabled: (value: boolean) => void;
  setSessionGoalDefaultBudget: (value: number) => void;
  setSessionGoalWriterEnabled: (value: boolean) => void;
  setSessionGoalWriterReview: (value: boolean) => void;
  setSessionGoalWriterSendMode: (value: SessionGoalWriterSendMode) => void;
  setSessionGoalRewriteAll: (value: boolean) => void;
  setActiveRunModelChangeBehavior: (value: ActiveRunModelChangeBehavior) => void;
  setSessionGoalAutoCreate: (value: SessionGoalAutoCreate) => void;
  setSessionGoalObjectiveCharLimit: (value: number) => void;
  setSessionGoalCheckObjectiveCharLimit: (value: number) => void;
  setSessionGoalWriterRememberChoice: (value: boolean) => void;
  setCollapsibleThinkingBlocks: (value: boolean) => void;
  setExpandReasoningWhileStreaming: (value: boolean) => void;
  setShowDeletionDialog: (value: boolean) => void;
  setAutoDeleteEnabled: (value: boolean) => void;
  setMergedWorktreeCleanupEnabled: (value: boolean) => void;
  setWorktreeArchiveOnDoneEnabled: (value: boolean) => void;
  setAutoSaveEnabled: (value: boolean) => void;
  setFileEditorWrapLines: (value: boolean) => void;
  setFileEditorLineBlame: (value: boolean) => void;
  setConfirmFileTreeMove: (value: boolean) => void;
  setLayoutAnimations: (value: boolean) => void;
  setSidebarEdgePeekEnabled: (value: boolean) => void;
  setOpenLinksInBrowserPanel: (value: boolean) => void;
  setLiveBrowserTabLimit: (value: number) => void;
  setAgentBrowserSharesLogins: (value: boolean) => void;
  setOpenTrackerLinksOnBoard: (value: boolean) => void;
  setQuestionTimeoutMinutes: (value: number) => void;
  setQuestionsInBackground: (value: boolean) => void;
  setFileTreeSide: (side: 'left' | 'right') => void;
  setAutoDeleteAfterDays: (days: number) => void;
  setSessionRetentionAction: (value: SessionRetentionAction) => void;
  setSessionRetentionOnlyArchived: (value: boolean) => void;
  setSessionRetentionIncludeInWork: (value: boolean) => void;
  setAutoDeleteLastRunAt: (timestamp: number | null) => void;
  setMessageLimit: (value: number) => void;
  setFontSize: (size: number) => void;
  setChatFontSize: (size: number) => void;
  setChatLineHeight: (percent: number) => void;
  setGlobalDraftStarters: (refs: DraftStarterRef[]) => void;
  setDraftStartersVisible: (value: boolean) => void;
  setTerminalFontSize: (size: number) => void;
  setTerminalShell: (shell: TerminalShell) => void;
  setTerminalLoginShells: (shells: TerminalShell[]) => void;
  setTerminalCloseOnExit: (value: boolean) => void;
  setTerminalOpenOnProjectAction: (value: boolean) => void;
  setEditorFontSize: (size: number) => void;
  setUiFont: (font: UiFontOption) => void;
  setMonoFont: (font: MonoFontOption) => void;
  setCustomUiFont: (family: string) => void;
  setCustomMonoFont: (family: string) => void;
  setUiFontWeight: (weight: UiFontWeight) => void;
  setPadding: (size: number) => void;
  setCornerRadius: (radius: number) => void;
  setInputBarOffset: (offset: number) => void;
  setMobileKeyboardMode: (mode: MobileKeyboardMode) => void;
  applyTypography: () => void;
  applyPadding: () => void;
  toggleFavoriteModel: (providerID: string, modelID: string) => void;
  reorderFavoriteModel: (
    activeProviderID: string,
    activeModelID: string,
    overProviderID: string,
    overModelID: string,
  ) => void;
  setProviderOrder: (orderedProviderIDs: string[]) => void;
  setCustomProviderIcon: (providerID: string, icon: CustomProviderIcon | null) => void;
  setCustomProviderLogo: (providerID: string, logo: CustomProviderLogo | null) => void;
  toggleHiddenModel: (providerID: string, modelID: string) => void;
  isHiddenModel: (providerID: string, modelID: string) => boolean;
  hideAllModels: (providerID: string, modelIDs: string[]) => void;
  showAllModels: (providerID: string) => void;
  toggleModelProviderCollapsed: (providerID: string) => void;
  setModelProvidersCollapsed: (providerIDs: string[], collapsed: boolean) => void;
  isFavoriteModel: (providerID: string, modelID: string) => boolean;
  addRecentModel: (providerID: string, modelID: string) => void;
  setLastSelectedModel: (providerID: string, modelID: string, directory: string | null) => void;
  addRecentAgent: (agentName: string) => void;
  toggleFavoriteAgent: (agentName: string) => void;
  addRecentEffort: (providerID: string, modelID: string, variant: string | undefined) => void;
  setModelDefaultVariant: (providerID: string, modelID: string, variant: string | undefined) => void;
  /** Locks or unlocks a model's default effort; there is nothing to lock without one. */
  setModelDefaultVariantLocked: (providerID: string, modelID: string, locked: boolean) => void;
  rememberLastUsedEffort: (providerID: string, modelID: string, variant: string | null) => void;
  setDiffLayoutPreference: (mode: 'dynamic' | 'inline' | 'side-by-side') => void;
  setDiffLayoutForAllFiles: (mode: 'inline' | 'side-by-side') => void;
  setDiffFileLayout: (filePath: string, mode: 'inline' | 'side-by-side') => void;
  setDiffWrapLines: (wrap: boolean) => void;
  setDiffHideWhitespace: (hide: boolean) => void;
  setDiffFileListMode: (mode: 'flat' | 'tree') => void;
  setDiffFileTreeWidth: (width: number) => void;
  setWalkthroughTocWidth: (width: number) => void;
  setGitChangesViewMode: (mode: 'flat' | 'tree') => void;
  setGitShowAllRepositories: (show: boolean) => void;
  setLastGitPanelScope: (scope: Exclude<PendingDiffScope, 'staged'>) => void;
  setToolJsonViewMode: (mode: 'summary' | 'formatted' | 'raw') => void;
  setRunOverviewKey: (runKey: string | null) => void;
  setTimelineDialogOpen: (open: boolean) => void;
  setPromptNavigatorPanelOpen: (open: boolean) => void;
  togglePromptNavigatorPanel: () => void;
  setImagePreviewOpen: (open: boolean) => void;
  setNativeNotificationsEnabled: (value: boolean) => void;
  setNotificationMode: (mode: 'always' | 'hidden-only') => void;
  setShowTerminalQuickKeysOnDesktop: (value: boolean) => void;
  setSessionTabsEnabled: (value: boolean) => void;
  setSessionTabsPerWorkspace: (value: boolean) => void;
  setSuppressMobilePushWhileDesktopActive: (value: boolean) => void;
  setNotifyOnSubtasks: (value: boolean) => void;
  setDockBadgeEnabled: (value: boolean) => void;
  setAlwaysShowScrollbars: (value: boolean) => void;
  setMobileKeepScreenAwake: (value: MobileKeepScreenAwake) => void;
  setQuestionsInChat: (value: boolean) => void;
  setNotifyOnCompletion: (value: boolean) => void;
  setNotifyOnWorkDone: (value: boolean) => void;
  setNotifyOnWaitingOnYou: (value: boolean) => void;
  setNotifyOnPullRequests: (value: boolean) => void;
  setNotifyOnError: (value: boolean) => void;
  setNotifyOnSubagentErrors: (value: boolean) => void;
  setNotifyOnQuestion: (value: boolean) => void;
  setNotificationTemplates: (
    templates: UIStore['notificationTemplates'] | ((current: UIStore['notificationTemplates']) => UIStore['notificationTemplates']),
  ) => void;
  setSummarizeLastMessage: (value: boolean) => void;
  setSummaryThreshold: (value: number) => void;
  setSummaryLength: (value: number) => void;
  setMaxLastMessageLength: (value: number) => void;
  setShowOpenCodeUpdateNotifications: (value: boolean) => void;
  setAgentControlToolEnabled: (value: boolean) => void;
  setAgentScheduleToolEnabled: (value: boolean) => void;
  setAgentWebToolEnabled: (value: boolean) => void;
  setMessageSearchEnabled: (value: boolean) => void;
  setModelChoiceRecordingEnabled: (value: boolean) => void;
  setBrowserProvider: (value: string) => void;
  setAgentMemoryToolEnabled: (value: boolean) => void;
  setAgentKnowledgeToolEnabled: (value: boolean) => void;
  setAgentNotifyToolEnabled: (value: boolean) => void;
  setAgentUsageToolEnabled: (value: boolean) => void;
  setAgentTerminalToolEnabled: (value: boolean) => void;
  setAgentActionsToolEnabled: (value: boolean) => void;
  setAgentImageToolEnabled: (value: boolean) => void;
  setAgentImageModel: (value: string) => void;
  setAgentMemoryDreamingEnabled: (value: boolean) => void;
  setAgentMemoryDreamingModel: (value: string) => void;
  setAgentMemoryDreamingVariant: (value: string) => void;
  setAgentRenderToolEnabled: (value: boolean) => void;
  setAgentSecretToolEnabled: (value: boolean) => void;
  setAgentWorkflowToolEnabled: (value: boolean) => void;
  setIsolatedSpacesEnabled: (value: boolean) => void;
  setPermissionDefaultMode: (value: PermissionMode) => void;
  setAgentMemoryFeatureAvailable: (value: boolean) => void;
  setAgentWorkflowFeatureAvailable: (value: boolean) => void;
  setRoutingFeatureAvailable: (value: boolean) => void;
  setManagedToolsApplyLive: (value: boolean) => void;
  setOverviewFeatureAvailable: (value: boolean) => void;
  markAgentMemoryViewed: (key: string, viewedAt: number) => void;
  setProjectContextTab: (value: string) => void;
  openProjectKnowledgePlan: (directory: string, projectContextId: string, planId: string) => void | 'forwarded';
  openWorkflowRunInPanel: (directory: string, selectionKey: string, runId: string, scope: string, revalidate?: () => Promise<void>) => Promise<boolean | 'cancelled'>;
  clearProjectKnowledgePlanRequest: () => void;
  requestProjectKnowledgeNote: (projectContextId: string, noteId: string) => void;
  clearProjectKnowledgeNoteRequest: () => void;
  setInputSpellcheckEnabled: (value: boolean) => void;
  setLargeTextPasteBehavior: (value: LargeTextPasteBehavior) => void;
  setAgentTerminalsPlacement: (value: AgentTerminalsPlacement) => void;
  setAgentTerminalName: (ptyID: string, name: string) => void;
  setDocumentAttachBehavior: (value: DocumentAttachBehavior) => void;
  setEnterToSend: (value: boolean) => void;
  setMobileReturnKeySends: (value: boolean) => void;
  setEnterToSendConfigured: (value: boolean) => void;
  setChatWidth: (value: ChatWidth) => void;
  setCodeBlockLineWrap: (value: boolean) => void;
  setTableCellWrap: (value: boolean) => void;
  setCopyMessagesAsPlainText: (value: boolean) => void;
  setImageExportTarget: (value: ImageExportTarget) => void;
  setSelectionQuickReplies: (value: SelectionQuickReply[]) => void;
  setShowToolFileIcons: (value: boolean) => void;
  setShowTurnChangedFiles: (value: boolean) => void;
  setKeepEarlierReplies: (value: boolean) => void;
  setKeepStepNotes: (value: boolean) => void;
  setExpandAllSteps: (value: boolean) => void;
  setTimeFormatPreference: (value: TimeFormatPreference) => void;
  setWeekStartPreference: (value: WeekStartPreference) => void;
  setDesktopWindowControlsPosition: (value: DesktopWindowControlsPosition) => void;
  setDesktopWindowControlsStyle: (value: DesktopWindowControlsStyle) => void;
  setMermaidRenderingMode: (value: MermaidRenderingMode) => void;
  setUserMessageRenderingMode: (value: UserMessageRenderingMode) => void;
  setCollapsibleUserMessages: (value: boolean) => void;
  setStickyUserHeader: (value: boolean) => void;
  setPromptNavigatorEnabled: (value: boolean) => void;
  setShowSplitAssistantMessageActions: (value: boolean) => void;
  setAllowPromptingSubagentSessions: (value: boolean) => void;
  setAttachmentSaveMode: (value: AttachmentSaveMode) => void;
  setSnippetPickerEnabled: (value: boolean) => void;
  setKeepModelOnAgentSwitch: (value: boolean) => void;
  viewPagerPage: 'left' | 'center' | 'right';
  setViewPagerPage: (page: 'left' | 'center' | 'right') => void;
  toggleExpandedInput: () => void;
  setExpandedInput: (value: boolean) => void;
  requestParallelComposer: (prompt?: string, options?: { isolate?: boolean; plan?: ParallelRunPlan }) => void;
  consumeParallelComposerRequest: (id: number) => void;
  setReportUsage: (value: boolean) => void;
  setShortcutOverride: (actionId: string, combo: ShortcutCombo) => void;
  clearShortcutOverride: (actionId: string) => void;
  resetAllShortcutOverrides: () => void;
  setFileEditorKeymap: (value: FileEditorKeymap) => void;
  setFileEditorVimMappings: (value: string) => void;
}



export type UIStoreSlice<Keys extends keyof UIStore> = StateCreator<UIStore, [], [], Pick<UIStore, Keys>>;
