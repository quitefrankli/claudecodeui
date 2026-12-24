import { spawn } from 'node:child_process';

const SETUP_TIMEOUT_MS = 10 * 60 * 1000;
const KEPT_OUTPUT_LENGTH = 2_000;

/**
 * Runs a project's setup command in a new worktree. Rejects with the end of
 * its output when it fails or takes longer than `timeoutMs`.
 *
 * Used by the worktrees module to prepare a session's worktree.
 */
export function runSetupCommand(command: string, cwd: string, timeoutMs = SETUP_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    // The server's own mode would make package managers skip dev dependencies.
    const { NODE_ENV: _mode, ...env } = process.env;
    // Its own process group, so that a timeout also ends what the shell started.
    const hasGroup = process.platform !== 'win32';
    const child = spawn(command, { cwd, env, shell: true, detached: hasGroup, stdio: ['ignore', 'pipe', 'pipe'] });

    let output = '';
    const keep = (data: Buffer) => {
      output = (output + data.toString()).slice(-KEPT_OUTPUT_LENGTH);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);

    let hasTimedOut = false;
    const timer = setTimeout(() => {
      hasTimedOut = true;
      try {
        if (hasGroup && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // Already gone.
      }
    }, timeoutMs);

    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // `exit`, not `close`: a service the command left running keeps its output open.
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      const reason = hasTimedOut
        ? `stopped after ${Math.round(timeoutMs / 60_000)} minutes`
        : `failed with exit code ${code}`;
      reject(new Error(`"${command}" ${reason}.\n${output.trim()}`.trim()));
    });
  });
}
