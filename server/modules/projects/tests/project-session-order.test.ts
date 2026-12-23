import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { clearProjectSessionOrder, reorderProjectSessions } from '@/modules/projects/services/project-session-order.service.js';
import { getProjectSessionsPage } from '@/modules/projects/services/projects-with-sessions-fetch.service.js';

const PROJECT = '/workspace/ordered';

const addSession = (id: string, day: number, projectPath = PROJECT) => {
  const at = `2026-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
  sessionsDb.createSession(id, 'claude', projectPath, id, at, at);
};
const touch = (id: string, at: string) => getConnection()
  .prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?').run(at, id);

async function withProject(run: (projectId: string, page: (limit?: number, offset?: number) => Promise<string[]>) => Promise<void>) {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'session-order-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    ['a', 'b', 'c', 'd', 'e'].forEach((id, index) => addSession(id, 10 - index));
    addSession('elsewhere', 1, '/workspace/other');
    const projectId = projectsDb.getProjectPath(PROJECT)!.project_id;
    await run(projectId, async (limit = 20, offset = 0) => (
      (await getProjectSessionsPage(projectId, { limit, offset })).sessions.map((session) => session.id)
    ));
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

test('a manual order ignores activity, spans pages and puts new sessions first', async () => {
  await withProject(async (projectId, page) => {
    assert.deepEqual(await page(), ['a', 'b', 'c', 'd', 'e']);
    assert.equal((await getProjectSessionsPage(projectId)).sessionMeta.isManualOrder, false);

    reorderProjectSessions(projectId, ['c', 'a', 'b', 'd', 'e']);
    touch('e', '2026-03-01T00:00:00.000Z');
    assert.deepEqual(await page(), ['c', 'a', 'b', 'd', 'e']);
    assert.deepEqual([...await page(2, 0), ...await page(2, 2), ...await page(2, 4)], ['c', 'a', 'b', 'd', 'e']);
    assert.equal((await getProjectSessionsPage(projectId)).sessionMeta.isManualOrder, true);

    addSession('new-1', 20);
    addSession('new-2', 21);
    touch('new-1', '2026-03-02T00:00:00.000Z');
    assert.deepEqual(await page(), ['new-2', 'new-1', 'c', 'a', 'b', 'd', 'e']);
    assert.equal(sessionsDb.getSessionById('elsewhere')?.sort_position, null);
  });
});

test('reordering the loaded sessions leaves the others where they were', async () => {
  await withProject(async (projectId, page) => {
    const positions = reorderProjectSessions(projectId, ['d', 'a', 'unknown', 'elsewhere', 'a']);
    assert.deepEqual(positions, { d: 0, b: 1, c: 2, a: 3, e: 4 });
    assert.deepEqual(await page(), ['d', 'b', 'c', 'a', 'e']);
  });
});

test('a restored session returns to its place, and clearing goes back to recency', async () => {
  await withProject(async (projectId, page) => {
    reorderProjectSessions(projectId, ['e', 'd', 'c', 'b', 'a']);
    sessionsDb.updateSessionIsArchived('c', true);
    reorderProjectSessions(projectId, ['d', 'e']);
    assert.deepEqual(await page(), ['d', 'e', 'b', 'a']);
    sessionsDb.updateSessionIsArchived('c', false);
    assert.deepEqual(await page(), ['d', 'e', 'c', 'b', 'a']);
    clearProjectSessionOrder(projectId);
    assert.deepEqual(await page(), ['a', 'b', 'c', 'd', 'e']);
  });
});

test('invalid requests are refused', async () => {
  await withProject(async (projectId) => {
    for (const ids of [undefined, [], [1], 'a']) {
      assert.throws(() => reorderProjectSessions(projectId, ids), { code: 'INVALID_SESSION_ORDER' });
    }
    assert.throws(() => reorderProjectSessions('missing', ['a']), { code: 'PROJECT_NOT_FOUND' });
  });
});
