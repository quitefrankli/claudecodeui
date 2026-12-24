import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import type { AppTab, Project, SessionWorkspace } from '@/shared/types';

type PanelProps = { selectedProject?: Project; project?: Project; onFileOpen?: (path: string) => unknown };

const spies = vi.hoisted(() => ({
  chatProps: {} as Record<string, unknown>,
  gitProps: {} as Record<string, unknown>,
  taskMasterProject: null as unknown,
  editorProject: undefined as unknown,
  open: vi.fn(() => true),
  closeUnlessUnsaved: vi.fn(),
  paletteOps: {} as { openFileInEditor: (path: string, line?: number) => void },
}));

vi.mock('@/modules/chat', () => ({
  ChatInterface: (props: Record<string, unknown>) => {
    spies.chatProps = props;
    return null;
  },
}));
vi.mock('@/modules/file-tree', () => ({
  FileTree: ({ selectedProject }: PanelProps) => <p>files of {selectedProject?.path}</p>,
}));
vi.mock('@/modules/standalone-shell', () => ({
  StandaloneShell: ({ project }: PanelProps) => <p>shell in {project?.fullPath}</p>,
}));
vi.mock('@/modules/git-panel', () => ({
  GitPanel: (props: Record<string, unknown>) => {
    spies.gitProps = props;
    return <p>git of {(props.selectedProject as Project).projectId}</p>;
  },
}));
vi.mock('@/modules/plugins', () => ({
  PluginTabContent: ({ selectedProject }: PanelProps) => <p>plugin on {selectedProject?.projectId}</p>,
}));
vi.mock('@/modules/browser-use', () => ({ BrowserUsePanel: () => null, useBrowserUseEnabled: () => false }));
vi.mock('@/modules/command-palette', () => ({
  usePaletteOpsRegister: (ops: typeof spies.paletteOps) => { spies.paletteOps = ops; },
}));
vi.mock('@/modules/task-master', () => ({
  TaskMasterPanel: () => null,
  useTaskMasterProjectSync: (project: unknown) => { spies.taskMasterProject = project; },
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/code-editor', () => ({
  EditorSidebar: () => null,
  useEditorSidebar: ({ selectedProject }: PanelProps) => {
    spies.editorProject = selectedProject;
    return { editorExpanded: false, handleFileOpen: spies.open, closeUnlessUnsaved: spies.closeUnlessUnsaved };
  },
}));
vi.mock('@/shared/context/UiPreferencesContext', () => ({ useUiPreferences: () => ({}) }));
vi.mock('@/modules/project-workspace/WorkspaceHeader', () => ({ default: () => null }));

const { default: WorkspaceMain } = await import('@/modules/project-workspace/WorkspaceMain');

const PROJECT: Project = { projectId: 'p1', path: '/repo', fullPath: '/repo', displayName: 'repo' };
const reload = vi.fn();
const inWorktree = (id: string): SessionWorkspace => ({
  status: 'ready',
  project: { ...PROJECT, projectId: `session:${id}`, path: `/worktrees/${id}`, fullPath: `/worktrees/${id}` },
  worktree: { workspaceId: `session:${id}`, path: `/worktrees/${id}`, branch: id, baseBranch: 'main', isSettingUp: false },
  reload,
});
const IN_PROJECT: SessionWorkspace = { status: 'ready', project: PROJECT, worktree: null, reload };
const LOADING: SessionWorkspace = { status: 'loading', project: null, worktree: null, reload };
const FAILED: SessionWorkspace = { ...LOADING, status: 'error' };
const noop = () => undefined;
const onProjectsRefresh = vi.fn();
const onProjectSelect = vi.fn();

function Harness({ tab, workspace, sessionId = 's1' }: { tab: AppTab; workspace: SessionWorkspace; sessionId?: string }) {
  const [activeTab, setActiveTab] = useState<AppTab>(tab);
  return (
    <>
      <output>{activeTab}</output>
      <WorkspaceMain
        selectedProject={PROJECT}
        selectedSession={{ id: sessionId }}
        workspace={workspace}
        attentionSessionIds={new Set()}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        ws={null}
        sendMessage={noop}
        isMobile={false}
        onMenuClick={noop}
        isLoading={false}
        onNavigateToSession={noop}
        onNewSession={noop}
        onSessionEstablished={noop}
        onShowSettings={noop}
        externalMessageUpdate={0}
        newSessionTrigger={0}
        onProjectSelect={onProjectSelect}
        onProjectsRefresh={onProjectsRefresh}
        onRenameSession={async () => true}
      />
    </>
  );
}

const openFromChat = (path: string) => act(() => { (spies.chatProps.onFileOpen as (path: string) => void)(path); });

beforeEach(() => { vi.clearAllMocks(); });

test('files, git, shell and the editor use the worktree; chat, tasks and plugins keep the project', () => {
  const { unmount } = render(<Harness tab="files" workspace={inWorktree('s1')} />);
  expect(screen.getByText('files of /worktrees/s1')).toBeTruthy();
  expect((spies.editorProject as Project).projectId).toBe('session:s1');
  expect(spies.chatProps.selectedProject).toBe(PROJECT);
  expect(spies.taskMasterProject).toBe(PROJECT);
  unmount();

  const shell = render(<Harness tab="shell" workspace={inWorktree('s1')} />);
  expect(screen.getByText('shell in /worktrees/s1')).toBeTruthy();
  shell.unmount();

  const plugin = render(<Harness tab="plugin:x" workspace={inWorktree('s1')} />);
  expect(screen.getByText('plugin on p1')).toBeTruthy();
  plugin.unmount();

  render(<Harness tab="git" workspace={inWorktree('s1')} />);
  expect(screen.getByText('git of session:s1')).toBeTruthy();
  // Opening another worktree still selects that project in the app.
  expect(spies.gitProps.onProjectSelect).toBe(onProjectSelect);
  // A merge or removal there can change this session's own worktree.
  act(() => (spies.gitProps.onProjectsRefresh as () => void)());
  expect(onProjectsRefresh).toHaveBeenCalledOnce();
  expect(reload).toHaveBeenCalledOnce();
});

test.each(['files', 'git', 'shell'] as const)('the %s tab never falls back to the project', (tab) => {
  const { rerender } = render(<Harness tab={tab} workspace={LOADING} />);
  expect(screen.getByText('Finding the session\'s folder…')).toBeTruthy();
  expect(screen.queryByText(/\/repo|git of p1/)).toBeNull();

  rerender(<Harness tab={tab} workspace={FAILED} />);
  expect(screen.queryByText(/\/repo|git of p1/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(reload).toHaveBeenCalledOnce();
});

test('while the next folder is looked up the previous one is hidden, and the shell is gone', () => {
  const files = render(<Harness tab="files" workspace={IN_PROJECT} />);
  files.rerender(<Harness tab="files" workspace={LOADING} sessionId="s2" />);
  expect(screen.getByText('files of /repo').closest('.hidden')).not.toBeNull();
  files.rerender(<Harness tab="files" workspace={inWorktree('s2')} sessionId="s2" />);
  expect(screen.getByText('files of /worktrees/s2').closest('.hidden')).toBeNull();
  files.unmount();

  const shell = render(<Harness tab="shell" workspace={IN_PROJECT} />);
  shell.rerender(<Harness tab="shell" workspace={LOADING} sessionId="s2" />);
  expect(screen.queryByText(/shell in/)).toBeNull();
});

test('the open file is left behind when a worktree is entered or left, and only then', () => {
  const { rerender } = render(<Harness tab="chat" workspace={IN_PROJECT} />);
  rerender(<Harness tab="chat" workspace={LOADING} sessionId="s2" />);
  rerender(<Harness tab="chat" workspace={IN_PROJECT} sessionId="s2" />);
  expect(spies.closeUnlessUnsaved).not.toHaveBeenCalled();

  rerender(<Harness tab="chat" workspace={inWorktree('s3')} sessionId="s3" />);
  expect(spies.closeUnlessUnsaved).toHaveBeenCalledTimes(1);
  rerender(<Harness tab="chat" workspace={inWorktree('s4')} sessionId="s4" />);
  expect(spies.closeUnlessUnsaved).toHaveBeenCalledTimes(2);
  rerender(<Harness tab="chat" workspace={IN_PROJECT} sessionId="s2" />);
  expect(spies.closeUnlessUnsaved).toHaveBeenCalledTimes(3);
});

test('a file asked for during the lookup opens once the folder is known', () => {
  const { rerender } = render(<Harness tab="chat" workspace={LOADING} />);
  openFromChat('/worktrees/s1/a.ts');
  expect(spies.open).not.toHaveBeenCalled();
  rerender(<Harness tab="chat" workspace={inWorktree('s1')} />);
  expect(spies.open).toHaveBeenCalledExactlyOnceWith('/worktrees/s1/a.ts', null, null);
});

test('a link clicked during the lookup is dropped when another session is opened', () => {
  const { rerender } = render(<Harness tab="chat" workspace={LOADING} />);
  act(() => spies.paletteOps.openFileInEditor('/worktrees/s1/a.ts', 3));
  rerender(<Harness tab="chat" workspace={inWorktree('s2')} sessionId="s2" />);
  expect(spies.open).not.toHaveBeenCalled();
});

test('after a failed lookup a file link leads to the error, and opens after a retry', () => {
  const { rerender } = render(<Harness tab="chat" workspace={FAILED} />);
  openFromChat('/worktrees/s1/a.ts');
  expect(screen.getByText('files').tagName).toBe('OUTPUT');
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  rerender(<Harness tab="chat" workspace={inWorktree('s1')} />);
  expect(spies.open).toHaveBeenCalledOnce();
});
