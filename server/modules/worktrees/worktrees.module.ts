import { constants } from 'node:fs';
import { access, cp, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { projectsDb, sessionWorktreesDb } from '@/modules/database/index.js';
import {
  createProject,
  deleteOrArchiveProject,
  restoreArchivedProject,
} from '@/modules/projects/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type {
  WorktreeFileSystem,
  WorktreeProjectGateway,
  WorktreeServices,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';
import { createSessionBranchListService } from '@/modules/worktrees/services/session-branch-list.service.js';
import { createSessionWorktreeService } from '@/modules/worktrees/services/session-worktree.service.js';
import { createSessionWorktreeMergeService } from '@/modules/worktrees/services/session-worktree-merge.service.js';
import { createWorktree } from '@/modules/worktrees/services/worktree-create.service.js';
import { createAndOpenWorktree } from '@/modules/worktrees/services/worktree-create-and-open.service.js';
import { runGitCommand } from '@/modules/worktrees/services/worktree-git.service.js';
import { listWorktrees } from '@/modules/worktrees/services/worktree-list.service.js';
import { mergeWorktree } from '@/modules/worktrees/services/worktree-merge.service.js';
import { openWorktreeAsProject } from '@/modules/worktrees/services/worktree-open.service.js';
import { removeWorktree } from '@/modules/worktrees/services/worktree-remove.service.js';
import { runSetupCommand } from '@/modules/worktrees/services/worktree-setup-command.service.js';
import { createSessionWorktreesRouter } from '@/modules/worktrees/session-worktrees.routes.js';
import { createWorktreesRouter } from '@/modules/worktrees/worktrees.routes.js';

/**
 * Real filesystem adapter used only by Worktrees production composition.
 *
 * Services depend on the shared capability type and therefore cannot touch a
 * developer's filesystem unless this adapter is explicitly supplied.
 */
const worktreeFileSystem: WorktreeFileSystem = {
  async pathExists(candidatePath: string): Promise<boolean> {
    try {
      await access(candidatePath);
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * Projects boundary for Worktrees production workflows.
 *
 * Imports are deliberately restricted to the Database and Projects barrel
 * files. No Worktrees service knows which repository or project service backs
 * these operations.
 */
const worktreeProjects: WorktreeProjectGateway = {
  // Also takes a session's workspace id, so the Git panel can work in its worktree.
  getProjectPathById: (projectId) => sessionWorktreesDb.resolveWorkspacePath(projectId),
  getProjectByPath: (projectPath) => projectsDb.getProjectPath(projectPath),
  createProject: (input) => createProject(input),
  restoreProject: (projectId) => restoreArchivedProject(projectId),
  archiveProject: (projectId) => deleteOrArchiveProject(projectId, false),
};

const remove: WorktreeServices['remove'] = (input) => removeWorktree(input, {
  runGit: runGitCommand,
  projects: worktreeProjects,
});

const create: WorktreeServices['create'] = (input) => createWorktree(input, {
  runGit: runGitCommand,
  fileSystem: worktreeFileSystem,
});

const open: WorktreeServices['open'] = (input) => openWorktreeAsProject(input, {
  runGit: runGitCommand,
  projects: worktreeProjects,
});

/**
 * Production Worktrees application-service surface.
 *
 * This is the module's composition root: it is the only location that combines
 * concrete adapters with the independently testable workflow functions.
 */
const worktreeServices: WorktreeServices = {
  resolveProjectPath(projectId) {
    const projectPath = worktreeProjects.getProjectPathById(projectId);
    if (!projectPath) {
      throw new AppError(`Unable to resolve project path for "${projectId}"`, {
        code: 'PROJECT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return projectPath;
  },
  list: (input) => listWorktrees(input, {
    runGit: runGitCommand,
    getProjectByPath: worktreeProjects.getProjectByPath,
  }),
  create,
  createAndOpen: (input) => createAndOpenWorktree(input, {
    createWorktree: create,
    openWorktree: open,
    removeWorktree: remove,
  }),
  open,
  merge: (input) => mergeWorktree(input, {
    runGit: runGitCommand,
    removeWorktree: remove,
  }),
  remove,
};

/**
 * Worktrees of sessions. Used by the server entrypoint, which hands it to the
 * session gateway (to isolate new sessions and clean up after old ones) and the
 * chat gateway (to wait for their setup): both are loaded before this module and cannot import it.
 */
export const sessionWorktreeService = createSessionWorktreeService({
  runGit: runGitCommand,
  createWorktree: create,
  records: sessionWorktreesDb,
  registerProject: (projectPath) => {
    projectsDb.createProjectPath(projectPath);
  },
  pathExists: worktreeFileSystem.pathExists,
  async copy(from, to) {
    await mkdir(path.dirname(to), { recursive: true });
    // Copy-on-write where the disk can, which makes a copied node_modules cheap.
    await cp(from, to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  },
  runSetupCommand,
  isAgentBusy: (sessionId) => chatRunRegistry.isProcessing(sessionId)
    || providerRuntimeService.hasBackgroundWork(sessionId),
  logError: (message, error) => console.error(message, error),
});

const sessionWorktreeMergeService = createSessionWorktreeMergeService({
  runGit: runGitCommand,
  getWorktree: (sessionId) => sessionWorktreesDb.getBySessionId(sessionId),
  pathExists: worktreeFileSystem.pathExists,
  isBusy: (sessionId) => chatRunRegistry.isProcessing(sessionId)
    || sessionWorktreeService.waitForSetup(sessionId) !== null,
});

/**
 * Worktrees router mounted by the server entrypoint at `/api/worktrees`.
 *
 * It is assembled here so other modules consume only the Worktrees barrel and
 * cannot depend on route or service implementation files.
 */
export const worktreesRoutes = createWorktreesRouter(worktreeServices);
worktreesRoutes.use('/sessions', createSessionWorktreesRouter({
  ...sessionWorktreeService,
  ...sessionWorktreeMergeService,
  ...createSessionBranchListService({ runGit: runGitCommand, listSessions: () => sessionWorktreesDb.listSessions() }),
  resolveProjectPath: worktreeServices.resolveProjectPath,
}));
