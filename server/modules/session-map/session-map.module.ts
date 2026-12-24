import { stat } from 'node:fs/promises';
import path from 'node:path';

import { getDatabasePath, sessionMapDb, sessionsDb } from '@/modules/database/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { createProcessEmbedder } from '@/modules/session-map/services/session-map-embedding.service.js';
import { createSessionMapService } from '@/modules/session-map/services/session-map.service.js';
import { createSessionMapRouter } from '@/modules/session-map/session-map.routes.js';

// Comparing sessions is quadratic; the most recent thousand stays well under a second.
const MAX_SESSIONS = 1_000;

const sessionMapService = createSessionMapService({
  listSessions() {
    const rows = new Map(sessionsDb.getAllSessions().map((row) => [row.session_id, row]));
    return sessionsService.listRecentSessions(MAX_SESSIONS, 0).conversations.flatMap((conversation) => {
      const row = rows.get(conversation.sessionId);
      return row ? [{
        id: conversation.sessionId,
        title: conversation.sessionTitle,
        provider: conversation.provider,
        projectId: conversation.projectId,
        projectName: conversation.projectDisplayName,
        projectPath: row.project_path ?? '',
        worktreePath: row.worktree_path,
        createdAt: row.created_at,
        lastActivity: conversation.lastActivity,
        forkedFrom: row.forked_from_session_id,
        transcriptPath: row.jsonl_path,
      }] : [];
    });
  },
  readMessages: async (sessionId) => (await sessionsService.fetchHistory(sessionId)).messages,
  isAwaitingAnswer: (sessionId) => providerRuntimeService.getPendingApprovalsForSession(sessionId).length > 0,
  async statTranscript(transcriptPath) {
    try {
      const { mtimeMs, size } = await stat(transcriptPath);
      return `${mtimeMs}:${size}`;
    } catch {
      return null;
    }
  },
  index: sessionMapDb,
  embed: createProcessEmbedder(path.join(path.dirname(getDatabasePath()), 'models', 'all-MiniLM-L6-v2')),
});

/** Session Map router mounted by the server entrypoint at `/api/session-map`. */
export const sessionMapRoutes = createSessionMapRouter(sessionMapService);
