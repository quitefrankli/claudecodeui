import { Maximize2, X } from 'lucide-react';
import React, { lazy, Suspense, useCallback, useEffect, useRef, type Dispatch, type SetStateAction, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChatInterface } from '@/modules/chat';
import { FileTree } from '@/modules/file-tree';
import { StandaloneShell } from '@/modules/standalone-shell';
import { GitPanel } from '@/modules/git-panel';
import { PluginTabContent } from '@/modules/plugins';
import { BrowserUsePanel, useBrowserUseEnabled } from '@/modules/browser-use';
import { usePaletteOpsRegister } from '@/modules/command-palette';
import { TaskMasterPanel, useTaskMasterProjectSync, useTasksSettings } from '@/modules/task-master';
import type { AppTab, CodeEditorDiffInfo, DirectoryRevealRequest, Project, ProjectSession, SessionEstablishedContext, SessionNavigationOptions, SessionWorkspace, SettingsMainTab } from '@/shared/types';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { getSessionTitle } from '@/shared/utils';
import { useFileOpenResolver } from '@/modules/project-workspace/hooks/useFileOpenResolver';
import { EditorSidebar, useEditorSidebar } from '@/modules/code-editor';
import WorkspaceHeader from '@/modules/project-workspace/WorkspaceHeader';
import SessionFolderState from '@/modules/project-workspace/SessionFolderState';
import WorkspaceStateView from '@/modules/project-workspace/WorkspaceStateView';
import WorkspaceErrorBoundary from '@/modules/project-workspace/WorkspaceErrorBoundary';

// The graph library is only needed by those who open the map.
const SessionMap = lazy(async () => ({ default: (await import('@/modules/session-map')).SessionMap }));

/** A file asked for while the session's folder was still unknown. */
type PendingFileOpen = {
  sessionId: string | null;
  filePath: string;
  diffInfo: CodeEditorDiffInfo | null;
  line: number | null;
  /** The path may be partial (a link in the chat) and has to be found in the folder first. */
  isReference: boolean;
};

type WorkspaceMainProps = {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  /** Sessions waiting on the user, which the map and the commit graph mark. */
  attentionSessionIds: ReadonlySet<string>;
  /** The session id the route names, so the composer never mistakes "not resolved yet" for "brand-new chat". */
  routeSessionId?: string | null;
  /** The folder the selected session works in: read files, git and the shell through this, and everything else through `selectedProject`. */
  workspace: SessionWorkspace;
  activeTab: AppTab;
  setActiveTab: Dispatch<SetStateAction<AppTab>>;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  isMobile: boolean;
  onMenuClick: () => void;
  isLoading: boolean;
  onNavigateToSession: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  /** Opens a blank new session in a project — used by the chat to take a quote into one. */
  onNewSession: (project: Project) => void;
  onSessionEstablished: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings: (tab?: SettingsMainTab) => void;
  externalMessageUpdate: number;
  newSessionTrigger: number;
  /** Switches the app to another project — used by the git panel's Worktrees view. */
  onProjectSelect: (project: Project) => void;
  /** Silently re-syncs the sidebar project list after worktree projects change. */
  onProjectsRefresh: () => void;
  /** Persists a new title for a session; resolves false when the backend refuses it. Used by the header's inline rename. */
  onRenameSession: (sessionId: string, summary: string) => Promise<boolean>;
};

/** Rendered by ProjectMainRegion to show the selected project's active tab: chat, files, shell, git, map, tasks, browser or a plugin. */
function WorkspaceMain({
  selectedProject,
  selectedSession,
  attentionSessionIds,
  routeSessionId = null,
  workspace,
  activeTab,
  setActiveTab,
  ws,
  sendMessage,
  isMobile,
  onMenuClick,
  isLoading,
  onNavigateToSession,
  onNewSession,
  onSessionEstablished,
  onShowSettings,
  externalMessageUpdate,
  newSessionTrigger,
  onProjectSelect,
  onProjectsRefresh,
  onRenameSession,
}: WorkspaceMainProps) {
  const { t } = useTranslation();
  const preferences = useUiPreferences();
  const { showRawParameters, showThinking, sendByCtrlEnter } = preferences;

  const { tasksEnabled, isTaskMasterInstalled } = useTasksSettings();
  const browserUseEnabled = useBrowserUseEnabled();

  useTaskMasterProjectSync(selectedProject);
  // The folder an in-chat `path/` reference asked to reveal. Held as an object
  // so that re-clicking the same folder is a new request the tree acts on.
  const [revealDirectory, setRevealDirectory] = useState<DirectoryRevealRequest | null>(null);

  // Whether the map tab shows the selected session's chat beside the map.
  const [isMapChatOpen, setIsMapChatOpen] = useState(false);

  const shouldShowTasksTab = Boolean(tasksEnabled && isTaskMasterInstalled);
  const shouldShowBrowserTab = browserUseEnabled;

  const {
    editingFile,
    editorWidth,
    editorExpanded,
    hasManualWidth,
    resizeHandleRef,
    handleFileOpen,
    handleCloseEditor,
    closeUnlessUnsaved,
    handleToggleEditorExpand,
    handleResizeStart,
    handleUnsavedChangesChange,
  } = useEditorSidebar({
    selectedProject: workspace.project,
    isMobile,
  });

  // Resolves bare/partial file references (e.g. links inside chat messages) to
  // real project files before opening them in the in-app editor.
  const resolvedFileOpen = useFileOpenResolver(workspace.project, handleFileOpen);

  const selectedSessionId = selectedSession?.id ?? null;
  const { status: workspaceStatus, reload: reloadWorkspace } = workspace;
  const isWorkspaceReady = workspaceStatus === 'ready';

  // Moving into or out of a session's worktree leaves the open file behind: the
  // same path names another file there. Must run before the effect that opens a
  // waiting file.
  const workspaceId = workspace.project?.projectId ?? null;
  const isWorktree = workspace.worktree !== null;
  const previousFolderRef = useRef<{ workspaceId: string; isWorktree: boolean } | null>(null);
  useEffect(() => {
    if (!workspaceId) {
      return;
    }
    const previous = previousFolderRef.current;
    previousFolderRef.current = { workspaceId, isWorktree };
    if (previous && previous.workspaceId !== workspaceId && (previous.isWorktree || isWorktree)) {
      closeUnlessUnsaved();
    }
  }, [closeUnlessUnsaved, isWorktree, workspaceId]);

  const pendingFileOpenRef = useRef<PendingFileOpen | null>(null);

  // Opens the file, or keeps it until the session's folder is known. Where the
  // lookup failed, the files tab says so and offers to try again.
  const openWhenReady = useCallback((request: Omit<PendingFileOpen, 'sessionId'>): boolean => {
    if (!isWorkspaceReady) {
      pendingFileOpenRef.current = { ...request, sessionId: selectedSessionId };
      if (workspaceStatus === 'error') {
        setActiveTab('files');
      }
      return false;
    }
    if (request.isReference) {
      resolvedFileOpen(request.filePath, request.diffInfo ?? undefined, request.line);
      return true;
    }
    return handleFileOpen(request.filePath, request.diffInfo, request.line);
  }, [handleFileOpen, isWorkspaceReady, resolvedFileOpen, selectedSessionId, setActiveTab, workspaceStatus]);

  useEffect(() => {
    const pending = pendingFileOpenRef.current;
    if (!pending || workspaceStatus === 'loading') {
      return;
    }
    pendingFileOpenRef.current = null;
    if (pending.sessionId === selectedSessionId) {
      // After a failure this shows the files tab and keeps waiting.
      openWhenReady(pending);
    }
  }, [openWhenReady, selectedSessionId, workspaceStatus]);

  const openWorkspaceFile = useCallback(
    (filePath: string, diffInfo: CodeEditorDiffInfo | null = null, line: number | null = null) =>
      openWhenReady({ filePath, diffInfo, line, isReference: false }),
    [openWhenReady],
  );

  // The folder the files and git panels last showed. They stay mounted, hidden,
  // while the next one is looked up, so switching between sessions keeps the
  // open tab and expanded folders.
  const panelProjectRef = useRef(workspace.project);
  if (workspace.project) {
    panelProjectRef.current = workspace.project;
  }
  const panelProject = panelProjectRef.current;

  // Merging or removing a worktree can change the selected session's own.
  const refreshProjectsAndWorkspace = useCallback(() => {
    onProjectsRefresh();
    reloadWorkspace();
  }, [onProjectsRefresh, reloadWorkspace]);

  useEffect(() => {
    if (!shouldShowTasksTab && activeTab === 'tasks') {
      setActiveTab('chat');
    }
  }, [shouldShowTasksTab, activeTab, setActiveTab]);

  useEffect(() => {
    if (!shouldShowBrowserTab && activeTab === 'browser') {
      setActiveTab('chat');
    }
  }, [shouldShowBrowserTab, activeTab, setActiveTab]);

  // A session picked anywhere while the map is open, its sidebar included, opens beside it.
  const previousSessionIdRef = useRef(selectedSessionId);
  useEffect(() => {
    if (selectedSessionId && selectedSessionId !== previousSessionIdRef.current && activeTab === 'map') {
      setIsMapChatOpen(true);
    }
    previousSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId, activeTab]);

  const openSessionFromMap = useCallback((sessionId: string) => {
    onNavigateToSession(sessionId);
    if (isMobile) {
      setActiveTab('chat');
    } else {
      setIsMapChatOpen(true);
    }
  }, [isMobile, onNavigateToSession, setActiveTab]);

  const openSessionInChat = useCallback((sessionId: string) => {
    onNavigateToSession(sessionId);
    setActiveTab('chat');
  }, [onNavigateToSession, setActiveTab]);

  // Stable so React.memo(ChatInterface) can bail out: an inline arrow here made
  // every WorkspaceMain render re-render the whole chat tree, including during
  // an editor-divider drag.
  const showAllTasks = useCallback(() => {
    setActiveTab('tasks');
  }, [setActiveTab]);

  const openFile = useCallback((filePath: string) => {
    if (openWorkspaceFile(filePath)) {
      setActiveTab('files');
    }
  }, [openWorkspaceFile, setActiveTab]);

  // Opens the editor side panel in place, keeping the current tab (e.g. chat).
  const openFileInEditor = useCallback((filePath: string, line?: number | null) => {
    openWhenReady({ filePath, diffInfo: null, line: line ?? null, isReference: true });
  }, [openWhenReady]);

  // Directories cannot be read as text: reveal them in the file tree instead.
  const openDirectory = useCallback((directoryPath: string) => {
    setActiveTab('files');
    setRevealDirectory({ path: directoryPath });
  }, [setActiveTab]);

  // Stable arguments keep usePaletteOpsRegister's effect from tearing down and
  // rewriting the whole palette registry on every render.
  usePaletteOpsRegister({ openFile, openFileInEditor, openDirectory });

  if (isLoading) {
    return <WorkspaceStateView mode="loading" isMobile={isMobile} onMenuClick={onMenuClick} />;
  }

  const isMapTab = activeTab === 'map';

  // The map covers every project, so it does not need one to be selected.
  if (!selectedProject && !isMapTab) {
    return <WorkspaceStateView mode="empty" isMobile={isMobile} onMenuClick={onMenuClick} onOpenMap={() => setActiveTab('map')} />;
  }

  const isChatBesideMap = isMapTab && isMapChatOpen && !isMobile && selectedProject !== null && selectedSession !== null;
  const isChatVisible = activeTab === 'chat' || isChatBesideMap;
  const folderState = isWorkspaceReady
    ? null
    : <SessionFolderState hasFailed={workspaceStatus === 'error'} onRetry={reloadWorkspace} />;

  return (
    <div className="flex h-full flex-col">
      <WorkspaceHeader
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        selectedProject={selectedProject}
        selectedSession={selectedSession}
        shouldShowTasksTab={shouldShowTasksTab}
        shouldShowBrowserTab={shouldShowBrowserTab}
        isMobile={isMobile}
        onMenuClick={onMenuClick}
        onRenameSession={onRenameSession}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className={`flex min-h-0 min-w-[200px] overflow-hidden ${isMapTab ? 'flex-row' : 'flex-col'} ${editorExpanded ? 'hidden' : ''} flex-1`}>
          {/* The one chat instance: beside the map it is only moved with CSS, so its draft and scroll position survive. */}
          {selectedProject && (
            <div
              className={isChatBesideMap
                ? 'order-2 flex h-full w-[clamp(20rem,42%,44rem)] shrink-0 flex-col border-l border-border'
                : `h-full ${isChatVisible ? 'block' : 'hidden'}`}
            >
              {isChatBesideMap && (
                <div className="flex shrink-0 items-center gap-1 border-b border-border/60 px-3 py-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">{getSessionTitle(selectedSession)}</div>
                    <div className="truncate text-[11px] text-muted-foreground">{selectedProject.displayName}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('chat')}
                    title={t('sessionMap.openFullChat')}
                    aria-label={t('sessionMap.openFullChat')}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <Maximize2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsMapChatOpen(false)}
                    title={t('sessionMap.closeChat')}
                    aria-label={t('sessionMap.closeChat')}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              )}
              <div className={isChatBesideMap ? 'min-h-0 flex-1' : 'h-full'}>
                <WorkspaceErrorBoundary showDetails>
                  <ChatInterface
                    isActive={isChatVisible}
                    selectedProject={selectedProject}
                    workspace={workspace}
                    selectedSession={selectedSession}
                    routeSessionId={routeSessionId}
                    ws={ws}
                    sendMessage={sendMessage}
                    onFileOpen={openWorkspaceFile}
                    onNavigateToSession={onNavigateToSession}
                    onStartNewSession={onNewSession}
                    onSessionEstablished={onSessionEstablished}
                    onShowSettings={onShowSettings}
                    showRawParameters={showRawParameters}
                    showThinking={showThinking}
                    sendByCtrlEnter={sendByCtrlEnter}
                    externalMessageUpdate={externalMessageUpdate}
                    newSessionTrigger={newSessionTrigger}
                    onShowAllTasks={tasksEnabled ? showAllTasks : null}
                  />
                </WorkspaceErrorBoundary>
              </div>
            </div>
          )}

          {isMapTab && (
            <div className="h-full min-w-0 flex-1">
              <WorkspaceErrorBoundary showDetails>
                <Suspense fallback={null}>
                  <SessionMap
                    selectedSessionId={selectedSessionId}
                    attentionSessionIds={attentionSessionIds}
                    onOpenSession={openSessionFromMap}
                  />
                </Suspense>
              </WorkspaceErrorBoundary>
            </div>
          )}

          {activeTab === 'files' && selectedProject && (
            <div className="h-full overflow-hidden">
              {folderState}
              {panelProject && (
                <div className={isWorkspaceReady ? 'h-full' : 'hidden'}>
                  <FileTree
                    selectedProject={panelProject}
                    onFileOpen={openWorkspaceFile}
                    revealDirectory={isWorkspaceReady ? revealDirectory : null}
                  />
                </div>
              )}
            </div>
          )}

          {activeTab === 'shell' && selectedProject && (
            <div className="h-full w-full overflow-hidden">
              {/* Never kept mounted like the others: it would start the new session in the old folder. */}
              {folderState ?? (
                <StandaloneShell
                  project={workspace.project}
                  session={selectedSession}
                  showHeader={false}
                  isActive={activeTab === 'shell'}
                />
              )}
            </div>
          )}

          {activeTab === 'git' && selectedProject && (
            <div className="h-full overflow-hidden">
              {folderState}
              {panelProject && (
                <div className={isWorkspaceReady ? 'h-full' : 'hidden'}>
                  <GitPanel
                    selectedProject={panelProject}
                    isMobile={isMobile}
                    onFileOpen={openWorkspaceFile}
                    onProjectSelect={onProjectSelect}
                    onProjectsRefresh={refreshProjectsAndWorkspace}
                    selectedSessionId={selectedSessionId}
                    attentionSessionIds={attentionSessionIds}
                    onOpenSession={openSessionInChat}
                  />
                </div>
              )}
            </div>
          )}

          {shouldShowTasksTab && <TaskMasterPanel isVisible={activeTab === 'tasks'} />}

          {shouldShowBrowserTab && activeTab === 'browser' && (
            <div className="h-full overflow-hidden">
              <BrowserUsePanel isVisible={activeTab === 'browser'} onShowSettings={onShowSettings} />
            </div>
          )}

          {activeTab.startsWith('plugin:') && selectedProject && (
            <div className="h-full overflow-hidden">
              {/* Plugins get the real project: they pass its id and path back to archive or delete it. */}
              <PluginTabContent
                pluginName={activeTab.replace('plugin:', '')}
                selectedProject={selectedProject}
                selectedSession={selectedSession}
              />
            </div>
          )}
        </div>

        {selectedProject && (
          <EditorSidebar
            editingFile={editingFile}
            isMobile={isMobile}
            editorExpanded={editorExpanded}
            editorWidth={editorWidth}
            hasManualWidth={hasManualWidth}
            resizeHandleRef={resizeHandleRef}
            onResizeStart={handleResizeStart}
            onCloseEditor={handleCloseEditor}
            onToggleEditorExpand={handleToggleEditorExpand}
            onUnsavedChangesChange={handleUnsavedChangesChange}
            projectPath={workspace.project?.path}
            fillSpace={activeTab === 'files'}
          />
        )}
      </div>
    </div>
  );
}

export default React.memo(WorkspaceMain);
