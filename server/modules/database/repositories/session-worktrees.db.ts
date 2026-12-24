import { getConnection } from '@/modules/database/connection.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { normalizeProjectPath } from '@/shared/index.js';
import type { ProjectIsolationSettings } from '@/shared/types.js';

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

/** Starts the id that stands for a session's worktree where a project id is expected. */
const SESSION_WORKSPACE_PREFIX = 'session:';

const DEFAULT_ISOLATION_SETTINGS: ProjectIsolationSettings = {
  enabled: true,
  copyFiles: ['.env', '.env.local'],
  setupCommand: '',
};

/**
 * Worktrees made for sessions, and the project each belongs to.
 *
 * Kept apart from the session rows, and after the worktree itself is gone:
 * transcripts stay on disk, and indexing one again must still find its project.
 *
 * Used by the sessions repository when it files a transcript under a project,
 * by the Worktrees module to isolate new sessions, and by the Git and File Tree
 * modules to find the folder a panel shows.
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

  getBySessionId(sessionId: string): SessionWorktreeRow | null {
    const row = getConnection().prepare(
      `SELECT session_worktrees.* FROM session_worktrees
       JOIN sessions ON sessions.worktree_path = session_worktrees.worktree_path
       WHERE sessions.session_id = ?`
    ).get(sessionId) as SessionWorktreeRow | undefined;
    return row ?? null;
  },

  /** Every session that has a worktree and is not archived, latest activity first. */
  listSessions() {
    return getConnection().prepare(
      `SELECT sessions.session_id, sessions.custom_name, sessions.provider,
              session_worktrees.worktree_path, session_worktrees.project_path, session_worktrees.base_commit
       FROM sessions JOIN session_worktrees ON sessions.worktree_path = session_worktrees.worktree_path
       WHERE sessions.isArchived = 0
       ORDER BY sessions.updated_at DESC, sessions.session_id`
    ).all() as (Pick<SessionWorktreeRow, 'worktree_path' | 'project_path' | 'base_commit'> & {
      session_id: string;
      custom_name: string | null;
      provider: string;
    })[];
  },

  /** Whether another session that is not archived, such as a fork, runs in this worktree. */
  isUsedByOtherSession(worktreePath: string, sessionId: string): boolean {
    return getConnection()
      .prepare('SELECT 1 FROM sessions WHERE worktree_path = ? AND session_id <> ? AND isArchived = 0 LIMIT 1')
      .get(normalizeProjectPath(worktreePath), sessionId) !== undefined;
  },

  /**
   * The folder behind a project id or, for `session:<session id>`, the worktree
   * that session runs in. Null when there is none; it never falls back to the
   * project, whose files are not the ones the caller asked for.
   */
  resolveWorkspacePath(workspaceId: string): string | null {
    if (!workspaceId.startsWith(SESSION_WORKSPACE_PREFIX)) {
      return projectsDb.getProjectPathById(workspaceId);
    }
    const row = getConnection()
      .prepare('SELECT worktree_path FROM sessions WHERE session_id = ?')
      .get(workspaceId.slice(SESSION_WORKSPACE_PREFIX.length)) as { worktree_path: string | null } | undefined;
    return row?.worktree_path ?? null;
  },

  getSettings(projectPath: string): ProjectIsolationSettings {
    const row = getConnection()
      .prepare('SELECT enabled, copy_files, setup_command FROM project_isolation_settings WHERE project_path = ?')
      .get(normalizeProjectPath(projectPath)) as
        { enabled: number; copy_files: string; setup_command: string } | undefined;
    return row
      ? {
          enabled: Boolean(row.enabled),
          copyFiles: JSON.parse(row.copy_files) as string[],
          setupCommand: row.setup_command,
        }
      : DEFAULT_ISOLATION_SETTINGS;
  },

  /** Saves the settings of a registered project. */
  saveSettings(projectPath: string, settings: ProjectIsolationSettings): void {
    getConnection().prepare(
      `INSERT INTO project_isolation_settings (project_path, enabled, copy_files, setup_command)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_path) DO UPDATE SET
         enabled = excluded.enabled,
         copy_files = excluded.copy_files,
         setup_command = excluded.setup_command`
    ).run(
      normalizeProjectPath(projectPath),
      settings.enabled ? 1 : 0,
      JSON.stringify(settings.copyFiles),
      settings.setupCommand,
    );
  },
};
