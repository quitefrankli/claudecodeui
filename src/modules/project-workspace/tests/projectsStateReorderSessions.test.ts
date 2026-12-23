import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useProjectsState } from '@/modules/project-workspace/hooks/useProjectsState';

const mocks = vi.hoisted(() => ({ projects: vi.fn(), reorder: vi.fn(), reset: vi.fn() }));
vi.mock('@/shared/api', () => ({
  api: {
    projects: mocks.projects,
    reorderProjectSessions: mocks.reorder,
    resetProjectSessionOrder: mocks.reset,
    projectTaskmaster: () => Promise.resolve({ ok: false }),
  },
}));

const serverProject = () => ({
  projectId: 'p', path: '/p', fullPath: '/p', displayName: 'p', isStarred: false,
  sessions: ['a', 'b'].map((id) => ({ id, provider: 'claude', sortPosition: null })),
  sessionMeta: { hasMore: false, total: 2, isManualOrder: false },
});

const load = async () => {
  const { result } = renderHook(() => useProjectsState({
    sessionId: undefined, navigate: vi.fn(), subscribe: () => () => {}, isMobile: false, isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(result.current.projects.length, 1));
  const state = () => ({
    manual: result.current.projects[0].sessionMeta?.isManualOrder,
    positions: result.current.projects[0].sessions?.map((session) => session.sortPosition),
  });
  return { reorder: result.current.sidebarSharedProps.onReorderSessions, state };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.projects.mockImplementation(async () => ({ ok: true, json: async () => [serverProject()] }));
});

test('a drag shows at once and then takes the server positions', async () => {
  let respond = (_response: unknown) => {};
  mocks.reorder.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
  const { reorder, state } = await load();
  let saved: Promise<void> = Promise.resolve();
  act(() => { saved = reorder('p', ['b', 'a']); });
  assert.deepEqual(state(), { manual: true, positions: [1, 0] });
  await act(async () => {
    respond({ ok: true, json: async () => ({ data: { positions: { b: 3, a: 7, off: 5 } } }) });
    await saved;
  });
  assert.deepEqual(state(), { manual: true, positions: [7, 3] });
});

test('a refused save returns to the server order', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.reorder.mockResolvedValue({ ok: false, status: 500 });
  const { reorder, state } = await load();
  await act(async () => { await reorder('p', ['b', 'a']); });
  assert.deepEqual(state(), { manual: false, positions: [null, null] });
});

test('sorting by recent clears the order', async () => {
  mocks.reorder.mockResolvedValue({ ok: true, json: async () => ({ data: { positions: { b: 0, a: 1 } } }) });
  mocks.reset.mockResolvedValue({ ok: true });
  const { reorder, state } = await load();
  await act(async () => { await reorder('p', ['b', 'a']); });
  await act(async () => { await reorder('p', null); });
  assert.deepEqual(state(), { manual: false, positions: [null, null] });
  assert.deepEqual(mocks.reset.mock.calls, [['p']]);
});
