import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import express from 'express';

import { closeConnection, initializeDatabase, sessionMapDb, sessionsDb } from '@/modules/database/index.js';
import { createSessionMapService, type SessionMap } from '@/modules/session-map/services/session-map.service.js';
import { createSessionMapRouter } from '@/modules/session-map/session-map.routes.js';
import type { NormalizedMessage, SessionMapIndexEntry } from '@/shared/types.js';

type Dependencies = Parameters<typeof createSessionMapService>[0];

const MINUTE = 60_000;

function createHarness(overrides: Partial<Dependencies> = {}) {
  const entries = new Map<string, SessionMapIndexEntry>();
  const state = { now: 1_000 * MINUTE, stamps: { a: '1', b: '1' } as Record<string, string>, reads: [] as string[], embeds: 0 };
  const source = (id: string, forkedFrom: string | null) => ({
    id, title: `Session ${id}`, provider: 'claude' as const, projectId: 'p', projectName: 'App', projectPath: '/work/app', worktreePath: null,
    createdAt: null, lastActivity: '2026-01-01T00:00:00Z', forkedFrom, transcriptPath: `/transcripts/${id}`,
  });
  const service = createSessionMapService({
    listSessions: () => [source('a', null), source('b', 'a')],
    readMessages: async (sessionId) => {
      state.reads.push(sessionId);
      return [{ kind: 'tool_use', toolName: 'Edit', toolInput: { file_path: '/work/app/x.ts' } } as NormalizedMessage];
    },
    isAwaitingAnswer: (sessionId) => sessionId === 'b',
    statTranscript: async (transcriptPath) => state.stamps[path.basename(transcriptPath)] ?? null,
    index: {
      list: () => [...entries.values()],
      saveFeatures: (entry) => {
        const previous = entries.get(entry.sessionId);
        entries.set(entry.sessionId, {
          ...entry, embedding: previous?.embedding ?? null, embeddingHash: previous?.embeddingHash ?? '',
        });
      },
      saveEmbedding: (sessionId, embeddingHash, embedding) => {
        entries.set(sessionId, { ...entries.get(sessionId)!, embeddingHash, embedding });
      },
    },
    embed: async () => {
      state.embeds += 1;
      return Float32Array.from([1, 0]);
    },
    now: () => state.now,
    ...overrides,
  });
  const settle = async (): Promise<SessionMap> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const map = await service.getMap();
      if (map.indexing.pending === 0) {
        return map;
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error('Indexing never finished');
  };
  return { service, state, settle };
}

test('the first request answers at once and the index fills in behind it', async () => {
  const { service, settle } = createHarness();
  const first = await service.getMap();
  assert.equal(first.indexing.pending, 2);
  assert.deepEqual(first.nodes.map(({ id }) => id), ['a', 'b']);
  assert.ok(first.links.some(({ kind, source, target }) => kind === 'fork' && source === 'a' && target === 'b'));

  const { links } = await settle();
  assert.deepEqual(links.map(({ kind }) => kind).sort(), ['files', 'fork', 'time', 'topic']);
});

test('a session stopped on a question says so', async () => {
  const { nodes } = await createHarness().service.getMap();
  assert.deepEqual(nodes.map(({ isAwaitingAnswer }) => isAwaitingAnswer), [false, true]);
});

test('local paths of projects and transcripts stay on the server', async () => {
  const [node] = (await createHarness().service.getMap()).nodes;
  assert.ok(!('projectPath' in node) && !('worktreePath' in node) && !('transcriptPath' in node));
});

test('only a changed transcript is read again, and not more than every five minutes', async () => {
  const { state, settle } = createHarness();
  await settle();
  assert.deepEqual(state.reads, ['a', 'b']);

  state.stamps.a = '2';
  await settle();
  assert.equal(state.reads.length, 2, 'too soon');

  state.now += 6 * MINUTE;
  await settle();
  assert.deepEqual(state.reads, ['a', 'b', 'a']);
  assert.equal(state.embeds, 2, 'an unchanged topic is not embedded again');
});

test('an unreadable transcript still leaves the session on the map and is not retried', async () => {
  let reads = 0;
  const { settle } = createHarness({
    readMessages: async () => {
      reads += 1;
      throw new Error('fork source is missing');
    },
  });
  assert.equal((await settle()).nodes.length, 2);
  await settle();
  assert.equal(reads, 2);
});

test('without the topic model the other links remain, and it is tried again later', async () => {
  const silenced = mock.method(console, 'error', () => {});
  let isBroken = true;
  let attempts = 0;
  const { state, settle } = createHarness({
    embed: async () => {
      attempts += 1;
      if (isBroken) {
        throw new Error('offline');
      }
      return Float32Array.from([1, 0]);
    },
  });
  try {
    const map = await settle();
    assert.equal(map.indexing.topicsAvailable, false);
    assert.deepEqual(map.links.map(({ kind }) => kind).sort(), ['files', 'fork', 'time']);
    await settle();
    assert.equal(attempts, 1, 'one failure is enough for now');

    isBroken = false;
    state.now += 11 * MINUTE;
    const recovered = await settle();
    assert.equal(recovered.indexing.topicsAvailable, true);
    assert.ok(recovered.links.some(({ kind }) => kind === 'topic'));
  } finally {
    silenced.mock.restore();
  }
});

test('GET / answers with the map in the standard envelope', async () => {
  const map: SessionMap = { nodes: [], links: [], projectLinks: [], indexing: { pending: 0, topicsAvailable: true } };
  const server = express().use(createSessionMapRouter({ getMap: async () => map })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, data: map });
  } finally {
    server.close();
  }
});

test('the stored index survives a reopen, keeps embeddings across saves and goes with its session', async () => {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'session-map-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    sessionsDb.createAppSession('one', 'claude', '/work/app', 'One');
    const features = {
      sessionId: 'one', fingerprint: 'f', messageCount: 3, files: { '/x': 1 },
      subagents: [{ id: 'a', name: 'A', status: 'completed' as const }], topicHash: 't', indexedAt: 5,
    };
    sessionMapDb.saveFeatures(features);
    sessionMapDb.saveEmbedding('one', 't', Float32Array.from([0.25, -0.5]));
    sessionMapDb.saveFeatures({ ...features, messageCount: 4 });
    sessionMapDb.saveFeatures({ ...features, sessionId: 'deleted-meanwhile' });
    closeConnection();
    assert.deepEqual(sessionMapDb.list(), [
      { ...features, messageCount: 4, embeddingHash: 't', embedding: Float32Array.from([0.25, -0.5]) },
    ]);
    sessionsDb.deleteSessionById('one');
    assert.deepEqual(sessionMapDb.list(), []);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
