import path from 'node:path';

import { countChangedFiles } from '@/modules/worktrees/services/worktree-git.service.js';
import type {
  CreateWorktreeInput,
  CreateWorktreeResult,
  GitCommandRunner,
  ProjectIsolationSettings,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type SessionWorktreeRecord = {
  worktree_path: string;
  project_path: string;
  branch: string;
  base_branch: string;
  base_commit: string;
};

type SessionWorktreeDependencies = {
  runGit: GitCommandRunner;
  createWorktree(input: CreateWorktreeInput): Promise<CreateWorktreeResult>;
  records: {
    register(record: SessionWorktreeRecord): void;
    getBySessionId(sessionId: string): SessionWorktreeRecord | null;
    getSettings(projectPath: string): ProjectIsolationSettings;
    saveSettings(projectPath: string, settings: ProjectIsolationSettings): void;
  };
  /** Registers the project, which a worktree record refers to. */
  registerProject(projectPath: string): void;
  pathExists(candidatePath: string): Promise<boolean>;
  /** Copies a file or folder, creating the folders above it. */
  copy(from: string, to: string): Promise<void>;
  /** Runs a shell command; rejects with the end of its output when it fails. */
  runSetupCommand(command: string, cwd: string): Promise<void>;
  logError(message: string, error: unknown): void;
};

type ProjectBase = {
  commit: string;
  /** Null when HEAD is detached. */
  branch: string | null;
  /** Where the project folder lies inside its repository; empty at the root. */
  prefix: string;
};

const MAX_COPY_FILES = 50;
const MAX_SETUP_COMMAND_LENGTH = 2_000;

/** The install command that goes with each lockfile, offered as a setup command. */
const SETUP_COMMANDS: Array<[lockfile: string, command: string]> = [
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'],
  ['yarn.lock', 'yarn install --frozen-lockfile'],
  ['bun.lock', 'bun install --frozen-lockfile'],
  ['package-lock.json', 'npm ci'],
  ['uv.lock', 'uv sync'],
];

/** `session/<title>-<id>`: readable, and unique through the id. */
function buildBranchName(sessionId: string, sessionName: string): string {
  const title = sessionName
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
  return `session/${title ? `${title}-` : ''}${sessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`;
}

/** Keeps every path inside the project: it is joined to two folders and copied between them. */
function parseCopyFiles(copyFiles: string[]): string[] {
  const parsed = new Set<string>();
  for (const entry of copyFiles) {
    const trimmed = entry.trim().replace(/\\/g, '/');
    if (!trimmed) {
      continue;
    }
    const normalized = path.posix.normalize(trimmed).replace(/\/+$/, '');
    const segments = normalized.split('/');
    if (path.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed) || normalized === '.'
      || segments[0] === '..' || segments.includes('.git')) {
      throw new AppError(`"${entry}" is not a path inside the project`, {
        code: 'INVALID_COPY_FILE',
        statusCode: 400,
      });
    }
    parsed.add(normalized);
  }
  if (parsed.size > MAX_COPY_FILES) {
    throw new AppError(`No more than ${MAX_COPY_FILES} files can be copied`, {
      code: 'TOO_MANY_COPY_FILES',
      statusCode: 400,
    });
  }
  return [...parsed];
}

/**
 * Gives new sessions a branch and worktree of their own, so that agents
 * working on one project do not change files under each other.
 *
 * Used by the worktrees module, and by its tests with a fake setup command.
 */
export function createSessionWorktreeService(dependencies: SessionWorktreeDependencies) {
  const { records, runGit } = dependencies;
  // Set up by a command that is still running, by session id. Lost with the
  // server, which ends the command as well; the session then simply starts.
  const pendingSetups = new Map<string, Promise<string | null>>();

  /**
   * What a worktree of this project would start from. Null when there is
   * nothing to start from: no repository, no commit yet, or a folder the
   * repository around it does not track, such as any project below a home
   * folder that is itself in git.
   */
  async function readProjectBase(projectPath: string): Promise<ProjectBase | null> {
    try {
      const { stdout } = await runGit(['rev-parse', '--is-inside-work-tree', '--show-prefix'], projectPath);
      const [isInside, prefixLine = ''] = stdout.split('\n');
      if (isInside.trim() !== 'true') {
        return null;
      }
      const prefix = prefixLine.replace(/\/$/, '');
      const commit = (await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], projectPath)).stdout.trim();
      if (prefix) {
        await runGit(['cat-file', '-e', `${commit}:${prefix}`], projectPath);
      }
      const branch = await runGit(['symbolic-ref', '--short', '-q', 'HEAD'], projectPath)
        .then((result) => result.stdout.trim() || null, () => null);
      return { commit, branch, prefix };
    } catch {
      return null;
    }
  }

  async function suggestSetupCommand(projectPath: string): Promise<string | null> {
    for (const [lockfile, command] of SETUP_COMMANDS) {
      if (await dependencies.pathExists(path.join(projectPath, lockfile))) {
        return command;
      }
    }
    return null;
  }

  async function readSettings(projectPath: string) {
    const base = await readProjectBase(projectPath);
    return {
      canIsolate: base !== null,
      ...records.getSettings(projectPath),
      suggestedSetupCommand: await suggestSetupCommand(projectPath),
      baseBranch: base?.branch ?? null,
      uncommittedFileCount: base ? await countChangedFiles(projectPath, runGit) : 0,
    };
  }

  return {
    readSettings,

    async saveSettings(projectPath: string, settings: ProjectIsolationSettings) {
      const setupCommand = settings.setupCommand.trim();
      if (setupCommand.length > MAX_SETUP_COMMAND_LENGTH) {
        throw new AppError('The setup command is too long', { code: 'SETUP_COMMAND_TOO_LONG', statusCode: 400 });
      }
      records.saveSettings(projectPath, {
        enabled: settings.enabled,
        copyFiles: parseCopyFiles(settings.copyFiles),
        setupCommand,
      });
      return readSettings(projectPath);
    },

    /**
     * Makes the worktree a new session will run in and returns its folder, or
     * null when the session runs in the project folder: isolation is off, or
     * `readProjectBase` found nothing to start from. Throws, leaving nothing
     * behind, when it should be isolated and cannot.
     *
     * The setup command is only started here; see `waitForSetup`.
     */
    async createForSession(input: {
      sessionId: string;
      sessionName: string;
      projectPath: string;
    }): Promise<string | null> {
      const { projectPath, sessionId } = input;
      const settings = records.getSettings(projectPath);
      const base = settings.enabled ? await readProjectBase(projectPath) : null;
      if (!base) {
        return null;
      }

      let created: CreateWorktreeResult | null = null;
      try {
        created = await dependencies.createWorktree({
          projectPath,
          branch: buildBranchName(sessionId, input.sessionName),
          // The commit, not the branch: the project folder may be on another
          // branch than the main checkout, or on none.
          baseBranch: base.commit,
        });
        const workingDirectory = path.join(created.worktreePath, base.prefix);
        for (const file of settings.copyFiles) {
          const source = path.join(projectPath, file);
          const target = path.join(workingDirectory, file);
          // A tracked file is already there, as of the commit.
          if (await dependencies.pathExists(source) && !await dependencies.pathExists(target)) {
            await dependencies.copy(source, target);
          }
        }
        dependencies.registerProject(projectPath);
        records.register({
          worktree_path: workingDirectory,
          project_path: projectPath,
          branch: created.branch,
          base_branch: base.branch ?? '',
          base_commit: base.commit,
        });

        if (settings.setupCommand) {
          pendingSetups.set(sessionId, dependencies.runSetupCommand(settings.setupCommand, workingDirectory)
            .then(() => null, (error: unknown) => (error instanceof Error ? error.message : String(error)))
            .finally(() => pendingSetups.delete(sessionId)));
        }
        return workingDirectory;
      } catch (error) {
        if (created) {
          await runGit(['worktree', 'remove', '--force', created.worktreePath], projectPath)
            .then(() => runGit(['branch', '-D', created!.branch], projectPath))
            .catch((cleanupError: unknown) => {
              dependencies.logError(`[Worktrees] Could not remove ${created!.worktreePath}`, cleanupError);
            });
        }
        const reason = error instanceof AppError && typeof error.details === 'string' && error.details
          ? error.details
          : error instanceof Error ? error.message : String(error);
        throw new AppError(`Could not create a worktree for this session: ${reason}`, {
          code: 'SESSION_WORKTREE_FAILED',
          statusCode: 500,
        });
      }
    },

    /**
     * The setup still running for a session, or null when there is none.
     * Resolves with the reason it failed, or null when it did not; never rejects.
     */
    waitForSetup(sessionId: string): Promise<string | null> | null {
      return pendingSetups.get(sessionId) ?? null;
    },

    getForSession(sessionId: string) {
      const record = records.getBySessionId(sessionId);
      return record && {
        workspaceId: `session:${sessionId}`,
        path: record.worktree_path,
        branch: record.branch,
        baseBranch: record.base_branch || null,
        isSettingUp: pendingSetups.has(sessionId),
      };
    },
  };
}
