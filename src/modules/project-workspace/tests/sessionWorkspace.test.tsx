import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { useSessionWorkspace } from '@/modules/project-workspace/hooks/useSessionWorkspace';
import type { Project, SessionWorktree } from '@/shared/types';

const PROJECT: Project = { projectId: 'p1', displayName: 'repo', path: '/repo', fullPath: '/repo' };
const worktreeOf = (sessionId: string, isSettingUp = false): SessionWorktree => ({
  workspaceId: `session:${sessionId}`,
  path: `/worktrees/${sessionId}`,
  branch: `session/${sessionId}`,
  baseBranch: 'main',
  isSettingUp,
});
const answer = (worktree: SessionWorktree | null) =>
  new Response(JSON.stringify({ success: true, data: { worktree } }));

const fetchMock = vi.fn<(url: string) => Promise<Response>>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Props = { sessionId: string | null; routeId?: string | null };
const renderWorkspace = (initialProps: Props) => renderHook(
  ({ sessionId, routeId = sessionId }: Props) => useSessionWorkspace(PROJECT, sessionId, routeId),
  { initialProps },
);

describe('useSessionWorkspace', () => {
  test('a chat without a session works in the project, without asking', () => {
    const { result } = renderWorkspace({ sessionId: null });
    expect(result.current).toMatchObject({ status: 'ready', worktree: null });
    expect(result.current.project).toBe(PROJECT);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a session with a worktree gets the project pointed at it, and none until that is known', async () => {
    fetchMock.mockImplementation(async () => answer(worktreeOf('s1')));
    const { result, rerender } = renderWorkspace({ sessionId: 's1' });
    expect(result.current).toMatchObject({ status: 'loading', project: null });

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/worktrees/sessions/s1');
    expect(result.current.project).toEqual({
      projectId: 'session:s1', displayName: 'repo', path: '/worktrees/s1', fullPath: '/worktrees/s1',
    });

    const { project } = result.current;
    rerender({ sessionId: 's1' });
    expect(result.current.project).toBe(project);
  });

  test('a session without a worktree uses the project itself', async () => {
    fetchMock.mockImplementation(async () => answer(null));
    const { result } = renderWorkspace({ sessionId: 's1' });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.project).toBe(PROJECT);
  });

  test('switching sessions never shows the previous folder, nor a late answer for it', async () => {
    let answerFirst: (response: Response) => void = () => undefined;
    fetchMock.mockImplementation((url) => (url.endsWith('/s1')
      ? new Promise((resolve) => { answerFirst = resolve; })
      : Promise.resolve(answer(worktreeOf('s2')))));
    const { result, rerender } = renderWorkspace({ sessionId: 's1' });

    rerender({ sessionId: 's2' });
    expect(result.current).toMatchObject({ status: 'loading', project: null });
    await waitFor(() => expect(result.current.project?.projectId).toBe('session:s2'));
    await act(async () => answerFirst(answer(worktreeOf('s1'))));
    expect(result.current.project?.projectId).toBe('session:s2');

    // The route already names another session that is not selected yet.
    rerender({ sessionId: 's2', routeId: 's3' });
    expect(result.current).toMatchObject({ status: 'loading', project: null });
  });

  test('a failed lookup is an error without a folder, and can be tried again', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('{"success":false}', { status: 500 }));
    const { result } = renderWorkspace({ sessionId: 's1' });
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.project).toBeNull();

    fetchMock.mockImplementation(async () => answer(null));
    act(() => result.current.reload());
    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current.status).toBe('ready'));

    // Asking again about a known folder shows nothing, even if that fails.
    fetchMock.mockImplementation(async () => new Response('{"success":false}', { status: 500 }));
    await act(async () => result.current.reload());
    expect(result.current.status).toBe('ready');
  });

  test('polls only while the worktree is being set up, keeping the same project', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => answer(worktreeOf('s1', true)));
    const { result } = renderWorkspace({ sessionId: 's1' });
    await act(() => vi.advanceTimersByTimeAsync(0));
    const { project, worktree } = result.current;
    expect(worktree?.isSettingUp).toBe(true);

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.worktree).toBe(worktree);

    fetchMock.mockImplementation(async () => answer(worktreeOf('s1')));
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(result.current.worktree?.isSettingUp).toBe(false);
    expect(result.current.project).toBe(project);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test('polling ends with the session and with the component', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async (url) => answer(worktreeOf(url.endsWith('/s1') ? 's1' : 's2', true)));
    const { rerender, unmount } = renderWorkspace({ sessionId: 's1' });
    await act(() => vi.advanceTimersByTimeAsync(0));
    rerender({ sessionId: 's2' });
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/s1'))).toHaveLength(1);

    unmount();
    const { length } = fetchMock.mock.calls;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(length);
  });
});
