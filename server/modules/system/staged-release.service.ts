import path from 'node:path';

type StagedReleaseDependencies = {
  /** Folder of the running package: `<prefix>/lib/node_modules/@quitefrankli/claudecodeui`. */
  appRoot: string;
  /** Real path of the script this process was started with; the new version is started through the same one. */
  entryFile: string;
  installMode: 'git' | 'npm';
  isPlatform: boolean;
  /** Version of the running code. */
  runningVersion: string | null;
  /** Release package: a URL, or a file path (tests, private builds). */
  tarball: string;
  /** Whether this process can replace itself with a new one (Node 22.15+, not Windows). */
  canReplaceProcess: boolean;
  isWritable(directory: string): boolean;
  pathExists(filePath: string): boolean;
  readVersion(packageRoot: string): string;
  makeDirectory(directory: string): void;
  copyFile(from: string, to: string): void;
  rename(from: string, to: string): void;
  remove(directory: string): Promise<void>;
  /** Runs npm with these arguments; rejects with its error output when it fails. */
  runNpm(argumentsList: string[], onOutput: (text: string) => void): Promise<void>;
  /**
   * Starts the server at `entryFile` on a spare port with an empty home and
   * database under `scratchDirectory`, waits until it answers as `version`,
   * and stops it. Rejects when it does not come up.
   */
  testBoot(entryFile: string, scratchDirectory: string, version: string): Promise<void>;
};

/** The package folder npm creates for this fork, below a global prefix. */
const GLOBAL_PACKAGE_PATH = path.join('lib', 'node_modules', '@quitefrankli', 'claudecodeui');

/**
 * Installs a release next to the running one and puts it in place later.
 *
 * `npm install -g` over a running server replaces the files that server still
 * loads from: sessions started in between would run a mix of both versions, and
 * a failed install would leave none. So the release goes into a sibling folder,
 * is started once to prove that it works on this machine, and is swapped in by
 * two renames right before the restart. The siblings start with a dot, which
 * npm skips when it lists global packages.
 *
 * Used by the system module, and by the system tests with a fake file system.
 */
export function createStagedRelease(dependencies: StagedReleaseDependencies) {
  const { appRoot } = dependencies;
  const parent = path.dirname(appRoot);
  const stage = path.join(parent, '.claudecodeui-update');
  const previous = path.join(parent, '.claudecodeui-previous');
  const stagedRoot = path.join(stage, GLOBAL_PACKAGE_PATH);
  const relativeEntry = path.relative(appRoot, dependencies.entryFile);

  const removeLeftovers = async (): Promise<void> => {
    await Promise.all([dependencies.remove(stage), dependencies.remove(previous)]);
  };
  // A clean-up in progress, which a new stage must not run into.
  let cleanUp: Promise<void> = Promise.resolve();

  return {
    /** Whether this install can be updated this way; a git checkout or a system-wide install cannot. */
    isSupported(): boolean {
      return dependencies.installMode === 'npm'
        && !dependencies.isPlatform
        && dependencies.canReplaceProcess
        && appRoot.endsWith(path.sep + GLOBAL_PACKAGE_PATH)
        && !relativeEntry.startsWith('..')
        && dependencies.isWritable(parent);
    },

    /** Downloads, installs and test-starts the latest release, leaving the running one alone. */
    async stage(onOutput: (text: string) => void): Promise<string> {
      await cleanUp;
      await removeLeftovers();
      dependencies.makeDirectory(stage);
      try {
        await dependencies.runNpm(
          ['install', '-g', '--prefix', stage, '--no-audit', '--no-fund', '--loglevel=error', dependencies.tarball],
          onOutput,
        );
        const version = dependencies.readVersion(stagedRoot);
        if (version === dependencies.runningVersion) {
          throw new Error(`Version ${version} is already running.`);
        }
        const stagedEntry = path.join(stagedRoot, relativeEntry);
        if (!dependencies.pathExists(stagedEntry)) {
          throw new Error(`Version ${version} no longer has ${relativeEntry}. Run the installer instead.`);
        }
        // Settings some users keep in the package folder; npm would drop them.
        const settings = path.join(appRoot, '.env');
        if (dependencies.pathExists(settings)) {
          dependencies.copyFile(settings, path.join(stagedRoot, '.env'));
        }
        onOutput(`Checking that version ${version} starts...\n`);
        await dependencies.testBoot(stagedEntry, path.join(stage, 'check'), version);
        return version;
      } catch (error) {
        await dependencies.remove(stage);
        throw error;
      }
    },

    /** Puts the staged release in place. Throws with the running one still in place when it cannot. */
    swapIn(): void {
      dependencies.rename(appRoot, previous);
      try {
        dependencies.rename(stagedRoot, appRoot);
      } catch (error) {
        dependencies.rename(previous, appRoot);
        throw error;
      }
    },

    /** Deletes what an earlier update left: the replaced version, or a stage that was never used. */
    removeLeftovers(): Promise<void> {
      const removal = removeLeftovers();
      cleanUp = removal.catch(() => undefined);
      return removal;
    },
  };
}
