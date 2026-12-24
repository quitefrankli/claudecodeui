import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

/** Every process below `rootPid`, from one `ps` listing. */
function listDescendants(rootPid: number): number[] {
  const childrenOf = new Map<number, number[]>();
  for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).split('\n')) {
    const [pid, parentPid] = line.trim().split(/\s+/).map(Number);
    if (pid && parentPid) {
      childrenOf.set(parentPid, [...(childrenOf.get(parentPid) ?? []), pid]);
    }
  }
  const found: number[] = [];
  const pending = [rootPid];
  while (pending.length > 0) {
    const children = childrenOf.get(pending.pop()!) ?? [];
    found.push(...children);
    pending.push(...children);
  }
  return found;
}

function signal(pid: number, name: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, name);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stops everything this process started. The replacement keeps our pid, so
 * children left running would become its own without it knowing them: an agent
 * could go on working unseen, and its session could be resumed a second time.
 */
async function stopDescendants(): Promise<void> {
  let descendants: number[];
  try {
    descendants = listDescendants(process.pid);
  } catch (error) {
    console.warn('[Update] Could not list child processes:', error instanceof Error ? error.message : error);
    return;
  }
  let alive = descendants.filter((pid) => signal(pid, 'SIGTERM'));
  for (let waited = 0; alive.length > 0 && waited < 3000; waited += 100) {
    await delay(100);
    alive = alive.filter((pid) => signal(pid, 0));
  }
  alive.forEach((pid) => signal(pid, 'SIGKILL'));
}

/** Whether `replaceProcess` works here: Node 22.15 or later, and not Windows. */
export function canReplaceProcess(): boolean {
  return process.platform !== 'win32' && typeof process.execve === 'function';
}

/**
 * Replaces this process with a fresh start of the same command line. The pid,
 * terminal and log output stay, so it works alike under systemd (whatever its
 * Restart= says), in a container and in a plain terminal. `beforeStart` runs at
 * the last moment, once nothing started by this process is left.
 *
 * Used by the system module to restart into an installed update.
 */
export async function replaceProcess(beforeStart: () => void): Promise<never> {
  await stopDescendants();
  try {
    beforeStart();
  } catch (error) {
    // The old version is still in place, and is what starts again.
    console.error('[Update] Could not put the new version in place:', error);
  }
  return process.execve!(
    process.execPath,
    [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
    process.env,
  );
}
