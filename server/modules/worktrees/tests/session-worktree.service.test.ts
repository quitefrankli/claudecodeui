import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection, initializeDatabase, projectsDb, sessionsDb, sessionWorktreesDb,
} from '@/modules/database/index.js';
import { createSessionWorktreeService } from '@/modules/worktrees/services/session-worktree.service.js';
import { createWorktree } from '@/modules/worktrees/services/worktree-create.service.js';
import { runGitCommand } from '@/modules/worktrees/services/worktree-git.service.js';
import { runSetupCommand } from '@/modules/worktrees/services/worktree-setup-command.service.js';

/** Runs real git on a throwaway repository: what matters here is what git does. */
const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const SESSION = { sessionId: 'a1b2c3d4-0000-4000-8000-000000000000', sessionName: 'Fix the Login: page' };
const pathExists = async (file: string) => existsSync(file);

type Service = ReturnType<typeof createSessionWorktreeService>;

async function withRepository(
  runTest: (context: { service: Service; root: string; project: string }) => Promise<void>,
  overrides: Partial<Parameters<typeof createSessionWorktreeService>[0]> = {},
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'session-worktree-service-')));
  const project = path.join(root, 'app');
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  try {
    await initializeDatabase();
    await mkdir(path.join(project, 'packages', 'ui'), { recursive: true });
    git(project, 'init', '-q', '-b', 'main');
    await writeFile(path.join(project, '.gitignore'), '.env\nignored/\n');
    await writeFile(path.join(project, 'a.txt'), 'committed\n');
    await writeFile(path.join(project, 'packages', 'ui', 'b.txt'), 'b\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-qm', 'first');
    await writeFile(path.join(project, '.env'), 'SECRET=1\n');
    projectsDb.createProjectPath(project);
    const service = createSessionWorktreeService({
      runGit: runGitCommand,
      createWorktree: (input) => createWorktree(input, { runGit: runGitCommand, fileSystem: { pathExists } }),
      records: sessionWorktreesDb,
      registerProject: (projectPath) => { projectsDb.createProjectPath(projectPath); },
      pathExists,
      copy: async (from, to) => {
        await mkdir(path.dirname(to), { recursive: true });
        await cp(from, to, { recursive: true });
      },
      runSetupCommand,
      isAgentBusy: () => false,
      logError: () => {},
      ...overrides,
    });
    await runTest({ service, root, project });
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(root, { recursive: true, force: true });
  }
}

test('a new session gets a branch and worktree from the last commit, with the ignored files it needs', async () => {
  await withRepository(async ({ service, project }) => {
    await writeFile(path.join(project, 'a.txt'), 'not committed\n');

    const worktree = (await service.createForSession({ ...SESSION, projectPath: project }))!;

    assert.equal(git(worktree, 'branch', '--show-current'), 'session/fix-the-login-page-a1b2c3d4');
    assert.equal(readFileSync(path.join(worktree, 'a.txt'), 'utf8'), 'committed\n');
    assert.equal(readFileSync(path.join(worktree, '.env'), 'utf8'), 'SECRET=1\n');
    assert.equal(git(worktree, 'status', '--porcelain'), '');
    assert.equal(git(project, 'branch', '--show-current'), 'main', 'the project folder is left alone');
    assert.equal(readFileSync(path.join(project, 'a.txt'), 'utf8'), 'not committed\n');

    sessionsDb.createAppSession(SESSION.sessionId, 'claude', project, 'Fix', true, worktree);
    assert.deepEqual(service.getForSession(SESSION.sessionId), {
      workspaceId: `session:${SESSION.sessionId}`,
      path: worktree,
      branch: 'session/fix-the-login-page-a1b2c3d4',
      baseBranch: 'main',
      isSettingUp: false,
    });
    assert.equal(sessionWorktreesDb.resolveWorkspacePath(`session:${SESSION.sessionId}`), worktree);
  });
});

test('a project on another branch than the main checkout starts sessions from its own', async () => {
  await withRepository(async ({ service, root, project }) => {
    const linked = path.join(root, 'linked');
    git(project, 'worktree', 'add', '-q', '-b', 'feature', linked);
    await writeFile(path.join(linked, 'c.txt'), 'c\n');
    git(linked, 'add', '-A');
    git(linked, 'commit', '-qm', 'second');

    const worktree = (await service.createForSession({ ...SESSION, projectPath: linked }))!;

    assert.ok(existsSync(path.join(worktree, 'c.txt')));
    assert.equal(sessionWorktreesDb.getByPath(worktree)?.base_branch, 'feature');
  });
});

test('a project in a subfolder runs in that subfolder, and only when git tracks it', async () => {
  await withRepository(async ({ service, project }) => {
    const worktree = (await service.createForSession({ ...SESSION, projectPath: path.join(project, 'packages', 'ui') }))!;
    assert.ok(worktree.endsWith(path.join('packages', 'ui')));
    assert.ok(existsSync(path.join(worktree, 'b.txt')));

    // Like a project below a home folder that is itself in git.
    const untracked = path.join(project, 'ignored', 'other');
    await mkdir(untracked, { recursive: true });
    assert.equal(await service.createForSession({ ...SESSION, projectPath: untracked }), null);
    assert.equal((await service.readSettings(untracked)).canIsolate, false);
  });
});

test('sessions stay in the project folder without git, without a commit, or when switched off', async () => {
  await withRepository(async ({ service, root, project }) => {
    const plain = path.join(root, 'plain');
    const empty = path.join(root, 'empty');
    await mkdir(plain);
    await mkdir(empty);
    git(empty, 'init', '-q');
    assert.equal(await service.createForSession({ ...SESSION, projectPath: plain }), null);
    assert.equal(await service.createForSession({ ...SESSION, projectPath: empty }), null);

    await service.saveSettings(project, { enabled: false, copyFiles: [], setupCommand: '' });
    assert.equal(await service.createForSession({ ...SESSION, projectPath: project }), null);
    assert.equal(git(project, 'worktree', 'list').split('\n').length, 1);
  });
});

test('settings are read with what a session would start from, and kept inside the project', async () => {
  await withRepository(async ({ service, project }) => {
    await writeFile(path.join(project, 'package-lock.json'), '{}');
    assert.deepEqual(await service.readSettings(project), {
      canIsolate: true,
      enabled: true,
      copyFiles: ['.env', '.env.local'],
      setupCommand: '',
      suggestedSetupCommand: 'npm ci',
      baseBranch: 'main',
      uncommittedFileCount: 1,
    });

    const saved = await service.saveSettings(project, {
      enabled: true, copyFiles: [' ./config/local.json ', '', 'config/local.json'], setupCommand: ' npm ci ',
    });
    assert.deepEqual([saved.copyFiles, saved.setupCommand], [['config/local.json'], 'npm ci']);

    for (const file of ['../secret', '/etc/passwd', 'a/../../b', 'C:\\x', '.git/config', '.']) {
      await assert.rejects(
        service.saveSettings(project, { enabled: true, copyFiles: [file], setupCommand: '' }),
        { code: 'INVALID_COPY_FILE' },
        file,
      );
    }
  });
});

test('a worktree that cannot be prepared leaves nothing behind', async () => {
  await withRepository(async ({ service, project }) => {
    await assert.rejects(service.createForSession({ ...SESSION, projectPath: project }), /disk full/);
    assert.equal(git(project, 'worktree', 'list').split('\n').length, 1);
    assert.equal(git(project, 'branch', '--list', 'session/*'), '');
  }, { copy: async () => { throw new Error('disk full'); } });
});

test('the setup command runs in the worktree, and its failure is reported once it ends', async () => {
  await withRepository(async ({ service, project }) => {
    await service.saveSettings(project, { enabled: true, copyFiles: [], setupCommand: 'echo made > setup.txt; echo oops >&2; exit 3' });
    const worktree = (await service.createForSession({ ...SESSION, projectPath: project }))!;

    const failure = await service.waitForSetup(SESSION.sessionId);
    assert.match(String(failure), /failed with exit code 3/);
    assert.match(String(failure), /oops/);
    assert.ok(existsSync(path.join(worktree, 'setup.txt')));
    assert.equal(service.waitForSetup(SESSION.sessionId), null, 'later turns have nothing to wait for');
  });
});

test('a setup command that takes too long is stopped with everything it started', { skip: process.platform === 'win32' }, async () => {
  await withRepository(async ({ project }) => {
    await assert.rejects(runSetupCommand('sleep 0.6 && touch late.txt', project, 100), /stopped after/);
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(existsSync(path.join(project, 'late.txt')), false);
  });
});
