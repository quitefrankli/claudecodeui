import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

function resolveProjectPath(projectId: string): string {
  const project = projectsDb.getProjectById(projectId);
  if (!project) {
    throw new AppError(`Project "${projectId}" was not found.`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }
  return project.project_path;
}

/** Saves the order the sidebar's sessions were dragged into; returns every session's position. */
export function reorderProjectSessions(projectId: string, sessionIds: unknown): Record<string, number> {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0 || !sessionIds.every((id) => typeof id === 'string')) {
    throw new AppError('sessionIds must be a non-empty array of session ids.', {
      code: 'INVALID_SESSION_ORDER',
      statusCode: 400,
    });
  }
  return sessionsDb.reorderSessions(resolveProjectPath(projectId), sessionIds);
}

/** Drops a project's manual order, so its sessions sort by recent activity again. */
export function clearProjectSessionOrder(projectId: string): void {
  sessionsDb.clearManualOrder(resolveProjectPath(projectId));
}
