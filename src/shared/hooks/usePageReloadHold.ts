import { useEffect } from 'react';

const holds = new Set<symbol>();

/**
 * Keeps the page from reloading itself after a server update while `isHeld`.
 * Used by the chat composer (picked files) and the code editor (unsaved
 * edits), which a reload would lose; typed messages are saved as drafts.
 */
export function usePageReloadHold(isHeld: boolean): void {
  useEffect(() => {
    if (!isHeld) {
      return undefined;
    }
    const hold = Symbol('page-reload-hold');
    holds.add(hold);
    return () => {
      holds.delete(hold);
    };
  }, [isHeld]);
}

/** Whether a reload would lose something; read by the version-upgrade module before it reloads the page. */
export function isPageReloadHeld(): boolean {
  return holds.size > 0;
}
