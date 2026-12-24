import { fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import type { AppTab, Project, ProjectSession, SessionWorkspace } from '@/shared/types';

const chat = vi.hoisted(() => ({ mounts: 0 }));

vi.mock('@/modules/chat', () => ({
  ChatInterface: ({ isActive }: { isActive: boolean }) => {
    useEffect(() => { chat.mounts += 1; }, []);
    return <div data-testid="chat" data-active={isActive} />;
  },
}));
vi.mock('@/modules/session-map', () => ({
  SessionMap: ({ onOpenSession }: { onOpenSession: (id: string) => void }) => (
    <button type="button" onClick={() => onOpenSession('s1')}>open s1</button>
  ),
}));
vi.mock('@/modules/file-tree', () => ({ FileTree: () => null }));
vi.mock('@/modules/standalone-shell', () => ({ StandaloneShell: () => null }));
vi.mock('@/modules/git-panel', () => ({ GitPanel: () => null }));
vi.mock('@/modules/plugins', () => ({ PluginTabContent: () => null }));
vi.mock('@/modules/browser-use', () => ({ BrowserUsePanel: () => null, useBrowserUseEnabled: () => false }));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => undefined }));
vi.mock('@/modules/task-master', () => ({
  TaskMasterPanel: () => null,
  useTaskMasterProjectSync: () => undefined,
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/code-editor', () => ({
  EditorSidebar: () => null,
  useEditorSidebar: () => ({ editorExpanded: false, handleFileOpen: () => true, closeUnlessUnsaved: () => undefined }),
}));
vi.mock('@/shared/context/UiPreferencesContext', () => ({ useUiPreferences: () => ({}) }));
vi.mock('@/modules/project-workspace/hooks/useFileOpenResolver', () => ({ useFileOpenResolver: () => () => undefined }));
vi.mock('@/modules/project-workspace/WorkspaceHeader', () => ({ default: () => null }));

const { default: WorkspaceMain } = await import('@/modules/project-workspace/WorkspaceMain');

const PROJECT: Project = {
  projectId: 'p1', path: '/repo', fullPath: '/repo', displayName: 'repo', isStarred: false, sessions: [],
  sessionMeta: { hasMore: false, total: 0 },
};
const SESSION: ProjectSession = { id: 's1', summary: 'First session' };
const noop = () => undefined;
const WORKSPACE: SessionWorkspace = { status: 'ready', project: PROJECT, worktree: null, reload: noop };

/** Stands in for the workspace state: navigating selects the session, as the route does in the app. */
function Harness({ initialTab, isMobile = false, hasProject = true }: { initialTab: AppTab; isMobile?: boolean; hasProject?: boolean }) {
  const [activeTab, setActiveTab] = useState<AppTab>(initialTab);
  const [session, setSession] = useState<ProjectSession | null>(null);
  return (
    <>
      <output>{activeTab}</output>
      <WorkspaceMain
        selectedProject={hasProject || session ? PROJECT : null}
        selectedSession={session}
        workspace={WORKSPACE}
        attentionSessionIds={new Set()}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        ws={null}
        sendMessage={noop}
        isMobile={isMobile}
        onMenuClick={noop}
        isLoading={false}
        onNavigateToSession={() => setSession(SESSION)}
        onNewSession={noop}
        onSessionEstablished={noop}
        onShowSettings={noop}
        externalMessageUpdate={0}
        newSessionTrigger={0}
        onProjectSelect={noop}
        onProjectsRefresh={noop}
        onRenameSession={async () => true}
      />
    </>
  );
}

const isChatActive = () => screen.getByTestId('chat').dataset.active;

beforeEach(() => { chat.mounts = 0; });

test('the chat opens beside the map, closes and goes full size without being mounted again', async () => {
  render(<Harness initialTab="map" />);
  expect(isChatActive()).toBe('false');

  fireEvent.click(await screen.findByText('open s1'));
  expect(isChatActive()).toBe('true');
  expect(screen.getByText('First session')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Close chat' }));
  expect(isChatActive()).toBe('false');

  fireEvent.click(screen.getByText('open s1'));
  fireEvent.click(screen.getByRole('button', { name: 'Open full chat' }));
  expect(screen.getByRole('status').textContent).toBe('chat');
  expect(isChatActive()).toBe('true');
  expect(chat.mounts).toBe(1);
});

test('on a phone a session opens full screen', async () => {
  render(<Harness initialTab="map" isMobile />);
  fireEvent.click(await screen.findByText('open s1'));
  expect(screen.getByRole('status').textContent).toBe('chat');
});

test('the map needs no project, and is offered where one is missing', async () => {
  render(<Harness initialTab="chat" hasProject={false} />);
  fireEvent.click(screen.getByRole('button', { name: 'Go to Map' }));
  expect(await screen.findByText('open s1')).toBeTruthy();
  expect(screen.queryByTestId('chat')).toBeNull();
});
