import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import type { Project } from '@/shared/types';

type Answer = (payload: unknown) => void;

/** Requests the test answers by hand, by `<endpoint> <project id>`. */
const pending = vi.hoisted(() => new Map<string, Answer>());

vi.mock('@/shared/api', () => {
  const held = (endpoint: string) => (projectId: string) => new Promise((resolve) => {
    pending.set(`${endpoint} ${projectId}`, (payload) => resolve({ json: async () => payload }));
  });
  return {
    api: {
      git: {
        status: held('status'),
        branches: held('branches'),
        remoteStatus: held('remote'),
        fileWithDiff: held('file'),
        fetch: held('fetch'),
      },
    },
  };
});
vi.mock('@/shared/hooks/useSelectedProvider', () => ({ useSelectedProvider: () => 'claude' }));

const { useGitPanelController } = await import('@/modules/git-panel/hooks/useGitPanelController');

const folder = (projectId: string): Project => ({ projectId, displayName: 'repo', fullPath: `/${projectId}` });
const FIRST = folder('session:s1');
const SECOND = folder('session:s2');
const answer = (request: string, payload: unknown) => act(async () => pending.get(request)?.(payload));

beforeEach(() => pending.clear());

test('answers for a session that was left do not reach the one on screen', async () => {
  const onFileOpen = vi.fn();
  const { result, rerender } = renderHook(
    ({ project }) => useGitPanelController({ selectedProject: project, activeView: 'changes', onFileOpen }),
    { initialProps: { project: FIRST } },
  );
  act(() => {
    void result.current.openFile('a.ts');
    void result.current.handleFetch();
  });

  rerender({ project: SECOND });
  await answer('status session:s2', { branch: 'two' });
  await answer('branches session:s2', { branches: ['two'] });
  await waitFor(() => expect(result.current.branches).toEqual(['two']));

  await answer('branches session:s1', { branches: ['one'] });
  await answer('remote session:s1', { hasRemote: true, ahead: 5 });
  await answer('file session:s1', { oldContent: '', currentContent: 'x' });
  await answer('fetch session:s1', { success: true });

  expect(result.current.branches).toEqual(['two']);
  expect(result.current.currentBranch).toBe('two');
  expect(result.current.remoteStatus).toBeNull();
  expect(result.current.isLoading).toBe(false);
  expect(onFileOpen).not.toHaveBeenCalled();
});
