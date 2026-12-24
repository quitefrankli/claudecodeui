import assert from 'node:assert/strict';
import test from 'node:test';

import { findContentLinks, findProjectLinks, findTimeLinks } from '@/modules/session-map/services/session-map-links.service.js';
import type { SessionMapIndexEntry } from '@/shared/types.js';

const entry = (sessionId: string, fields: Partial<SessionMapIndexEntry>): SessionMapIndexEntry => ({
  sessionId, fingerprint: '', messageCount: 1, files: {}, subagents: [], topicHash: 'h', embeddingHash: 'h',
  embedding: null, indexedAt: 0, ...fields,
});
const pairs = (links: Array<{ source: string; target: string }>) => links.map(({ source, target }) => `${source}-${target}`);

test('similar vectors are linked and unrelated ones are not', () => {
  const links = findContentLinks([
    entry('a', { embedding: Float32Array.from([1, 0]) }),
    entry('b', { embedding: Float32Array.from([0.8, 0.6]) }),
    entry('c', { embedding: Float32Array.from([-1, 0]) }),
  ]);
  assert.deepEqual(pairs(links), ['a-b']);
  assert.equal(links[0].kind, 'topic');
  assert.ok(Math.abs(links[0].weight - 0.8) < 1e-6);
});

test('what all sessions have in common does not count as a similar topic', () => {
  // Every vector shares a large first component; only 0 and 1 also share another.
  const links = findContentLinks(Array.from({ length: 9 }, (_, index) => {
    const vector = new Float32Array(10);
    vector[0] = 0.9;
    vector[Math.max(1, index)] = 0.43;
    return entry(String(index), { embedding: vector });
  }));
  assert.deepEqual(pairs(links), ['0-1']);
});

test('shared files link two sessions, rare files first, with the full count', () => {
  const common = { '/readme': 1 };
  const many = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`/f${index}`, 1]));
  const links = findContentLinks([
    entry('a', { files: { ...common, ...many } }),
    entry('b', { files: { ...common, ...many } }),
    entry('c', { files: { ...common, '/only-c': 1 } }),
  ]).filter((link) => link.source === 'a' && link.target === 'b');
  assert.equal(links.length, 1);
  assert.equal(links[0].sharedFileCount, 9);
  assert.equal(links[0].files?.length, 6);
  assert.ok(!links[0].files?.includes('/readme'));
});

test('a session similar to everything keeps few links per neighbour', () => {
  const count = 12;
  const links = findContentLinks(Array.from({ length: count }, (_, index) => entry(String(index), { files: { '/same': 1 } })));
  assert.ok(links.length <= count * 3, `${links.length} links`);
  assert.equal(new Set(links.flatMap(({ source, target }) => [source, target])).size, count, 'nobody is left out');
});

test('time links chain neighbours in time and stop at a day', () => {
  const links = findTimeLinks([
    { id: 'late', lastActivity: '2026-01-05T00:00:00Z' },
    { id: 'first', lastActivity: '2026-01-01T00:00:00Z' },
    { id: 'second', lastActivity: '2026-01-01T06:00:00Z' },
    { id: 'never', lastActivity: null },
  ]);
  assert.deepEqual(links, [{ source: 'first', target: 'second', kind: 'time', weight: 0.75 }]);
});

test('projects are tied by work in each other\'s folder, and only faintly by topic', () => {
  const project = (id: string, projectKey: string) => ({ id, projectKey, projectPath: `/code/${projectKey}` });
  const sessions = [project('h1', 'host'), project('h2', 'host'), project('a', 'app'), project('t', 'twin'), project('o', 'host-old')];
  const links = findProjectLinks(sessions, [
    entry('h1', { files: { '/code/app/api.ts': 1 }, embedding: Float32Array.from([1, 0]) }),
    entry('h2', { files: { '/code/host-old/x.ts': 0 }, embedding: Float32Array.from([1, 0]) }),
    entry('a', { files: { '/code/host/main.ts': 0.4 }, embedding: Float32Array.from([0, 1]) }),
    entry('t', { embedding: Float32Array.from([1, 0]) }),
    entry('o', {}),
  ]);
  const weight = (a: string, b: string) => links.find(({ source, target }) =>
    (source === a && target === b) || (source === b && target === a))?.weight ?? 0;
  assert.ok(weight('host', 'app') > weight('host', 'host-old'), 'more sessions, stronger tie');
  assert.ok(weight('host', 'host-old') > weight('host', 'twin'), 'files outrank topic');
  assert.ok(weight('host', 'twin') > 0);
  assert.equal(weight('app', 'twin'), 0);
});

test('a folder that contains other projects is not tied to them for that', () => {
  const links = findProjectLinks(
    [{ id: 'home', projectKey: 'home', projectPath: '/me' }, { id: 'app', projectKey: 'app', projectPath: '/me/app' }],
    [entry('home', { files: { '/me/app/a.ts': 1 } }), entry('app', { files: { '/me/app/a.ts': 1 } })],
  );
  assert.deepEqual(links, []);
});
