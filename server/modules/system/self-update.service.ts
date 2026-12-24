import type { LiveWork } from '@/shared/types.js';

type SelfUpdatePhase = 'idle' | 'installing' | 'waiting' | 'restarting' | 'failed';

type SelfUpdateDependencies = {
  isSupported(): boolean;
  /** Installs the latest release beside the running one and returns its version. */
  stage(onOutput: (text: string) => void): Promise<string>;
  getLiveWork(): LiveWork;
  /** Swaps the staged release in and replaces this process. Only returns by throwing. */
  restart(): Promise<void>;
  /** Resolves after the given time; tests resolve it themselves. */
  wait(milliseconds: number): Promise<void>;
  logInfo(message: string): void;
  logError(message: string): void;
};

/** How often live work is looked at while an installed update waits for it. */
const POLL_MS = 2000;
/**
 * Polls in a row that must find nothing live. A finished turn is often followed
 * at once by a queued message or the user's next one.
 */
const QUIET_POLLS = 5;

/**
 * Runs one update from the button to the restart: install in the background,
 * wait until no session or terminal is in use, restart. Agents are children of
 * the server process and cannot outlive it, so waiting is what keeps them safe.
 *
 * Used by the system module, and by the system tests with fakes.
 */
export function createSelfUpdateService(dependencies: SelfUpdateDependencies) {
  let phase: SelfUpdatePhase = 'idle';
  let version: string | null = null;
  let output = '';
  let error: string | null = null;
  // Set by restartNow(): the user chose not to wait.
  let skipWait = false;

  const run = async (): Promise<void> => {
    try {
      version = await dependencies.stage((text) => {
        output += text;
      });
      phase = 'waiting';
      dependencies.logInfo(`[Update] ${version} is installed; restarting once nothing is running`);

      let quietPolls = 0;
      while (!skipWait && quietPolls < QUIET_POLLS) {
        const live = dependencies.getLiveWork();
        quietPolls = live.sessions + live.terminals > 0 ? 0 : quietPolls + 1;
        if (quietPolls < QUIET_POLLS) {
          await dependencies.wait(POLL_MS);
        }
      }

      phase = 'restarting';
      dependencies.logInfo(`[Update] Restarting into ${version}`);
      await dependencies.restart();
    } catch (caught) {
      phase = 'failed';
      error = caught instanceof Error ? caught.message : String(caught);
      dependencies.logError(`[Update] ${error}`);
    }
  };

  const getStatus = () => ({
    supported: dependencies.isSupported(),
    phase,
    version,
    output,
    error,
    live: dependencies.getLiveWork(),
  });

  return {
    getStatus,

    /** Starts an update, or reports the one already under way. */
    start() {
      if (phase === 'idle' || phase === 'failed') {
        phase = 'installing';
        version = null;
        output = '';
        error = null;
        skipWait = false;
        void run();
      }
      return getStatus();
    },

    /** Restarts into the installed update without waiting; false when none is waiting. */
    restartNow(): boolean {
      if (phase !== 'waiting') {
        return false;
      }
      skipWait = true;
      return true;
    },
  };
}
