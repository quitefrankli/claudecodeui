import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { sessionsService, setSessionWorktreeGateway } from '@/modules/providers/services/sessions.service.js';
import type { SessionWorktreeGateway } from '@/shared/index.js';

/** What archiving, deleting and restoring a session ask of the Worktrees module. */
async function withGateway(
  overrides: Partial<SessionWorktreeGateway>,
  runTest: (releases: string[]) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'session-worktree-cleanup-'));
  const releases: string[] = [];
  const gateway: SessionWorktreeGateway = {
    createForSession: async () => null,
    releaseForSession: async (_sessionId, unmergedWork) => { releases.push(unmergedWork); return 'removed'; },
    restoreForSession: async () => undefined,
  };
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  setSessionWorktreeGateway({ ...gateway, ...overrides });
  try {
    await initializeDatabase();
    sessionsDb.createAppSession('s1', 'claude', '/workspace/app', 'Fix', true);
    await runTest(releases);
  } finally {
    setSessionWorktreeGateway({ ...gateway, releaseForSession: async () => 'none' });
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(directory, { recursive: true, force: true });
  }
}

test('archiving cleans up, and keeps unmerged work unless told otherwise', async () => {
  await withGateway({}, async (releases) => {
    assert.equal((await sessionsService.deleteOrArchiveSessionById('s1')).worktree, 'removed');
    assert.ok(sessionsDb.getSessionById('s1')?.isArchived);
    await sessionsService.deleteOrArchiveSessionById('s1', { force: true, unmergedWork: 'delete' });
    assert.equal(sessionsDb.getSessionById('s1'), null);
    assert.deepEqual(releases, ['keep', 'delete']);
  });
});

test('a session that needs an answer first is neither archived nor deleted', async () => {
  const releaseForSession = async () => { throw new Error('ask first'); };
  await withGateway({ releaseForSession }, async () => {
    for (const force of [false, true]) {
      await assert.rejects(sessionsService.deleteOrArchiveSessionById('s1', { force, unmergedWork: 'ask' }), /ask first/);
    }
    assert.ok(!sessionsDb.getSessionById('s1')?.isArchived);
  });
});

test('a session is restored even when its worktree cannot be', async (context) => {
  context.mock.method(console, 'error', () => {});
  const restoreForSession = async () => { throw new Error('no space'); };
  await withGateway({ restoreForSession }, async () => {
    await sessionsService.deleteOrArchiveSessionById('s1');
    await sessionsService.restoreSessionById('s1');
    assert.ok(!sessionsDb.getSessionById('s1')?.isArchived);
  });
});
