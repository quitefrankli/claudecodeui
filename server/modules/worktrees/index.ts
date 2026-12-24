// worktreesRoutes: used by the server entrypoint to mount the complete Worktrees HTTP API at `/api/worktrees`.
// sessionWorktreeService: used by the server entrypoint to isolate new sessions and wait for their setup.
export { sessionWorktreeService, worktreesRoutes } from './worktrees.module.js';
