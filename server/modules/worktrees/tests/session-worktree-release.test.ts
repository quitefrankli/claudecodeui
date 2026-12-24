import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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

/** Archiving and restoring sessions, on real git: work must never be lost without being asked for. */
const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const ID = 'a1b2c3d4-0000-4000-8000-000000000000';
const FORK_ID = 'b1b2c3d4-0000-4000-8000-000000000000';
const BRANCH = 'session/fix-a1b2c3d4';
const pathExists = async (file: string) => existsSync(file);

type Context = {
  service: ReturnType<typeof createSessionWorktreeService>;
  project: string;
  /** Where the session runs. */
  worktree: string;
  /** Makes the agent look busy. */
  setBusy(busy: boolean): void;
};

async function withSession(runTest: (context: Context) => Promise<void>, subfolder = ''): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'session-worktree-release-')));
  const repository = path.join(root, 'app');
  const project = path.join(repository, subfolder);
  let isBusy = false;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  try {
    await initializeDatabase();
    await mkdir(project, { recursive: true });
    git(repository, 'init', '-q', '-b', 'main');
    await writeFile(path.join(repository, '.gitignore'), '.env\n');
    await writeFile(path.join(project, 'a.txt'), 'a\n');
    git(repository, 'add', '-A');
    git(repository, 'commit', '-qm', 'first');
    await writeFile(path.join(project, '.env'), 'SECRET=1\n');
    projectsDb.createProjectPath(project);
    const service = createSessionWorktreeService({
      runGit: runGitCommand,
      createWorktree: (input) => createWorktree(input, { runGit: runGitCommand, fileSystem: { pathExists } }),
      records: sessionWorktreesDb,
      registerProject: (projectPath) => { projectsDb.createProjectPath(projectPath); },
      pathExists,
      copy: (from, to) => cp(from, to, { recursive: true }),
      runSetupCommand,
      isAgentBusy: () => isBusy,
      logError: () => {},
    });
    const worktree = (await service.createForSession({ sessionId: ID, sessionName: 'Fix', projectPath: project }))!;
    sessionsDb.createAppSession(ID, 'claude', project, 'Fix', true, worktree);
    await runTest({ service, project, worktree, setBusy: (busy) => { isBusy = busy; } });
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(root, { recursive: true, force: true });
  }
}

async function commitFile(worktree: string, file = 'new.txt'): Promise<void> {
  await writeFile(path.join(worktree, file), 'new\n');
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-qm', `add ${file}`);
}

const branches = (project: string) => git(project, 'branch', '--format=%(refname:short)').split('\n');

test('a session whose work is merged takes its worktree and branch with it', async () => {
  await withSession(async ({ service, project, worktree }) => {
    await commitFile(worktree);
    git(project, 'merge', '-q', '--no-ff', '-m', 'merge', BRANCH);

    assert.equal(await service.releaseForSession(ID, 'ask'), 'removed');
    assert.equal(existsSync(worktree), false);
    assert.deepEqual(branches(project), ['main']);
    assert.ok(existsSync(path.join(project, 'new.txt')));
    assert.equal(await service.releaseForSession(ID, 'ask'), 'none', 'deleting it later has nothing left to do');
  });
});

test('work found nowhere else is asked about, kept by default, and deleted only on request', async () => {
  await withSession(async ({ service, project, worktree }) => {
    await commitFile(worktree);
    await writeFile(path.join(worktree, 'draft.txt'), 'draft\n');

    await assert.rejects(service.releaseForSession(ID, 'ask'), {
      code: 'SESSION_WORK_UNMERGED',
      statusCode: 409,
      details: { branch: BRANCH, commitCount: 1, uncommittedFileCount: 1 },
    });
    assert.equal(await service.releaseForSession(ID, 'keep'), 'kept');
    assert.ok(existsSync(path.join(worktree, 'draft.txt')));
    assert.deepEqual(branches(project), ['main', BRANCH]);

    assert.equal(await service.releaseForSession(ID, 'delete'), 'removed');
    assert.equal(existsSync(worktree), false);
    assert.deepEqual(branches(project), ['main']);
  });
});

test('commits count wherever the agent left them: detached, or on the branch it moved away from', async () => {
  await withSession(async ({ service, worktree }) => {
    await commitFile(worktree);
    git(worktree, 'checkout', '-q', '--detach');
    await commitFile(worktree, 'detached.txt');
    await assert.rejects(service.releaseForSession(ID, 'ask'), (error: { details?: { commitCount?: number } }) =>
      error.details?.commitCount === 2);

    git(worktree, 'checkout', '-q', 'HEAD~2');
    await assert.rejects(service.releaseForSession(ID, 'ask'), (error: { details?: { commitCount?: number } }) =>
      error.details?.commitCount === 1);
  });
});

test('work the agent put on a branch of its own stays there', async () => {
  await withSession(async ({ service, project, worktree }) => {
    git(worktree, 'checkout', '-q', '-b', 'feature');
    await commitFile(worktree);

    assert.equal(await service.releaseForSession(ID, 'ask'), 'removed');
    assert.deepEqual(branches(project), ['feature', 'main']);
  });
});

test('a worktree stays while a fork still runs in it, and goes with the last of them', async () => {
  await withSession(async ({ service, project, worktree }) => {
    sessionsDb.createAppSession(FORK_ID, 'claude', project, 'Fork', true, worktree);

    assert.equal(await service.releaseForSession(ID, 'delete'), 'kept');
    assert.ok(existsSync(worktree));

    sessionsDb.updateSessionIsArchived(ID, true);
    assert.equal(await service.releaseForSession(FORK_ID, 'ask'), 'removed');
  });
});

test('a session at work is not cleaned up under its agent', async () => {
  await withSession(async ({ service, worktree, setBusy }) => {
    setBusy(true);
    await assert.rejects(service.releaseForSession(ID, 'ask'), { code: 'SESSION_BUSY' });
    await assert.rejects(service.releaseForSession(ID, 'delete'), { code: 'SESSION_BUSY' });
    assert.equal(await service.releaseForSession(ID, 'keep'), 'kept');
    assert.ok(existsSync(worktree));
  });
});

test('a folder that is no worktree of its own is never removed', async () => {
  await withSession(async ({ service, project }) => {
    const inside = path.join(project, 'inside');
    await mkdir(inside);
    sessionWorktreesDb.register({
      worktree_path: inside, project_path: project, branch: 'other', base_branch: 'main', base_commit: 'x',
    });
    sessionsDb.createAppSession(FORK_ID, 'claude', project, 'Odd', true, inside);

    assert.equal(await service.releaseForSession(FORK_ID, 'delete'), 'kept');
    assert.ok(existsSync(path.join(project, 'a.txt')));
  });
});

test('a restored session gets its folder back in the same place, with what it needs', async () => {
  for (const subfolder of ['', path.join('packages', 'ui')]) {
    await withSession(async ({ service, project, worktree }) => {
      await service.releaseForSession(ID, 'ask');
      assert.equal(existsSync(worktree), false);
      await writeFile(path.join(project, 'later.txt'), 'later\n');
      git(project, 'add', '-A');
      git(project, 'commit', '-qm', 'later');
      await service.saveSettings(project, { enabled: true, copyFiles: ['.env'], setupCommand: 'echo made > setup.txt' });

      // Opening it and sending to it can both ask at once.
      await Promise.all([service.restoreForSession(ID), service.restoreForSession(ID)]);

      assert.equal(await service.waitForSetup(ID), null);
      for (const file of ['later.txt', '.env', 'setup.txt']) {
        assert.ok(existsSync(path.join(worktree, file)), file);
      }
      assert.equal(git(worktree, 'branch', '--show-current'), BRANCH);
      assert.equal(sessionWorktreesDb.getByPath(worktree)?.base_commit, git(project, 'rev-parse', 'HEAD'));
    }, subfolder);
  }
});

test('a worktree deleted by hand is restored with the commits on its branch', async () => {
  await withSession(async ({ service, worktree }) => {
    await commitFile(worktree);
    // Git still has this folder on record, under a branch the agent moved to.
    git(worktree, 'checkout', '-q', '-b', 'elsewhere');
    await rm(worktree, { recursive: true });

    await service.restoreForSession(ID);

    assert.ok(existsSync(path.join(worktree, 'new.txt')));
    assert.equal(git(worktree, 'branch', '--show-current'), BRANCH);
  });
});
