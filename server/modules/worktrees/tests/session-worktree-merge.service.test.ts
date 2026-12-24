import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSessionWorktreeMergeService } from '@/modules/worktrees/services/session-worktree-merge.service.js';
import { runGitCommand } from '@/modules/worktrees/services/worktree-git.service.js';

/** Runs real git on a throwaway repository: what matters here is what git does. */
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function commit(cwd: string, file: string, text: string): void {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', `change ${file}`);
}

type Context = {
  service: ReturnType<typeof createSessionWorktreeMergeService>;
  project: string;
  /** The worktrees of the sessions `s1` and `s2`. */
  one: string;
  two: string;
  busy: Set<string>;
};

async function withSessions(runTest: (context: Context) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'session-worktree-merge-')));
  const project = path.join(root, 'app');
  const busy = new Set<string>();
  const folders: Record<string, string> = { s1: path.join(root, 's1'), s2: path.join(root, 's2') };
  try {
    await mkdir(project);
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'config', 'user.name', 't');
    git(project, 'config', 'user.email', 't@example.com');
    git(project, 'config', 'commit.gpgsign', 'false');
    commit(project, 'a.txt', 'first\n');
    for (const [id, folder] of Object.entries(folders)) {
      git(project, 'worktree', 'add', '-q', '-b', `session/${id}`, folder);
    }
    const service = createSessionWorktreeMergeService({
      runGit: runGitCommand,
      getWorktree: (id) => (folders[id]
        ? { worktree_path: folders[id], project_path: project, branch: `session/${id}`, base_branch: 'main' }
        : null),
      pathExists: async (file) => existsSync(file),
      isBusy: (id) => busy.has(id),
    });
    await runTest({ service, project, one: folders.s1, two: folders.s2, busy });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('a session is merged with a merge commit, keeps its worktree, and can be merged again', async () => {
  await withSessions(async ({ service, project, one }) => {
    commit(one, 'b.txt', 'b\n');
    commit(one, 'c.txt', 'c\n');
    assert.deepEqual(await service.getMergeState('s1'), {
      targetBranch: 'main', commitCount: 2, uncommittedFileCount: 0, projectUncommittedFileCount: 0, baseBranch: 'main',
    });

    assert.deepEqual(await service.mergeSession('s1', 'main'), { targetBranch: 'main', commitCount: 2 });
    assert.ok(existsSync(path.join(project, 'c.txt')));
    assert.equal(git(project, 'log', '-1', '--format=%s'), "Merge branch 'session/s1' into main");
    assert.equal(git(one, 'branch', '--show-current'), 'session/s1');
    assert.equal((await service.getMergeState('s1')).commitCount, 0);
    await assert.rejects(service.mergeSession('s1', 'main'), { code: 'SESSION_MERGE_NOTHING' });

    commit(one, 'd.txt', 'd\n');
    assert.equal((await service.mergeSession('s1', 'main')).commitCount, 1);
  });
});

test('a conflict is undone and names its files; merging the branch into the session first solves it', async () => {
  await withSessions(async ({ service, project, one }) => {
    commit(one, 'a.txt', 'theirs\n');
    commit(project, 'a.txt', 'ours\n');
    const before = git(project, 'rev-parse', 'HEAD');

    await assert.rejects(service.mergeSession('s1', 'main'), { code: 'SESSION_MERGE_CONFLICT', details: ['a.txt'] });
    assert.equal(git(project, 'rev-parse', 'HEAD'), before);
    assert.equal(git(project, 'status', '--porcelain'), '');

    git(one, 'merge', '-q', '-X', 'ours', '-m', 'resolve', 'main');
    await service.mergeSession('s1', 'main');
    assert.equal(git(project, 'show', 'HEAD:a.txt'), 'theirs');
  });
});

test('nothing is merged while work is running or not committed on either side', async () => {
  await withSessions(async ({ service, project, one, busy }) => {
    commit(one, 'b.txt', 'b\n');
    const before = git(project, 'rev-parse', 'HEAD');

    busy.add('s1');
    await assert.rejects(service.mergeSession('s1', 'main'), { code: 'SESSION_MERGE_BUSY' });
    busy.clear();

    writeFileSync(path.join(one, 'new.txt'), 'forgotten\n');
    await assert.rejects(service.mergeSession('s1', 'main'), { code: 'SESSION_MERGE_UNCOMMITTED' });
    git(one, 'clean', '-fq');

    writeFileSync(path.join(project, 'a.txt'), 'editing\n');
    await assert.rejects(service.mergeSession('s1', 'main'), { code: 'SESSION_MERGE_PROJECT_UNCOMMITTED' });
    git(project, 'checkout', '-q', 'a.txt');

    assert.equal(git(project, 'rev-parse', 'HEAD'), before);
  });
});

test('it merges only into the branch the user was shown', async () => {
  await withSessions(async ({ service, project, one }) => {
    commit(one, 'b.txt', 'b\n');
    git(project, 'switch', '-q', '-c', 'other');
    await assert.rejects(service.mergeSession('s1', 'main'), { code: 'SESSION_MERGE_TARGET_CHANGED' });
    const state = await service.getMergeState('s1');
    assert.deepEqual([state.targetBranch, state.baseBranch], ['other', 'main']);

    git(project, 'switch', '-q', '--detach');
    assert.equal((await service.getMergeState('s1')).targetBranch, null);
    await assert.rejects(service.mergeSession('s1', 'main'), { code: 'SESSION_MERGE_TARGET_DETACHED' });
  });
});

test("a merge the user has not finished is refused, and still there afterwards", async () => {
  await withSessions(async ({ service, project, one, two }) => {
    commit(one, 'b.txt', 'b\n');
    commit(two, 'a.txt', 'two\n');
    // Resolved to what was already there, so that no file counts as changed.
    git(project, 'merge', '-q', '--no-ff', '--no-commit', '-s', 'ours', 'session/s2');
    const mergeHead = git(project, 'rev-parse', 'MERGE_HEAD');
    await assert.rejects(service.mergeSession('s1', 'main'), { code: 'SESSION_MERGE_IN_PROGRESS' });
    assert.equal(git(project, 'rev-parse', 'MERGE_HEAD'), mergeHead);
  });
});

test('a hook that rejects the merge leaves the project as it was and is quoted', { skip: process.platform === 'win32' }, async () => {
  await withSessions(async ({ service, project, one }) => {
    commit(one, 'b.txt', 'b\n');
    const hook = path.join(project, '.git', 'hooks', 'commit-msg');
    await mkdir(path.dirname(hook), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho not today >&2\nexit 1\n', { mode: 0o755 });
    await assert.rejects(service.mergeSession('s1', 'main'), /not today/);
    assert.equal(git(project, 'status', '--porcelain'), '');
    assert.equal(existsSync(path.join(project, '.git', 'MERGE_HEAD')), false);
  });
});

test('two sessions merged at once both arrive, and a conflict in one does not undo the other', async () => {
  await withSessions(async ({ service, project, one, two }) => {
    commit(one, 'a.txt', 'one\n');
    commit(two, 'a.txt', 'two\n');
    const results = await Promise.allSettled([service.mergeSession('s1', 'main'), service.mergeSession('s2', 'main')]);
    assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected']);
    assert.equal(git(project, 'show', 'HEAD:a.txt'), 'one');
    assert.equal(git(project, 'status', '--porcelain'), '');
  });
});

test('sessions without a worktree, or with one that is gone, say so', async () => {
  await withSessions(async ({ service, project, one }) => {
    await assert.rejects(service.getMergeState('other'), { code: 'SESSION_WORKTREE_NOT_FOUND' });
    git(project, 'worktree', 'remove', one);
    await assert.rejects(service.getMergeState('s1'), { code: 'SESSION_WORKTREE_MISSING' });
  });
});
