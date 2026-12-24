import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  sessionWorktreesDb,
} from '@/modules/database/index.js';
import { ClaudeSessionSynchronizer } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';
import { CodexSessionSynchronizer } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import { createProviderTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';

const PROJECT = '/workspace/app';
const WORKTREE = '/workspace/app-worktrees/session-fix-a1b2';

/** A fresh home and database, with one project and one worktree of it on record. */
async function withWorktree(runTest: (home: string) => Promise<void> | void): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const originalHomedir = os.homedir;
  const home = await mkdtemp(path.join(os.tmpdir(), 'session-worktree-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(home, 'auth.db');
  (os as { homedir: () => string }).homedir = () => home;
  try {
    await initializeDatabase();
    projectsDb.createProjectPath(PROJECT);
    sessionWorktreesDb.register({
      worktree_path: WORKTREE, project_path: PROJECT, branch: 'session/fix-a1b2', base_branch: 'main', base_commit: 'abc123',
    });
    await runTest(home);
  } finally {
    closeConnection();
    (os as { homedir: () => string }).homedir = originalHomedir;
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(home, { recursive: true, force: true });
  }
}

const projectPaths = () => projectsDb.getProjectPaths().map((project) => project.project_path);

/** Writes the transcript each CLI leaves for a session run in the worktree, and indexes it. */
const PROVIDERS = {
  async claude(home: string, id: string) {
    const directory = path.join(home, '.claude', 'projects', WORKTREE.replace(/[^a-zA-Z0-9-]/g, '-'));
    const file = path.join(directory, `${id}.jsonl`);
    await mkdir(directory, { recursive: true });
    await writeFile(file, `${JSON.stringify({
      type: 'user', uuid: 'm1', parentUuid: null, isSidechain: false, sessionId: id, cwd: WORKTREE,
      timestamp: '2026-07-10T00:00:00.000Z', message: { role: 'user', content: 'fix it' },
    })}\n`);
    return new ClaudeSessionSynchronizer().synchronizeFile(file);
  },
  async codex(home: string, id: string) {
    const directory = path.join(home, '.codex', 'sessions', '2026', '07', '10');
    const file = path.join(directory, `rollout-${id}.jsonl`);
    await mkdir(directory, { recursive: true });
    await writeFile(file, `${JSON.stringify({
      type: 'session_meta', timestamp: '2026-07-10T00:00:00.000Z', payload: { id, cwd: WORKTREE },
    })}\n`);
    return new CodexSessionSynchronizer().synchronizeFile(file);
  },
};

for (const provider of ['claude', 'codex'] as const) {
  test(`indexing a ${provider} transcript keeps a worktree session under its project`, async () => {
    await withWorktree(async (home) => {
      sessionsDb.createAppSession('app-1', provider, PROJECT, 'Fix it', false, WORKTREE);
      sessionsDb.assignProviderSessionId('app-1', 'native-1');

      assert.equal(await PROVIDERS[provider](home, 'native-1'), 'app-1');

      const session = sessionsDb.getSessionById('app-1')!;
      assert.equal(session.project_path, PROJECT);
      assert.equal(session.worktree_path, WORKTREE);
      assert.deepEqual(projectPaths(), [PROJECT], 'the worktree must not become a project');
    });
  });

  test(`a ${provider} session started in a worktree outside the app is listed under the project`, async () => {
    await withWorktree(async (home) => {
      await PROVIDERS[provider](home, 'native-2');

      const session = sessionsDb.getSessionById('native-2')!;
      assert.equal(session.project_path, PROJECT);
      assert.equal(session.worktree_path, WORKTREE);
      assert.deepEqual(projectPaths(), [PROJECT]);
    });
  });
}

test('a transcript indexed before its id was announced merges into the worktree session', async () => {
  await withWorktree(async (home) => {
    sessionsDb.createAppSession('app-1', 'claude', PROJECT, 'Fix it', false, WORKTREE);
    await PROVIDERS.claude(home, 'native-1');
    sessionsDb.assignProviderSessionId('app-1', 'native-1');

    assert.deepEqual(sessionsDb.getAllSessions().map((session) => session.session_id), ['app-1']);
    assert.equal(sessionsDb.getSessionById('app-1')?.worktree_path, WORKTREE);
    assert.deepEqual(projectPaths(), [PROJECT]);
  });
});

test('a session keeps its worktree when its transcript names another folder', async () => {
  await withWorktree(() => {
    sessionsDb.createAppSession('app-1', 'claude', PROJECT, 'Fix it', false, WORKTREE);
    sessionsDb.assignProviderSessionId('app-1', 'native-1');
    sessionsDb.createSession('native-1', 'claude', `${WORKTREE}/packages/ui`);

    const session = sessionsDb.getSessionById('app-1')!;
    assert.equal(session.project_path, PROJECT);
    assert.equal(session.worktree_path, WORKTREE);
    assert.deepEqual(projectPaths(), [PROJECT]);
  });
});

test('a pending session is claimed only by a run in its own folder', async () => {
  await withWorktree(() => {
    sessionsDb.createAppSession('isolated', 'opencode', PROJECT, 'Isolated', false, WORKTREE);
    assert.equal(sessionsDb.findLatestPendingAppSession('opencode', PROJECT), null);
    assert.equal(sessionsDb.findLatestPendingAppSession('opencode', WORKTREE)?.session_id, 'isolated');

    sessionsDb.createAppSession('shared', 'opencode', PROJECT, 'Shared');
    assert.equal(sessionsDb.findLatestPendingAppSession('opencode', PROJECT)?.session_id, 'shared');
  });
});

test('token usage looks for an unindexed Claude transcript under the worktree', async () => {
  await withWorktree(async (home) => {
    sessionsDb.createAppSession('app-1', 'claude', PROJECT, 'Fix it', false, WORKTREE);
    sessionsDb.assignProviderSessionId('app-1', 'native-1');
    const checked: string[] = [];
    const service = createProviderTokenUsageService({
      getHomeDirectory: () => home,
      fileExists: (filePath: string) => {
        checked.push(filePath);
        return false;
      },
    });

    await assert.rejects(service.getSessionTokenUsage('app-1'));
    assert.deepEqual(checked, [
      path.join(home, '.claude', 'projects', WORKTREE.replace(/[^a-zA-Z0-9-]/g, '-'), 'native-1.jsonl'),
    ]);
  });
});

test('a database from before worktrees gains the column and keeps its sessions', async () => {
  await withWorktree(async () => {
    sessionsDb.createSession('old', 'claude', PROJECT, 'Old');
    getConnection().exec('ALTER TABLE sessions DROP COLUMN worktree_path; DROP TABLE session_worktrees;');
    closeConnection();
    await initializeDatabase();

    assert.equal(sessionsDb.getSessionById('old')?.worktree_path, null);
    assert.equal(sessionsDb.getSessionById('old')?.project_path, PROJECT);
    assert.equal(sessionWorktreesDb.getByPath(WORKTREE), null);
  });
});
