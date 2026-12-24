import express from 'express';

import type { createSessionBranchListService } from '@/modules/worktrees/services/session-branch-list.service.js';
import type { createSessionWorktreeMergeService } from '@/modules/worktrees/services/session-worktree-merge.service.js';
import type { createSessionWorktreeService } from '@/modules/worktrees/services/session-worktree.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

type SessionWorktreesRouterServices = Pick<
  ReturnType<typeof createSessionWorktreeService>,
  'readSettings' | 'saveSettings' | 'getForSession'
> & ReturnType<typeof createSessionWorktreeMergeService> & ReturnType<typeof createSessionBranchListService> & { resolveProjectPath(projectId: string): string };

/** Used by the worktrees module to serve `/api/worktrees/sessions`. */
export function createSessionWorktreesRouter(services: SessionWorktreesRouterServices): express.Router {
  const router = express.Router();

  const resolveProject = (project: unknown): string => {
    if (typeof project !== 'string' || !project.trim()) {
      throw new AppError('project is required', { code: 'PROJECT_ID_REQUIRED', statusCode: 400 });
    }
    return services.resolveProjectPath(project.trim());
  };

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const sessions = await services.listSessionBranches(resolveProject(req.query.project));
      res.json(createApiSuccessResponse({ sessions }));
    }),
  );

  router.get(
    '/settings',
    asyncHandler(async (req, res) => {
      res.json(createApiSuccessResponse(await services.readSettings(resolveProject(req.query.project))));
    }),
  );

  router.put(
    '/settings',
    asyncHandler(async (req, res) => {
      const { project, enabled, copyFiles, setupCommand } = (req.body ?? {}) as Record<string, unknown>;
      const projectPath = resolveProject(project);
      if (typeof enabled !== 'boolean' || typeof setupCommand !== 'string'
        || !Array.isArray(copyFiles) || !copyFiles.every((file) => typeof file === 'string')) {
        throw new AppError('enabled, copyFiles and setupCommand are required', {
          code: 'INVALID_REQUEST_BODY',
          statusCode: 400,
        });
      }
      const settings = await services.saveSettings(projectPath, { enabled, copyFiles, setupCommand });
      res.json(createApiSuccessResponse(settings));
    }),
  );

  router.get(
    '/:sessionId',
    asyncHandler(async (req, res) => {
      res.json(createApiSuccessResponse({ worktree: services.getForSession(String(req.params.sessionId)) }));
    }),
  );

  router.get(
    '/:sessionId/merge',
    asyncHandler(async (req, res) => {
      res.json(createApiSuccessResponse(await services.getMergeState(String(req.params.sessionId))));
    }),
  );

  router.post(
    '/:sessionId/merge',
    asyncHandler(async (req, res) => {
      const { targetBranch } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof targetBranch !== 'string' || !targetBranch) {
        throw new AppError('targetBranch is required', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
      }
      res.json(createApiSuccessResponse(await services.mergeSession(String(req.params.sessionId), targetBranch)));
    }),
  );

  return router;
}
