import { getConnection } from '@/modules/database/connection.js';
import type { SessionMapIndexEntry } from '@/shared/types.js';

type SessionMapRow = {
  session_id: string;
  fingerprint: string;
  message_count: number;
  files: string;
  subagents: string;
  topic_hash: string;
  embedding_hash: string;
  embedding: Buffer | null;
  indexed_at: number;
};

/** Copies the bytes: a Float32Array view needs 4-byte alignment, which SQLite buffers do not promise. */
function toVector(blob: Buffer | null): Float32Array | null {
  return blob ? new Float32Array(new Uint8Array(blob).buffer) : null;
}

/** The Session Map module uses this repository to keep its derived index between visits. */
export const sessionMapDb = {
  list(): SessionMapIndexEntry[] {
    const rows = getConnection().prepare('SELECT * FROM session_map_index').all() as SessionMapRow[];
    return rows.map((row) => ({
      sessionId: row.session_id,
      fingerprint: row.fingerprint,
      messageCount: row.message_count,
      files: JSON.parse(row.files) as SessionMapIndexEntry['files'],
      subagents: JSON.parse(row.subagents) as SessionMapIndexEntry['subagents'],
      topicHash: row.topic_hash,
      embeddingHash: row.embedding_hash,
      embedding: toVector(row.embedding),
      indexedAt: row.indexed_at,
    }));
  },

  /** Saves everything but the embedding, which stays as it was until its replacement is ready. */
  saveFeatures(entry: Omit<SessionMapIndexEntry, 'embedding' | 'embeddingHash'>): void {
    // INSERT ... SELECT: the session can be deleted while its transcript is being read.
    getConnection().prepare(`
      INSERT INTO session_map_index
        (session_id, fingerprint, message_count, files, subagents, topic_hash, indexed_at)
      SELECT session_id, ?, ?, ?, ?, ?, ? FROM sessions WHERE session_id = ?
      ON CONFLICT(session_id) DO UPDATE SET
        fingerprint = excluded.fingerprint,
        message_count = excluded.message_count,
        files = excluded.files,
        subagents = excluded.subagents,
        topic_hash = excluded.topic_hash,
        indexed_at = excluded.indexed_at
    `).run(
      entry.fingerprint,
      entry.messageCount,
      JSON.stringify(entry.files),
      JSON.stringify(entry.subagents),
      entry.topicHash,
      entry.indexedAt,
      entry.sessionId,
    );
  },

  saveEmbedding(sessionId: string, embeddingHash: string, embedding: Float32Array): void {
    getConnection()
      .prepare('UPDATE session_map_index SET embedding_hash = ?, embedding = ? WHERE session_id = ?')
      .run(
        embeddingHash,
        Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength),
        sessionId,
      );
  },
};
