import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { createStagedRelease } from '../staged-release.service.js';

type Dependencies = Parameters<typeof createStagedRelease>[0];

const PACKAGE_PATH = 'lib/node_modules/@quitefrankli/claudecodeui';

function writePackage(root: string, version: string): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }));
  fs.writeFileSync(path.join(root, 'cli.js'), '');
}

/** An installed 1.0.0 in a temporary prefix, with npm and the test start faked. */
function createInstall(context: TestContext, overrides: Partial<Dependencies> = {}) {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'staged-release-'));
  context.after(() => fs.rmSync(prefix, { recursive: true, force: true }));
  const appRoot = path.join(prefix, PACKAGE_PATH);
  writePackage(appRoot, '1.0.0');
  const readVersion = (root: string) =>
    (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;
  const release = createStagedRelease({
    appRoot,
    entryFile: path.join(appRoot, 'cli.js'),
    installMode: 'npm',
    isPlatform: false,
    runningVersion: '1.0.0',
    tarball: 'release.tgz',
    canReplaceProcess: true,
    isWritable: () => true,
    pathExists: fs.existsSync,
    readVersion,
    makeDirectory: (directory) => {
      fs.mkdirSync(directory, { recursive: true });
    },
    copyFile: fs.copyFileSync,
    rename: fs.renameSync,
    remove: (directory) => fs.promises.rm(directory, { recursive: true, force: true }),
    runNpm: async (argumentsList) => {
      writePackage(path.join(argumentsList[argumentsList.indexOf('--prefix') + 1], PACKAGE_PATH), '2.0.0');
    },
    testBoot: async () => undefined,
    ...overrides,
  });
  return { release, appRoot, siblings: () => fs.readdirSync(path.dirname(appRoot)), version: () => readVersion(appRoot) };
}

test('a release is installed beside the running one and swapped in on request', async (context) => {
  const { release, appRoot, siblings, version } = createInstall(context);
  fs.writeFileSync(path.join(appRoot, '.env'), 'HOST=127.0.0.1');

  assert.equal(await release.stage(() => undefined), '2.0.0');
  assert.equal(version(), '1.0.0');

  release.swapIn();
  assert.equal(version(), '2.0.0');
  assert.equal(fs.readFileSync(path.join(appRoot, '.env'), 'utf8'), 'HOST=127.0.0.1');

  await release.removeLeftovers();
  assert.deepEqual(siblings(), ['claudecodeui']);
});

test('a release that does not start, or is already running, is discarded', async (context) => {
  const broken = createInstall(context, {
    testBoot: async () => {
      throw new Error('did not start');
    },
  });
  await assert.rejects(broken.release.stage(() => undefined), /did not start/);
  assert.equal(broken.version(), '1.0.0');
  assert.deepEqual(broken.siblings(), ['claudecodeui']);

  const same = createInstall(context, { runningVersion: '2.0.0' });
  await assert.rejects(same.release.stage(() => undefined), /already running/);
  assert.deepEqual(same.siblings(), ['claudecodeui']);
});

test('a swap that fails half-way leaves the running version in place', async (context) => {
  const { release, version } = createInstall(context, {
    rename: (from, to) => {
      if (from.includes('.claudecodeui-update')) {
        throw new Error('rename failed');
      }
      fs.renameSync(from, to);
    },
  });
  await release.stage(() => undefined);
  assert.throws(() => release.swapIn(), /rename failed/);
  assert.equal(version(), '1.0.0');
});

test('only a global npm install the user can write to is supported', (context) => {
  assert.equal(createInstall(context).release.isSupported(), true);
  assert.equal(createInstall(context, { installMode: 'git' }).release.isSupported(), false);
  assert.equal(createInstall(context, { isPlatform: true }).release.isSupported(), false);
  assert.equal(createInstall(context, { isWritable: () => false }).release.isSupported(), false);
  assert.equal(createInstall(context, { canReplaceProcess: false }).release.isSupported(), false);
  assert.equal(createInstall(context, { appRoot: '/srv/claudecodeui' }).release.isSupported(), false);
});
