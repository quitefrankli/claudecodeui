// worktreesRoutes: used by the server entrypoint to mount the complete Worktrees HTTP API at `/api/worktrees`.
// sessionWorktreeService: used by the server entrypoint to isolate new sessions, wait for their setup and clean up after them.
export { sessionWorktreeService, worktreesRoutes } from './worktrees.module.js';
