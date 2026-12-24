import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import type { SessionBranch } from '@/shared/types';

/** How often the graph is read again while a session on it is working. */
const BUSY_REFRESH_MS = 15_000;

/**
 * Used by GitPanel to load the sessions on the commit graph, and the commits
 * with them, so that both show the same moment. Reads them again when one of
 * the sessions starts or stops working, and regularly in between.
 */
export function useSessionBranches({ isActive, projectId, refreshCommits }: {
  isActive: boolean;
  projectId: string | null;
  refreshCommits: () => Promise<void>;
}): { sessionBranches: SessionBranch[]; refreshHistory: () => void } {
  const busySessionIds = useBusySessionIdSet();
  // The sessions last received; kept through a failed request, as the commits are.
  const [loaded, setLoaded] = useState<{ projectId: string | null; sessions: SessionBranch[] }>({ projectId, sessions: [] });
  const latestRequestRef = useRef(0);
  const sessionBranches = loaded.projectId === projectId ? loaded.sessions : [];
  const busyKey = sessionBranches.filter(({ sessionId }) => busySessionIds.has(sessionId))
    .map(({ sessionId }) => sessionId).sort().join();

  const refreshHistory = useCallback(() => {
    void refreshCommits();
    if (!projectId) {
      return;
    }
    latestRequestRef.current += 1;
    const request = latestRequestRef.current;
    void (async () => {
      try {
        const { data } = await readApiJson<{ data: { sessions: SessionBranch[] } }>(
          await api.worktrees.sessionBranches(projectId),
        );
        if (latestRequestRef.current === request) {
          setLoaded({ projectId, sessions: data.sessions });
        }
      } catch (error) {
        // The commits are still worth showing without them.
        console.error('Error fetching the sessions of the commit graph:', error);
      }
    })();
  }, [projectId, refreshCommits]);

  useEffect(() => {
    if (!isActive) {
      return;
    }
    refreshHistory();
    if (!busyKey) {
      return;
    }
    const timer = setInterval(() => {
      if (!document.hidden) {
        refreshHistory();
      }
    }, BUSY_REFRESH_MS);
    return () => clearInterval(timer);
  }, [busyKey, isActive, refreshHistory]);

  return { sessionBranches, refreshHistory };
}
