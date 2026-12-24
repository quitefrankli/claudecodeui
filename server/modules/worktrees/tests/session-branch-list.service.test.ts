import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb, sessionWorktreesDb } from '@/modules/database/index.js';
import { createSessionBranchListService } from '@/modules/worktrees/services/session-branch-list.service.js';
import { runGitCommand } from '@/modules/worktrees/services/worktree-git.service.js';

/** Where sessions stand in the commit graph, read from real repositories. */
const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function commit(cwd: string, name: string): Promise<string> {
  await writeFile(path.join(cwd, name), name);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', name);
  return git(cwd, 'rev-parse', 'HEAD');
}

type Context = {
  root: string;
  project: string;
  base: string;
  /** Adds a session with a worktree of its own. */
  addSession(id: string): string;
  list(projectPath?: string): ReturnType<ReturnType<typeof createSessionBranchListService>['listSessionBranches']>;
};

async function withRepository(runTest: (context: Context) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'session-branch-list-')));
  const project = path.join(root, 'app');
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  try {
    await initializeDatabase();
    await mkdir(project);
    git(project, 'init', '-q', '-b', 'main');
    const base = await commit(project, 'base');
    projectsDb.createProjectPath(project);
    const service = createSessionBranchListService({
      runGit: runGitCommand, listSessions: () => sessionWorktreesDb.listSessions(),
    });
    await runTest({
      root,
      project,
      base,
      addSession(id) {
        const worktree = path.join(root, 'app-worktrees', id);
        git(project, 'worktree', 'add', '-q', '-b', `session/${id}`, worktree);
        sessionWorktreesDb.register({
          worktree_path: worktree, project_path: project, branch: `session/${id}`, base_branch: 'main', base_commit: base,
        });
        sessionsDb.createAppSession(id, 'claude', project, `Title ${id}`, true, worktree);
        return worktree;
      },
      list: (projectPath = project) => service.listSessionBranches(projectPath),
    });
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(root, { recursive: true, force: true });
  }
}

test('a session is on its commit, with what it made and what is left to merge', async () => {
  await withRepository(async ({ project, base, addSession, list }) => {
    const worktree = addSession('s1');
    assert.deepEqual(await list(), [{
      sessionId: 's1', title: 'Title s1', provider: 'claude',
      head: base, commits: [], unmergedCommitCount: 0, uncommittedFileCount: 0,
    }]);

    const first = await commit(worktree, 'one');
    const second = await commit(worktree, 'two');
    await writeFile(path.join(worktree, 'draft'), 'draft');
    const [session] = await list();
    assert.deepEqual([session.head, session.commits], [second, [second, first]]);
    assert.deepEqual([session.unmergedCommitCount, session.uncommittedFileCount], [2, 1]);

    git(project, 'merge', '-q', '--no-ff', '-m', 'merge', 'session/s1');
    const [merged] = await list();
    assert.deepEqual([merged.commits, merged.unmergedCommitCount], [[second, first], 0], 'still its commits once merged');
  });
});

test('commits of the project do not become the session\'s by a merge or a rebase', async () => {
  await withRepository(async ({ project, addSession, list }) => {
    const merging = addSession('merging');
    const rebasing = addSession('rebasing');
    const own = await commit(merging, 'own');
    await commit(rebasing, 'moved');
    await commit(project, 'main work');
    git(merging, 'merge', '-q', '-m', 'update', 'main');
    git(rebasing, 'rebase', '-q', 'main');

    const byId = new Map((await list()).map((session) => [session.sessionId, session]));
    assert.deepEqual(byId.get('merging')?.commits, [git(merging, 'rev-parse', 'HEAD'), own]);
    assert.deepEqual(byId.get('rebasing')?.commits, [git(rebasing, 'rev-parse', 'HEAD')]);
  });
});

test('forks are listed too; archived sessions, lost worktrees and other repositories are not', async () => {
  await withRepository(async ({ root, project, addSession, list }) => {
    const worktree = addSession('kept');
    sessionsDb.createAppSession('fork', 'claude', project, 'Fork', true, worktree);
    addSession('archived');
    sessionsDb.updateSessionIsArchived('archived', true);
    await rm(addSession('lost'), { recursive: true });

    const ids = async (folder?: string) => (await list(folder)).map(({ sessionId }) => sessionId).sort();
    assert.deepEqual(await ids(), ['fork', 'kept']);
    assert.deepEqual(await ids(worktree), ['fork', 'kept'], 'the same from inside a worktree');

    const other = path.join(root, 'other');
    await mkdir(other);
    git(other, 'init', '-q');
    await commit(other, 'first');
    assert.deepEqual(await ids(other), []);
  });
});
