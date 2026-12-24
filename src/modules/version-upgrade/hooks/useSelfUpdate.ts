import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { APP_VERSION } from '@/shared/constants';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { isPageReloadHeld } from '@/shared/hooks/usePageReloadHold';
import { compareVersions } from '@/shared/hooks/useVersionCheck';
import type { SelfUpdateControls, SelfUpdateStatus } from '@/shared/types';

const POLL_MS = 3000;
/** Session-storage key naming the version this tab already reloaded for, so a stale cached page cannot loop. */
const RELOADED_FOR_KEY = 'cloudcli-reloaded-for-version';

/** Reloads the page once, as soon as nothing on it would be lost. Returns a cancel function. */
function reloadWhenSafe(version: string): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const attempt = () => {
    if (isPageReloadHeld()) {
      timer = setTimeout(attempt, 1000);
      return;
    }
    sessionStorage.setItem(RELOADED_FOR_KEY, version);
    window.location.reload();
  };
  attempt();
  return () => clearTimeout(timer);
}

/**
 * Follows the server's own update from any tab, and reloads the page when the
 * server comes back newer than the page. Used by the sidebar module, which
 * shows the progress in its footer and hands it to the update window.
 */
export function useSelfUpdate(): SelfUpdateControls {
  const { subscribe } = useWebSocket();
  // The server's last report; null until it answers. It decides whether the
  // update window offers the automatic update and what the footer says.
  const [status, setStatus] = useState<SelfUpdateStatus | null>(null);
  // Why the last request, or a restart that brought the old version back, failed.
  const [requestError, setRequestError] = useState<string | null>(null);
  // Set when a restart ended on the same version; the update window words it.
  const [cameBackUnchanged, setCameBackUnchanged] = useState(false);
  const phase = status?.phase ?? 'idle';
  const isActive = phase === 'installing' || phase === 'waiting' || phase === 'restarting';
  const wasActiveRef = useRef(false);
  const cancelReloadRef = useRef<(() => void) | null>(null);

  const request = useCallback(async (send: () => Promise<Response>) => {
    try {
      const response = await send();
      const { data } = await readApiJson<{ data: SelfUpdateStatus }>(response);
      setStatus(data);
      setRequestError(null);
    } catch (error) {
      setRequestError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  // A failed poll means the server is restarting or unreachable; the last
  // report stays until it answers again.
  const refresh = useCallback(async () => {
    try {
      const { data } = await readApiJson<{ data: SelfUpdateStatus }>(await api.system.selfUpdate());
      setStatus(data);
    } catch {
      // See above.
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!isActive) {
      return undefined;
    }
    const interval = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(interval);
  }, [isActive, refresh]);

  const checkServerVersion = useCallback(async () => {
    try {
      const { version } = await (await fetch('/health')).json() as { version?: string };
      if (!version) {
        return;
      }
      if (compareVersions(version, APP_VERSION) > 0) {
        if (sessionStorage.getItem(RELOADED_FOR_KEY) !== version) {
          cancelReloadRef.current?.();
          cancelReloadRef.current = reloadWhenSafe(version);
        }
      } else if (wasActiveRef.current) {
        setCameBackUnchanged(true);
      }
    } catch {
      // Gone again; the next reconnect checks once more.
    }
  }, []);

  // The new server knows nothing of the update that started it, so "active,
  // then idle" is how this page learns that the restart is over.
  useEffect(() => {
    if (wasActiveRef.current && phase === 'idle') {
      void checkServerVersion().finally(() => {
        wasActiveRef.current = false;
      });
    } else {
      wasActiveRef.current = isActive;
    }
  }, [checkServerVersion, isActive, phase]);

  // Tabs that were not following the update notice it on reconnecting.
  useEffect(() => subscribe((event) => {
    if (event.kind === 'websocket_reconnected') {
      void refresh();
      void checkServerVersion();
    }
  }), [checkServerVersion, refresh, subscribe]);

  useEffect(() => () => cancelReloadRef.current?.(), []);

  const start = useCallback(() => {
    setCameBackUnchanged(false);
    return request(() => api.system.startSelfUpdate());
  }, [request]);
  const restartNow = useCallback(() => request(() => api.system.restartIntoUpdate()), [request]);

  return { status, isActive, requestError, cameBackUnchanged, start, restartNow };
}
