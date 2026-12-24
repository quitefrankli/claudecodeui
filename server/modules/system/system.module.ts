import { spawn as spawnChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import spawn from 'cross-spawn';
import type { Router } from 'express';

import { appConfigDb } from '@/modules/database/index.js';
import type { LiveWork } from '@/shared/types.js';
import { IS_PLATFORM } from '@/shared/utils.js';

import { createKeepAwakeService } from './keep-awake.service.js';
import { canReplaceProcess, replaceProcess } from './process-replacement.js';
import { createSelfUpdateService } from './self-update.service.js';
import { createStagedRelease } from './staged-release.service.js';
import { createSystemRouter } from './system.routes.js';
import { createSystemUpdateService } from './system.service.js';

type SystemModuleOptions = {
  appRoot: string;
  installMode: 'git' | 'npm';
  isPlatform: boolean;
  runningVersion: string | null;
  /** What a restart would interrupt. Passed in, as the modules that know it import this one. */
  getLiveWork(): LiveWork;
  /** Stops taking connections and shuts down everything the server runs, before an update restarts it. */
  prepareRestart(): Promise<void>;
};

/** `CLOUDCLI_FORK_TARBALL` installs another build, as it does for install.sh. */
const RELEASE_TARBALL = process.env.CLOUDCLI_FORK_TARBALL
  || 'https://github.com/quitefrankli/claudecodeui/releases/latest/download/claudecodeui-fork.tgz';

/** How long a new version may take to answer when it is test-started. */
const TEST_BOOT_TIMEOUT_MS = 60_000;

/** How long this version must have run before the one it replaced is deleted. */
const KEEP_PREVIOUS_MS = 60_000;

function runShellCommand(
  command: string,
  workingDirectory: string,
  environment: NodeJS.ProcessEnv,
  onOutput: (output: string) => void,
  onErrorOutput: (errorOutput: string) => void,
): Promise<{ exitCode: number | null; output: string; errorOutput: string }> {
  return new Promise((resolve, reject) => {
    const childProcess = spawn('sh', ['-c', command], {
      cwd: workingDirectory,
      env: environment,
    });
    let output = '';
    let errorOutput = '';

    childProcess.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      output += text;
      onOutput(text);
    });
    childProcess.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      errorOutput += text;
      onErrorOutput(text);
    });
    childProcess.once('error', reject);
    childProcess.once('close', (exitCode) => {
      resolve({ exitCode, output, errorOutput });
    });
  });
}

/** Runs npm with the Node this server runs on, so native modules are built for it. */
function runNpm(argumentsList: string[], onOutput: (text: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const npm = spawn('npm', argumentsList, {
      cwd: os.homedir(),
      env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let errorOutput = '';
    npm.stdout?.on('data', (data: Buffer) => onOutput(data.toString()));
    npm.stderr?.on('data', (data: Buffer) => {
      errorOutput += data.toString();
      onOutput(data.toString());
    });
    npm.once('error', reject);
    npm.once('close', (exitCode) => {
      if (exitCode === 0) {
        resolve();
      } else {
        reject(new Error(errorOutput.trim() || `npm stopped with exit code ${exitCode}`));
      }
    });
  });
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

/** Starts another version's server on an empty home, waits for its /health, and stops it. */
async function testBoot(entryFile: string, scratchDirectory: string, version: string): Promise<void> {
  fs.mkdirSync(scratchDirectory, { recursive: true });
  const port = await findFreePort();
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: scratchDirectory,
    DATABASE_PATH: path.join(scratchDirectory, 'auth.db'),
    SERVER_PORT: String(port),
    HOST: '127.0.0.1',
  };
  // These would lead it from the empty home back to the user's own sessions.
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) {
    delete environment[name];
  }
  const server = spawnChildProcess(process.execPath, [entryFile], {
    cwd: scratchDirectory,
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const keepOutput = (data: Buffer) => {
    output = (output + data.toString()).slice(-2000);
  };
  server.stdout.on('data', keepOutput);
  server.stderr.on('data', keepOutput);
  const exited = new Promise<void>((resolve) => {
    server.once('close', () => resolve());
    server.once('error', (error) => {
      output += error.message;
      resolve();
    });
  });
  let hasExited = false;
  void exited.then(() => {
    hasExited = true;
  });

  try {
    const deadline = Date.now() + TEST_BOOT_TIMEOUT_MS;
    while (!hasExited && Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
        if ((await response.json() as { version?: string }).version === version) {
          return;
        }
      } catch {
        // Not listening yet.
      }
      await delay(250);
    }
    throw new Error(`Version ${version} did not start, so it was not installed:\n${output.trim()}`);
  } finally {
    server.kill('SIGTERM');
    await Promise.race([exited, delay(5000)]);
    server.kill('SIGKILL');
  }
}

/** Real path of the script this process runs; a global command is a link to it. */
function resolveEntryFile(): string {
  try {
    return fs.realpathSync(process.argv[1] ?? '');
  } catch {
    return '';
  }
}

/** app_config key holding the keep-awake setting as `{ "enabled": boolean }`. */
const KEEP_AWAKE_SETTINGS_KEY = 'keep_awake_settings';

function readKeepAwakeEnabled(): boolean {
  const raw = appConfigDb.get(KEEP_AWAKE_SETTINGS_KEY);
  if (!raw) {
    return false;
  }

  try {
    return (JSON.parse(raw) as { enabled?: unknown }).enabled === true;
  } catch {
    return false;
  }
}

/** Whether an executable named `command` is on this process's PATH. */
function isCommandOnPath(command: string): boolean {
  return (process.env.PATH ?? '').split(path.delimiter).some((directory) => {
    if (!directory) {
      return false;
    }
    try {
      fs.accessSync(path.join(directory, command), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * Keeps this computer out of idle sleep while agents work, when the user opted in.
 *
 * Used by the providers module's runtime service, which holds it for the length
 * of every provider run, and by the server entrypoint, which loads the saved
 * setting at startup and releases the hold on shutdown. The system tests also
 * drive it on Linux to check these real adapters against real processes.
 */
export const keepAwakeService = createKeepAwakeService({
  platform: process.platform,
  serverPid: process.pid,
  isPlatform: IS_PLATFORM,
  // Microsoft's WSL kernels name themselves in their release ("...-Microsoft" on
  // WSL 1, "...-microsoft-standard-WSL2" on WSL 2), even under services that do
  // not get WSL's environment variables.
  isWsl: () => /microsoft/i.test(os.release()),
  commandExists: isCommandOnPath,
  spawnProcess: (command, args, options) => spawnChildProcess(command, args, options),
  killProcessGroup: (pid) => {
    process.kill(-pid, 'SIGTERM');
  },
  readEnabled: readKeepAwakeEnabled,
  writeEnabled: (enabled) => appConfigDb.set(KEEP_AWAKE_SETTINGS_KEY, JSON.stringify({ enabled })),
  logInfo: (message) => console.log(message),
  logWarn: (message) => console.warn(message),
});

/**
 * Builds the authenticated system router for the server entrypoint using the
 * installation details it already resolves for health and startup metadata.
 */
export function createSystemModule(options: SystemModuleOptions): Router {
  const systemUpdateService = createSystemUpdateService({
    ...options,
    homeDirectory: os.homedir(),
    environment: process.env,
    runShellCommand,
    logInfo: (message, detail) => console.log(message, detail ?? ''),
    logError: (message, detail) => console.error(message, detail ?? ''),
  });

  const stagedRelease = createStagedRelease({
    ...options,
    entryFile: resolveEntryFile(),
    tarball: RELEASE_TARBALL,
    canReplaceProcess: canReplaceProcess(),
    isWritable: (directory) => {
      try {
        fs.accessSync(directory, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    pathExists: (filePath) => fs.existsSync(filePath),
    readVersion: (packageRoot) =>
      (JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { version: string }).version,
    makeDirectory: (directory) => {
      fs.mkdirSync(directory, { recursive: true });
    },
    copyFile: (from, to) => fs.copyFileSync(from, to),
    rename: (from, to) => fs.renameSync(from, to),
    remove: (directory) => fs.promises.rm(directory, { recursive: true, force: true }),
    runNpm,
    testBoot,
  });

  const selfUpdateService = createSelfUpdateService({
    isSupported: () => stagedRelease.isSupported(),
    stage: (onOutput) => stagedRelease.stage(onOutput),
    getLiveWork: options.getLiveWork,
    restart: async () => {
      await options.prepareRestart();
      await replaceProcess(() => stagedRelease.swapIn());
    },
    wait: (milliseconds) => delay(milliseconds),
    logInfo: (message) => console.log(message),
    logError: (message) => console.error(message),
  });

  if (stagedRelease.isSupported()) {
    setTimeout(() => {
      // Not under an update that is already installing or waiting.
      if (selfUpdateService.getStatus().phase === 'idle') {
        stagedRelease.removeLeftovers().catch((error: unknown) => {
          console.warn('[Update] Could not remove files of an earlier update:', error);
        });
      }
    }, KEEP_PREVIOUS_MS).unref();
  }

  return createSystemRouter(systemUpdateService, keepAwakeService, selfUpdateService);
}
