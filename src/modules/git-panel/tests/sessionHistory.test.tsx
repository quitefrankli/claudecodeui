import assert from 'node:assert/strict';

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { GitCommitSummary, SessionBranch } from '@/shared/types';
import enGit from '@/modules/i18n/locales/en/git.json';

/** Sessions on the commit graph. */

let busySessionIds: ReadonlySet<string> = new Set();
vi.mock('@/shared/context/SessionProtectionContext', () => ({ useBusySessionIdSet: () => busySessionIds }));

const { default: HistoryView } = await import('@/modules/git-panel/history/HistoryView');
const { useSessionBranches } = await import('@/modules/git-panel/hooks/useSessionBranches');
const { buildHistoryRows } = await import('@/modules/git-panel/utils/historyRows');
const { computeCommitGraph } = await import('@/modules/git-panel/utils/commitGraph');

const i18n = createInstance();
await i18n.use(initReactI18next).init({ lng: 'en', defaultNS: 'git', resources: { en: { git: enGit } } });

const commit = (hash: string, parents: string[]): GitCommitSummary =>
  ({ hash, parents, author: 'a', date: '2026-12-24T10:00:00Z', message: `message ${hash}` });
const session = (sessionId: string, head: string, extra: Partial<SessionBranch> = {}): SessionBranch => ({
  sessionId, title: `Title ${sessionId}`, provider: 'claude', head,
  commits: [], unmergedCommitCount: 0, uncommittedFileCount: 0, ...extra,
});

// main: m2 - base; the session's branch: s1 - base
const COMMITS = [commit('m2', ['base']), commit('s1', ['base']), commit('base', [])];
const NO_IDS = new Set<string>();

beforeEach(() => { busySessionIds = new Set(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

test('a session sits on the commit its worktree is on, at the end of its branch', () => {
  const rows = buildHistoryRows(COMMITS, [
    session('work', 's1', { commits: ['s1'] }), session('fresh', 'base'), session('old', 'not-listed'),
  ]);
  assert.deepEqual(rows.map(({ hash }) => hash), ['m2', 'session:work', 's1', 'session:fresh', 'base', 'session:old']);
  assert.deepEqual(rows.flatMap((row) => (row.kind === 'commit' ? [row.session?.sessionId ?? null] : [])), [null, 'work', null]);

  const [, work, commitRow, fresh, base] = computeCommitGraph(rows);
  assert.equal(work.nodeLane, commitRow.nodeLane, 'one line through the session and its commits');
  assert.equal(commitRow.hasTopContinuation, true);
  assert.ok(base.inbound.includes(fresh.nodeLane), 'a session without commits branches off its base');
});

const renderHistory = (sessions: SessionBranch[], props: Partial<Parameters<typeof HistoryView>[0]> = {}) => render(
  <I18nextProvider i18n={i18n}>
    <HistoryView
      isMobile={false} isLoading={false} recentCommits={COMMITS} sessionBranches={sessions}
      selectedSessionId={null} attentionSessionIds={NO_IDS} onOpenSession={() => {}}
      commitDiffs={{}} wrapText onFetchCommitDiff={async () => {}} {...props}
    />
  </I18nextProvider>,
);

test('sessions show their state, name their commits and open on click', () => {
  busySessionIds = new Set(['work']);
  const onOpenSession = vi.fn();
  renderHistory([
    session('work', 's1', { commits: ['s1'], unmergedCommitCount: 1, uncommittedFileCount: 2 }),
    session('done', 'base', { commits: ['x'] }),
    session('fresh', 'base'),
  ], { onOpenSession, selectedSessionId: 'work', attentionSessionIds: new Set(['work', 'done']) });

  const row = (name: RegExp) => screen.getByRole('button', { name });
  const work = row(/Title work \d/);
  assert.match(work.textContent ?? '', /1 commit to merge • 2 uncommitted files.*Running/);
  assert.equal(work.getAttribute('aria-current'), 'true');
  assert.match(row(/Title done/).textContent ?? '', /Merged.*Unseen/);
  assert.match(row(/Title fresh/).textContent ?? '', /Nothing to merge yet$/);
  assert.match(row(/message s1/).textContent ?? '', /Title work/);
  assert.doesNotMatch(row(/message m2/).textContent ?? '', /Title/);

  fireEvent.click(work);
  assert.deepEqual(onOpenSession.mock.calls, [['work']]);
});

test('the graph is read again when a session on it stops, and regularly while it works', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const fetchMock = vi.fn(async (_url: string) =>
    new Response(JSON.stringify({ success: true, data: { sessions: [session('work', 's1')] } })));
  vi.stubGlobal('fetch', fetchMock);
  const refreshCommits = vi.fn(async () => {});
  const { result, rerender } = renderHook((props: { isActive: boolean }) =>
    useSessionBranches({ projectId: 'p1', refreshCommits, ...props }), { initialProps: { isActive: false } });
  assert.equal(fetchMock.mock.calls.length, 0, 'nothing is read while another view is open');

  rerender({ isActive: true });
  await waitFor(() => assert.equal(result.current.sessionBranches.length, 1));
  assert.equal(fetchMock.mock.calls[0][0], '/api/worktrees/sessions?project=p1');
  await act(() => vi.advanceTimersByTimeAsync(40_000));
  assert.equal(refreshCommits.mock.calls.length, 1, 'no polling while nothing works');

  busySessionIds = new Set(['work', 'elsewhere']);
  rerender({ isActive: true });
  await act(() => vi.advanceTimersByTimeAsync(31_000));
  assert.equal(refreshCommits.mock.calls.length, 4, 'once at the start and twice since');

  busySessionIds = new Set(['elsewhere']);
  rerender({ isActive: true });
  await act(() => vi.advanceTimersByTimeAsync(40_000));
  assert.equal(refreshCommits.mock.calls.length, 5, 'once more when it is done');
});
