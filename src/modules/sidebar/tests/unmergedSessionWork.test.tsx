import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project } from '@/shared/types';
import enSidebar from '@/modules/i18n/locales/en/sidebar.json';

/** Archiving or deleting a session whose worktree holds work that is nowhere else. */

const fetchMock = vi.fn();
const alertMock = vi.fn();

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');
const { default: UnmergedSessionWorkDialog } = await import('@/modules/sidebar/UnmergedSessionWorkDialog');

const i18n = createInstance();
await i18n.init({ lng: 'en', defaultNS: 'sidebar', resources: { en: { sidebar: enSidebar } } });
const t = i18n.t as TFunction;

const PROJECTS: Project[] = [];
const NO_ACTIVITY = new Map();
const NO_IDS = new Set<string>();
const onSessionDelete = vi.fn();
const noop = () => {};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const refusal = (code: string, details?: unknown) => json({ success: false, error: { code, message: code, details } }, 409);
const WORK = { branch: 'session/fix-a1b2', commitCount: 2, uncommittedFileCount: 1 };

/** The DELETE requests sent so far. */
const deletions = () => fetchMock.mock.calls
  .filter(([, options]) => options?.method === 'DELETE')
  .map(([url]) => String(url));

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('alert', alertMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
  alertMock.mockReset();
  onSessionDelete.mockReset();
});

/** The sidebar's controller, with a server that answers a DELETE with `answer`. */
function renderController(answer: (url: string) => Response) {
  fetchMock.mockImplementation(async (url: string, options?: RequestInit) =>
    (options?.method === 'DELETE' ? answer(String(url)) : json({ data: {} })));
  return renderHook(() => useSidebarController({
    projects: PROJECTS, selectedProject: null, selectedSession: null,
    activeSessions: NO_ACTIVITY, backgroundSessionIds: NO_IDS, isLoading: false, isMobile: false, t,
    onRefresh: noop, onProjectSelect: noop, onSessionSelect: noop, onSessionDelete,
    onLoadMoreSessions: noop, onProjectDelete: noop,
    setSidebarVisible: noop, sidebarVisible: true,
  } as unknown as Parameters<typeof useSidebarController>[0]));
}

test('archiving a session with unmerged work asks, then does what was chosen', async () => {
  const { result } = renderController((url) =>
    (url.includes('unmergedWork=ask') ? refusal('SESSION_WORK_UNMERGED', WORK) : json({ success: true })));

  act(() => result.current.archiveSession('s1'));
  await waitFor(() => assert.deepEqual(result.current.pendingDeletion, {
    kind: 'unmergedWork', sessionId: 's1', hardDelete: false, ...WORK,
  }));
  assert.equal(onSessionDelete.mock.calls.length, 0, 'the session is still there');
  assert.equal(alertMock.mock.calls.length, 0);

  await act(() => result.current.confirmUnmergedWork('keep'));
  assert.deepEqual(deletions(), [
    '/api/providers/sessions/s1?unmergedWork=ask',
    '/api/providers/sessions/s1?unmergedWork=keep',
  ]);
  assert.equal(result.current.pendingDeletion, null);
  assert.deepEqual(onSessionDelete.mock.calls, [['s1']]);
});

test('a permanent delete asks the same, and stays a permanent delete', async () => {
  const { result } = renderController((url) =>
    (url.includes('unmergedWork=ask') ? refusal('SESSION_WORK_UNMERGED', WORK) : json({ success: true })));

  act(() => result.current.showDeleteSessionConfirmation('s1', 'Fix'));
  await act(() => result.current.confirmDeleteSession());
  await act(() => result.current.confirmUnmergedWork('delete'));

  assert.deepEqual(deletions(), [
    '/api/providers/sessions/s1?force=true&unmergedWork=ask',
    '/api/providers/sessions/s1?force=true&unmergedWork=delete',
  ]);
});

test('a session that is still working says so', async () => {
  const { result } = renderController(() => refusal('SESSION_BUSY'));
  act(() => result.current.archiveSession('s1'));
  await waitFor(() => assert.match(String(alertMock.mock.calls[0]?.[0]), /still working/));
  assert.equal(result.current.pendingDeletion, null);
});

test('the dialog says what would be lost and offers to keep it', () => {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const pending = { kind: 'unmergedWork' as const, sessionId: 's1', hardDelete: false, ...WORK };
  const { rerender } = render(<UnmergedSessionWorkDialog pending={pending} onCancel={onCancel} onConfirm={onConfirm} t={t} />);

  screen.getByText('2 commits');
  screen.getByText('1 file with uncommitted changes');
  screen.getByText('session/fix-a1b2');
  fireEvent.click(screen.getByRole('button', { name: 'Archive and keep the worktree' }));
  fireEvent.click(screen.getByRole('button', { name: 'Archive and delete this work' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  assert.deepEqual(onConfirm.mock.calls, [['keep'], ['delete']]);
  assert.equal(onCancel.mock.calls.length, 1);

  rerender(<UnmergedSessionWorkDialog pending={{ ...pending, hardDelete: true, commitCount: 0 }} onCancel={onCancel} onConfirm={onConfirm} t={t} />);
  assert.equal(screen.queryByText(/commits?$/), null);
  screen.getByRole('button', { name: 'Delete session, keep the worktree' });
});
