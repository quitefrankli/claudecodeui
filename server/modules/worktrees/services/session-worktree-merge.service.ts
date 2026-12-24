import { countChangedFiles } from '@/modules/worktrees/services/worktree-git.service.js';
import type { GitCommandRunner } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type SessionWorktreeMergeDependencies = {
  runGit: GitCommandRunner;
  getWorktree(sessionId: string): {
    worktree_path: string;
    project_path: string;
    branch: string;
    base_branch: string;
  } | null;
  pathExists(candidatePath: string): Promise<boolean>;
  /** Whether the agent, or the setup before it, is working in the worktree right now. */
  isBusy(sessionId: string): boolean;
};

function refuse(message: string, code: string, details?: unknown): AppError {
  return new AppError(message, { code, statusCode: 409, details });
}

const countFiles = (count: number) => `${count} file${count === 1 ? '' : 's'}`;

/** What git said when it failed, rather than that it failed. */
function describeGitError(error: unknown): string {
  if (error instanceof AppError && typeof error.details === 'string' && error.details) {
    return error.details;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Merges the commits of a session into the branch checked out in its project
 * folder. The session keeps its worktree and branch, and can be merged again
 * after more work. Nothing is pushed.
 *
 * Separate from `mergeWorktree`, which merges into the main checkout: a project
 * can itself be a linked worktree, and its sessions started from there.
 *
 * Used by the worktrees module, and by its tests.
 */
export function createSessionWorktreeMergeService(dependencies: SessionWorktreeMergeDependencies) {
  const { runGit } = dependencies;
  // The last merge into each checkout. One at a time: undoing a failed merge
  // must not catch another one halfway.
  const running = new Map<string, Promise<unknown>>();

  const readLine = async (args: string[], cwd: string) => (await runGit(args, cwd)).stdout.trim();

  async function findWorktree(sessionId: string) {
    const worktree = dependencies.getWorktree(sessionId);
    if (!worktree) {
      throw new AppError('This session does not have its own worktree', {
        code: 'SESSION_WORKTREE_NOT_FOUND',
        statusCode: 404,
      });
    }
    for (const folder of [worktree.worktree_path, worktree.project_path]) {
      if (!await dependencies.pathExists(folder)) {
        throw new AppError(`${folder} no longer exists`, { code: 'SESSION_WORKTREE_MISSING', statusCode: 404 });
      }
    }
    return worktree;
  }

  async function readState(worktreePath: string, projectPath: string) {
    const [commit, targetBranch, uncommittedFileCount, projectUncommittedFileCount] = await Promise.all([
      readLine(['rev-parse', '--verify', 'HEAD^{commit}'], worktreePath),
      readLine(['symbolic-ref', '--short', '-q', 'HEAD'], projectPath).catch(() => ''),
      countChangedFiles(worktreePath, runGit),
      countChangedFiles(projectPath, runGit),
    ]);
    const commitCount = Number(await readLine(['rev-list', '--count', `HEAD..${commit}`], projectPath));
    return {
      commit,
      /** Null when no branch is checked out in the project folder. */
      targetBranch: targetBranch || null,
      commitCount,
      uncommittedFileCount,
      projectUncommittedFileCount,
    };
  }

  const isMerging = (projectPath: string) =>
    runGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], projectPath).then(() => true, () => false);

  async function merge(sessionId: string, confirmedBranch: string) {
    const worktree = await findWorktree(sessionId);
    const projectPath = worktree.project_path;
    if (dependencies.isBusy(sessionId)) {
      throw refuse('The agent is still working. Merge when it is done.', 'SESSION_MERGE_BUSY');
    }

    const state = await readState(worktree.worktree_path, projectPath);
    if (!state.targetBranch) {
      throw refuse('No branch is checked out in the project folder', 'SESSION_MERGE_TARGET_DETACHED');
    }
    if (state.targetBranch !== confirmedBranch) {
      throw refuse(
        `The project folder is now on ${state.targetBranch}, not ${confirmedBranch}`,
        'SESSION_MERGE_TARGET_CHANGED',
      );
    }
    if (state.uncommittedFileCount > 0) {
      throw refuse(
        `The session has uncommitted changes in ${countFiles(state.uncommittedFileCount)}`,
        'SESSION_MERGE_UNCOMMITTED',
      );
    }
    if (state.projectUncommittedFileCount > 0) {
      throw refuse(
        `The project folder has uncommitted changes in ${countFiles(state.projectUncommittedFileCount)}`,
        'SESSION_MERGE_PROJECT_UNCOMMITTED',
      );
    }
    // Resolved but not concluded, it leaves no changed files; undoing our merge would undo it.
    if (await isMerging(projectPath)) {
      throw refuse('Another merge is unfinished in the project folder', 'SESSION_MERGE_IN_PROGRESS');
    }
    if (state.commitCount === 0) {
      throw refuse(`${state.targetBranch} already has every commit of this session`, 'SESSION_MERGE_NOTHING');
    }

    try {
      await runGit(
        // The commit that was checked, which the agent cannot move meanwhile.
        ['merge', '--no-ff', '-m', `Merge branch '${worktree.branch}' into ${state.targetBranch}`, state.commit],
        projectPath,
      );
    } catch (error) {
      // Without this git refused before it changed anything.
      if (await isMerging(projectPath)) {
        const conflicts = await runGit(['diff', '--name-only', '--diff-filter=U', '-z'], projectPath)
          .then(({ stdout }) => stdout.split('\0').filter(Boolean), () => []);
        try {
          await runGit(['merge', '--abort'], projectPath);
        } catch (abortError) {
          throw new AppError(
            `The merge failed and could not be undone in ${projectPath}: ${describeGitError(abortError)}`,
            { code: 'SESSION_MERGE_ABORT_FAILED', statusCode: 500 },
          );
        }
        if (conflicts.length > 0) {
          throw refuse(
            `The session conflicts with ${state.targetBranch} in ${countFiles(conflicts.length)}. Nothing was merged.`,
            'SESSION_MERGE_CONFLICT',
            conflicts,
          );
        }
      }
      throw refuse(`Git could not merge: ${describeGitError(error)}`, 'SESSION_MERGE_FAILED');
    }
    return { targetBranch: state.targetBranch, commitCount: state.commitCount };
  }

  return {
    /** What merging the session would do now, and what stands in its way. */
    async getMergeState(sessionId: string) {
      const worktree = await findWorktree(sessionId);
      const { commit: _commit, ...state } = await readState(worktree.worktree_path, worktree.project_path);
      return { ...state, baseBranch: worktree.base_branch || null };
    },

    /**
     * Merges, or throws a 409 and leaves the project folder as it was.
     * `confirmedBranch` is the branch the user was shown: when another one is
     * checked out by now, they have to be asked again.
     */
    async mergeSession(sessionId: string, confirmedBranch: string) {
      const projectPath = dependencies.getWorktree(sessionId)?.project_path ?? '';
      const previous = running.get(projectPath) ?? Promise.resolve();
      const current = previous.catch(() => undefined).then(() => merge(sessionId, confirmedBranch));
      running.set(projectPath, current);
      try {
        return await current;
      } finally {
        if (running.get(projectPath) === current) {
          running.delete(projectPath);
        }
      }
    },
  };
}
