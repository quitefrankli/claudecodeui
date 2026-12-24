import { useCallback, useEffect, useMemo, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { Project, SessionWorkspace, SessionWorktree } from '@/shared/types';

type Lookup = { sessionId: string; failed: boolean; worktree: SessionWorktree | null };

const SETUP_POLL_MS = 2_000;

const isSameWorktree = (left: SessionWorktree | null, right: SessionWorktree | null) =>
  JSON.stringify(left) === JSON.stringify(right);

/**
 * Finds the folder the selected session works in: its own worktree, or the
 * project when it has none (and for a chat with no session yet).
 */
export function useSessionWorkspace(
  selectedProject: Project | null,
  selectedSessionId: string | null,
  routeSessionId: string | null,
): SessionWorkspace {
  // The last answer, stored with the session it is about: an answer for any
  // other session counts as "still loading" from the very first render.
  const [lookup, setLookup] = useState<Lookup | null>(null);
  // Bumped to ask again, after a failure or when worktrees may have changed.
  const [reloadKey, setReloadKey] = useState(0);

  // While the route names a session that is not selected yet, neither the
  // previous session's folder nor the project's is the right one.
  const isRouteResolved = !routeSessionId || routeSessionId === selectedSessionId;
  const sessionId = isRouteResolved ? selectedSessionId : null;

  useEffect(() => {
    if (!sessionId) {
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const load = async (wasSettingUp: boolean) => {
      let isSettingUp = wasSettingUp;
      try {
        const { data } = await readApiJson<{ data: { worktree: SessionWorktree | null } }>(
          await api.worktrees.forSession(sessionId),
        );
        if (cancelled) return;
        isSettingUp = Boolean(data.worktree?.isSettingUp);
        setLookup((previous) => (
          previous?.sessionId === sessionId && !previous.failed && isSameWorktree(previous.worktree, data.worktree)
            ? previous
            : { sessionId, failed: false, worktree: data.worktree }
        ));
      } catch {
        if (cancelled) return;
        // A failed repeat keeps the folder that is already known.
        setLookup((previous) => (
          previous?.sessionId === sessionId && !previous.failed
            ? previous
            : { sessionId, failed: true, worktree: null }
        ));
      }
      if (isSettingUp) {
        timer = setTimeout(() => { void load(true); }, SETUP_POLL_MS);
      }
    };

    void load(false);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sessionId, reloadKey]);

  const reload = useCallback(() => {
    setLookup((previous) => (previous?.failed ? null : previous));
    setReloadKey((key) => key + 1);
  }, []);

  const current = lookup && lookup.sessionId === sessionId ? lookup : null;
  const worktree = current?.worktree ?? null;
  const workspaceId = worktree?.workspaceId;
  const worktreePath = worktree?.path;

  // Built from the two values it depends on, so polling the setup state does
  // not hand the panels a new project and make them reload.
  const workspaceProject = useMemo(
    () => (selectedProject && workspaceId && worktreePath
      ? { ...selectedProject, projectId: workspaceId, path: worktreePath, fullPath: worktreePath }
      : selectedProject),
    [selectedProject, workspaceId, worktreePath],
  );

  let status: SessionWorkspace['status'] = 'loading';
  if (isRouteResolved && (!sessionId || current)) {
    status = current?.failed ? 'error' : 'ready';
  }

  return useMemo(() => ({
    status,
    project: status === 'ready' ? workspaceProject : null,
    worktree,
    reload,
  }), [reload, status, workspaceProject, worktree]);
}
