import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import { findContentLinks, findProjectLinks, findTimeLinks } from '@/modules/session-map/services/session-map-links.service.js';
import { extractSessionFeatures } from '@/modules/session-map/services/session-map-features.service.js';
import type {
  LLMProvider,
  NormalizedMessage,
  SessionMapEmbedder,
  SessionMapIndexEntry,
  SessionMapLink,
  SessionMapProjectLink,
  SessionMapSubagent,
} from '@/shared/types.js';

type SessionMapSource = {
  id: string;
  title: string;
  provider: LLMProvider;
  projectId: string | null;
  projectName: string;
  projectPath: string;
  worktreePath: string | null;
  createdAt: string | null;
  lastActivity: string | null;
  forkedFrom: string | null;
  transcriptPath: string | null;
};

type SessionMapDependencies = {
  listSessions: () => SessionMapSource[];
  readMessages: (sessionId: string) => Promise<NormalizedMessage[]>;
  /** Whether the session is stopped on a question or permission request right now. */
  isAwaitingAnswer: (sessionId: string) => boolean;
  /** Identity of a transcript file, or null when it cannot be read. */
  statTranscript: (transcriptPath: string) => Promise<string | null>;
  index: {
    list: () => SessionMapIndexEntry[];
    saveFeatures: (entry: Omit<SessionMapIndexEntry, 'embedding' | 'embeddingHash'>) => void;
    saveEmbedding: (sessionId: string, embeddingHash: string, embedding: Float32Array) => void;
  };
  embed: SessionMapEmbedder;
  now?: () => number;
};

type SessionMapNode = Pick<
  SessionMapSource,
  'id' | 'title' | 'provider' | 'projectId' | 'projectName' | 'createdAt' | 'lastActivity' | 'forkedFrom'
> & { messageCount: number; isAwaitingAnswer: boolean; subagents: SessionMapSubagent[] };

export type SessionMap = {
  nodes: SessionMapNode[];
  links: SessionMapLink[];
  projectLinks: SessionMapProjectLink[];
  indexing: {
    /** Sessions whose transcript or topic is still being read. */
    pending: number;
    /** False after the topic model failed to load; other links are unaffected. */
    topicsAvailable: boolean;
  };
};

// A working session's transcript changes with every step. Reading all of it
// again each time the map polls would cost more than the map is worth.
const REINDEX_INTERVAL_MS = 5 * 60 * 1000;
const EMBED_RETRY_MS = 10 * 60 * 1000;

/** Used by the Session Map composition; the map is served from the index while a refresh runs behind it. */
export function createSessionMapService(dependencies: SessionMapDependencies) {
  const now = dependencies.now ?? Date.now;
  let refreshing: Promise<void> | null = null;
  let pending = 0;
  let embedFailedAt: number | null = null;
  let cachedLinks: { key: string; links: SessionMapLink[]; projectLinks: SessionMapProjectLink[] } | null = null;

  const canEmbed = () => embedFailedAt === null || now() - embedFailedAt > EMBED_RETRY_MS;

  async function fingerprint(session: SessionMapSource): Promise<string> {
    const file = session.transcriptPath ? await dependencies.statTranscript(session.transcriptPath) : null;
    return JSON.stringify([file ?? session.lastActivity, session.title]);
  }

  async function findOutdated(sessions: SessionMapSource[], entries: Map<string, SessionMapIndexEntry>) {
    const outdated: Array<{ session: SessionMapSource; fingerprint: string }> = [];
    for (const session of sessions) {
      const entry = entries.get(session.id);
      const current = await fingerprint(session);
      const changed = !entry
        || (entry.fingerprint !== current && now() - entry.indexedAt >= REINDEX_INTERVAL_MS);
      const lacksTopic = Boolean(entry) && entry!.topicHash !== entry!.embeddingHash && entry!.topicHash !== '';
      if (changed || (lacksTopic && canEmbed())) {
        outdated.push({ session, fingerprint: current });
      }
    }
    return outdated;
  }

  async function refresh(
    outdated: Awaited<ReturnType<typeof findOutdated>>,
    entries: Map<string, SessionMapIndexEntry>,
  ): Promise<void> {
    const topics: Array<{ sessionId: string; hash: string; chunks: string[] }> = [];
    for (const { session, fingerprint: current } of outdated) {
      let messages: NormalizedMessage[] = [];
      try {
        messages = await dependencies.readMessages(session.id);
      } catch {
        // Some transcripts cannot be read (a fork whose source is gone). The
        // title still places the session, and the entry stops it being retried
        // until the file changes.
      }
      const features = extractSessionFeatures({
        title: session.title, projectPath: session.projectPath, worktreePath: session.worktreePath, messages,
      });
      dependencies.index.saveFeatures({
        sessionId: session.id,
        fingerprint: current,
        messageCount: features.messageCount,
        files: features.files,
        subagents: features.subagents,
        topicHash: features.topicHash,
        indexedAt: now(),
      });
      if (features.topicHash && features.topicHash !== entries.get(session.id)?.embeddingHash) {
        topics.push({ sessionId: session.id, hash: features.topicHash, chunks: features.topicChunks });
      } else {
        pending -= 1;
      }
      await yieldToEventLoop();
    }

    // Second pass, so files and forks are on the map before the slow part.
    for (const { sessionId, hash, chunks } of topics) {
      if (!canEmbed()) {
        break;
      }
      try {
        dependencies.index.saveEmbedding(sessionId, hash, await dependencies.embed(chunks));
        embedFailedAt = null;
      } catch (error) {
        embedFailedAt = now();
        console.error('[SessionMap] Topic similarity is unavailable:', error instanceof Error ? error.message : error);
      }
      pending -= 1;
    }
  }

  function readContentLinks(sessions: SessionMapSource[], entries: SessionMapIndexEntry[]) {
    const key = entries
      .map((entry) => `${entry.sessionId}:${entry.indexedAt}:${entry.embeddingHash}`)
      .sort()
      .join('|');
    if (cachedLinks?.key !== key) {
      const projectSessions = sessions.map(({ id, projectId, projectName, projectPath }) =>
        ({ id, projectKey: projectId ?? projectName, projectPath }));
      cachedLinks = { key, links: findContentLinks(entries), projectLinks: findProjectLinks(projectSessions, entries) };
    }
    return cachedLinks;
  }

  return {
    async getMap(): Promise<SessionMap> {
      const sessions = dependencies.listSessions();
      const ids = new Set(sessions.map((session) => session.id));
      const entries = new Map(dependencies.index.list()
        .filter((entry) => ids.has(entry.sessionId))
        .map((entry) => [entry.sessionId, entry]));

      const outdated = refreshing ? [] : await findOutdated(sessions, entries);
      // Checked again: another request may have started one during the await.
      if (outdated.length > 0 && !refreshing) {
        pending = outdated.length;
        refreshing = refresh(outdated, entries)
          .catch((error: unknown) => console.error('[SessionMap] Refresh failed:', error))
          .finally(() => {
            refreshing = null;
            pending = 0;
          });
      }

      const forkLinks: SessionMapLink[] = sessions
        .filter((session) => session.forkedFrom !== null && ids.has(session.forkedFrom))
        .map((session) => ({ source: session.forkedFrom!, target: session.id, kind: 'fork', weight: 1 }));

      const content = readContentLinks(sessions, [...entries.values()]);

      return {
        nodes: sessions.map(({ projectPath: _path, worktreePath: _worktree, transcriptPath: _transcript, ...session }) => ({
          ...session,
          messageCount: entries.get(session.id)?.messageCount ?? 0,
          isAwaitingAnswer: dependencies.isAwaitingAnswer(session.id),
          subagents: entries.get(session.id)?.subagents ?? [],
        })),
        links: [...forkLinks, ...content.links, ...findTimeLinks(sessions)],
        projectLinks: content.projectLinks,
        indexing: { pending, topicsAvailable: embedFailedAt === null },
      };
    },
  };
}
