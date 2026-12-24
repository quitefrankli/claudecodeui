import path from 'node:path';

import type { GitCommandRunner, SessionBranch } from '@/shared/types.js';
import { mapWithConcurrency } from '@/shared/utils.js';
import { countChangedFiles, listWorktreePorcelainEntries } from '@/modules/worktrees/services/worktree-git.service.js';

type SessionBranchListDependencies = {
  runGit: GitCommandRunner;
  /** Every session that has a worktree and is not archived, latest activity first. */
  listSessions(): {
    session_id: string;
    custom_name: string | null;
    provider: string;
    worktree_path: string;
    project_path: string;
    base_commit: string;
  }[];
};

/** Each worktree takes a handful of git processes. */
const WORKTREE_CONCURRENCY = 4;

/**
 * Finds where the sessions of a repository stand in its commit graph.
 *
 * Used by the worktrees module for the Git panel's commit graph, and by its tests.
 */
export function createSessionBranchListService({ listSessions, runGit }: SessionBranchListDependencies) {
  const readLines = async (args: string[], cwd: string) =>
    (await runGit(args, cwd)).stdout.split('\n').filter(Boolean);

  async function readWorktree(worktree: { worktree_path: string; project_path: string; base_commit: string }, head: string) {
    const cwd = worktree.worktree_path;
    const [projectHead] = await readLines(['rev-parse', '--verify', 'HEAD^{commit}'], worktree.project_path);
    // Following first parents leaves out what was merged into either side. What
    // the project's own line has as well is not the session's: a rebase puts
    // the session on top of it.
    const readLine = (tip: string) =>
      readLines(['rev-list', '--first-parent', tip, `^${worktree.base_commit}`], cwd).catch(() => []);
    const [uncommittedFileCount, line, projectLine, [unmergedCount]] = await Promise.all([
      countChangedFiles(cwd, runGit),
      readLine(head),
      readLine(projectHead),
      readLines(['rev-list', '--count', `${projectHead}..${head}`], cwd),
    ]);
    const projectCommits = new Set(projectLine);
    return {
      head,
      commits: line.filter((commit) => !projectCommits.has(commit)),
      unmergedCommitCount: Number(unmergedCount),
      uncommittedFileCount,
    };
  }

  return {
    /** Covers the whole repository of `projectPath`, whichever project or worktree of it that is. */
    async listSessionBranches(projectPath: string): Promise<SessionBranch[]> {
      const entries = await listWorktreePorcelainEntries(projectPath, runGit);
      // A project in a subfolder has its sessions in that subfolder of a worktree.
      const located = listSessions().flatMap((session) => {
        const entry = entries.find(({ path: root }) =>
          session.worktree_path === root || session.worktree_path.startsWith(root + path.sep));
        return entry?.headSha ? [{ session, head: entry.headSha }] : [];
      });

      // A forked session shares the worktree of the one it came from.
      const worktrees = [...new Map(located.map((item) => [item.session.worktree_path, item])).values()];
      const states = new Map(await mapWithConcurrency(worktrees, WORKTREE_CONCURRENCY, async ({ head, session }) =>
        // Null for a worktree whose folder is gone or unreadable: the others still show.
        [session.worktree_path, await readWorktree(session, head).catch(() => null)] as const));

      return located.flatMap(({ session }) => {
        const state = states.get(session.worktree_path);
        return state ? [{
          sessionId: session.session_id,
          title: session.custom_name?.trim() || session.session_id,
          provider: session.provider,
          ...state,
        }] : [];
      });
    },
  };
}
