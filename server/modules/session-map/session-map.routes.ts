import express from 'express';

import type { SessionMap } from '@/modules/session-map/services/session-map.service.js';
import { asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

/** Used by the Session Map composition; takes the service so route tests can supply a fixed map. */
export function createSessionMapRouter(services: { getMap: () => Promise<SessionMap> }): express.Router {
  const router = express.Router();

  router.get(
    '/',
    asyncHandler(async (_req, res) => {
      res.json(createApiSuccessResponse(await services.getMap()));
    }),
  );

  return router;
}
