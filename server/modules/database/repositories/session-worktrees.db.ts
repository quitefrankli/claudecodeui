import { getConnection } from '@/modules/database/connection.js';
import { normalizeProjectPath } from '@/shared/index.js';

type SessionWorktreeRow = {
  worktree_path: string;
  /** The project whose sessions run in this worktree. */
  project_path: string;
  branch: string;
  /** Branch and commit the worktree's own branch started from. */
  base_branch: string;
  base_commit: string;
  created_at: string;
};

/**
 * Worktrees made for sessions, and the project each belongs to.
 *
 * Kept apart from the session rows, and after the worktree itself is gone:
 * transcripts stay on disk, and indexing one again must still find its project.
 *
 * Used by the sessions repository when it files a transcript under a project.
 */
export const sessionWorktreesDb = {
  /** Records a worktree. Its project must already be registered. */
  register(worktree: Omit<SessionWorktreeRow, 'created_at'>): void {
    getConnection().prepare(
      `INSERT INTO session_worktrees (worktree_path, project_path, branch, base_branch, base_commit)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(worktree_path) DO UPDATE SET
         project_path = excluded.project_path,
         branch = excluded.branch,
         base_branch = excluded.base_branch,
         base_commit = excluded.base_commit,
         created_at = CURRENT_TIMESTAMP`
    ).run(
      normalizeProjectPath(worktree.worktree_path),
      normalizeProjectPath(worktree.project_path),
      worktree.branch,
      worktree.base_branch,
      worktree.base_commit,
    );
  },

  getByPath(worktreePath: string): SessionWorktreeRow | null {
    const row = getConnection()
      .prepare('SELECT * FROM session_worktrees WHERE worktree_path = ?')
      .get(normalizeProjectPath(worktreePath)) as SessionWorktreeRow | undefined;
    return row ?? null;
  },
};
