import express from 'express';

import { AppError, createApiSuccessResponse } from '@/shared/utils.js';

import type { createKeepAwakeService } from './keep-awake.service.js';
import type { createSelfUpdateService } from './self-update.service.js';
import type { createSystemUpdateService } from './system.service.js';

/**
 * Creates thin system routes that delegate update execution and keep-awake settings to their services.
 * Used by the system module to mount them, and by the keep-awake route tests with a fake-backed service.
 */
export function createSystemRouter(
  systemUpdateService: ReturnType<typeof createSystemUpdateService>,
  keepAwakeService: ReturnType<typeof createKeepAwakeService>,
  selfUpdateService: ReturnType<typeof createSelfUpdateService>,
): express.Router {
  const router = express.Router();

  router.post('/update', async (_request, response, next) => {
    try {
      const result = await systemUpdateService.updateSystem();
      response.status(result.success ? 200 : 500).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/self-update', (_request, response) => {
    response.json(createApiSuccessResponse(selfUpdateService.getStatus()));
  });

  router.post('/self-update', (_request, response, next) => {
    try {
      if (!selfUpdateService.getStatus().supported) {
        throw new AppError('This installation cannot restart itself into an update', {
          code: 'SELF_UPDATE_UNSUPPORTED',
          statusCode: 409,
        });
      }
      response.status(202).json(createApiSuccessResponse(selfUpdateService.start()));
    } catch (error) {
      next(error);
    }
  });

  router.post('/self-update/restart', (_request, response, next) => {
    try {
      if (!selfUpdateService.restartNow()) {
        throw new AppError('No installed update is waiting for a restart', {
          code: 'NO_UPDATE_WAITING',
          statusCode: 409,
        });
      }
      response.status(202).json(createApiSuccessResponse(selfUpdateService.getStatus()));
    } catch (error) {
      next(error);
    }
  });

  router.get('/keep-awake', (_request, response) => {
    response.json(createApiSuccessResponse(keepAwakeService.getStatus()));
  });

  router.put('/keep-awake', (request, response, next) => {
    try {
      const enabled = (request.body as { enabled?: unknown } | undefined)?.enabled;
      if (typeof enabled !== 'boolean') {
        throw new AppError('"enabled" must be true or false', {
          code: 'INVALID_KEEP_AWAKE_SETTING',
          statusCode: 400,
        });
      }
      response.json(createApiSuccessResponse(keepAwakeService.setEnabled(enabled)));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
