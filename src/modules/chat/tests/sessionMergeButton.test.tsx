import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import SessionMergeButton from '@/modules/chat/composer/SessionMergeButton';

const STATE = {
  targetBranch: 'main' as string | null,
  baseBranch: 'main' as string | null,
  commitCount: 3,
  uncommittedFileCount: 0,
  projectUncommittedFileCount: 0,
};

let state = STATE;
/** When set, the next merge is refused with this error. */
let refusal: { code: string; message: string; details?: unknown } | null = null;
let merges: unknown[] = [];
const onAskAgent = vi.fn();

beforeEach(() => {
  state = STATE;
  refusal = null;
  merges = [];
  onAskAgent.mockReset();
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      merges.push(JSON.parse(String(init.body)));
      if (refusal) return new Response(JSON.stringify({ success: false, error: refusal }), { status: 409 });
      const { commitCount, targetBranch } = state;
      state = { ...state, commitCount: 0 };
      return new Response(JSON.stringify({ success: true, data: { commitCount, targetBranch } }));
    }
    return new Response(JSON.stringify({ success: true, data: state }));
  }));
});
afterEach(() => vi.unstubAllGlobals());

const element = (isBusy = false) => <SessionMergeButton sessionId="s1" isBusy={isBusy} onAskAgent={onAskAgent} />;
const chip = () => screen.findByRole('button', { name: "Merge this session's work into the project" });
const open = async (isBusy = false) => {
  const view = render(element(isBusy));
  fireEvent.click(await chip());
  await act(async () => undefined);
  return view;
};
const mergeButton = (name = 'Merge 3 commits into main') => screen.getByRole<HTMLButtonElement>('button', { name });

test('shows nothing until the session has work the project does not, and looks again after a turn', async () => {
  state = { ...STATE, commitCount: 0 };
  const { container, rerender } = render(element(true));
  await act(async () => undefined);
  expect(container.innerHTML).toBe('');

  state = { ...STATE, commitCount: 1 };
  rerender(element(false));
  expect((await chip()).textContent).toBe('Merge 1');
});

test('merges into the branch it names, and confirms it', async () => {
  await open();
  fireEvent.click(mergeButton());
  expect((await screen.findByRole('status')).textContent).toBe('Merged 3 commits into main.');
  expect(merges).toEqual([{ targetBranch: 'main' }]);
  // Nothing is left to merge, so it goes away with its popover.
  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
});

test('waits for the agent', async () => {
  await open(true);
  expect(mergeButton().disabled).toBe(true);
  expect(screen.getByText('The agent is still working. You can merge when it is done.')).toBeTruthy();
});

test('uncommitted work can be handed to the agent', async () => {
  state = { ...STATE, commitCount: 0, uncommittedFileCount: 2 };
  await open();
  expect(screen.getByText('This session has 2 files with uncommitted changes.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Ask the agent to commit' }));
  expect(onAskAgent).toHaveBeenCalledWith(expect.stringContaining('commit your uncommitted changes'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('changes in the project folder hold the merge back', async () => {
  state = { ...STATE, projectUncommittedFileCount: 1 };
  await open();
  expect(mergeButton().disabled).toBe(true);
  expect(screen.getByText(/The project folder has 1 file with uncommitted changes/)).toBeTruthy();
});

test('says when the project has moved to another branch, or to none', async () => {
  state = { ...STATE, targetBranch: 'feature/x' };
  const view = await open();
  expect(screen.getByText('This session started from main, but the project folder is now on feature/x.')).toBeTruthy();
  expect(mergeButton('Merge 3 commits into feature/x').disabled).toBe(false);
  view.unmount();

  state = { ...STATE, targetBranch: null };
  await open();
  expect(screen.getByText(/No branch is checked out/)).toBeTruthy();
});

test('a conflict names the files and can be handed to the agent', async () => {
  state = { ...STATE, targetBranch: 'feature/x', baseBranch: 'feature/x' };
  refusal = { code: 'SESSION_MERGE_CONFLICT', message: 'It conflicts', details: ['src/a.ts', 'b.ts'] };
  await open();
  fireEvent.click(mergeButton('Merge 3 commits into feature/x'));
  expect((await screen.findByRole('alert')).textContent).toContain('src/a.ts');
  fireEvent.click(screen.getByRole('button', { name: 'Ask the agent to resolve' }));
  const [prompt] = onAskAgent.mock.calls[0];
  expect(prompt).toContain('`feature/x`');
  expect(prompt).toContain('src/a.ts, b.ts');
});
