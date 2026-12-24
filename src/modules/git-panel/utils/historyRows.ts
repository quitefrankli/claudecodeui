import type { GitCommitSummary, SessionBranch } from '@/shared/types';

/** One row of the commit graph: a commit, with the session that made it, or a session. */
type HistoryRow = { hash: string; parents?: string[] } & (
  | { kind: 'commit'; commit: GitCommitSummary; session: SessionBranch | null }
  | { kind: 'session'; session: SessionBranch }
);

/**
 * Used by HistoryView to put the sessions into the list of commits. A session
 * is drawn like a child of the commit its worktree is on, so it comes right
 * before that commit; the graph needs children before their parents.
 */
export function buildHistoryRows(commits: GitCommitSummary[], sessions: SessionBranch[]): HistoryRow[] {
  const sessionsByHead = new Map<string, SessionBranch[]>();
  const sessionByCommit = new Map<string, SessionBranch>();
  for (const session of sessions) {
    sessionsByHead.set(session.head, [...(sessionsByHead.get(session.head) ?? []), session]);
    for (const hash of session.commits) {
      // Forks share a branch; the one used last comes first and gets the name.
      if (!sessionByCommit.has(hash)) {
        sessionByCommit.set(hash, session);
      }
    }
  }
  const toRow = (session: SessionBranch): HistoryRow =>
    ({ kind: 'session', hash: `session:${session.sessionId}`, parents: [session.head], session });

  const rows = commits.flatMap((commit): HistoryRow[] => [
    ...(sessionsByHead.get(commit.hash) ?? []).map(toRow),
    { kind: 'commit', hash: commit.hash, parents: commit.parents, commit, session: sessionByCommit.get(commit.hash) ?? null },
  ]);
  // On commits older than the list goes back: their lines run off the bottom.
  const listed = new Set(commits.map(({ hash }) => hash));
  return [...rows, ...sessions.filter(({ head }) => !listed.has(head)).map(toRow)];
}
