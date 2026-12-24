import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { SessionMapSubagent } from '@/shared/types';

const POLL_MS = 5_000;

/**
 * The current subagents of a few sessions, which the stored map only learns
 * about minutes later. Pass Claude sessions only: no other provider reports
 * agents while they run.
 */
export function useLiveSubagents(sessionIds: string[]): ReadonlyMap<string, SessionMapSubagent[]> {
  // The last answer per session, kept after polling stops so finished agents do not vanish.
  const [subagents, setSubagents] = useState<ReadonlyMap<string, SessionMapSubagent[]>>(new Map());
  const key = [...sessionIds].sort().join(',');

  useEffect(() => {
    if (!key) {
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (!document.hidden) {
        const answers = await Promise.all(key.split(',').map(async (sessionId) => {
          try {
            const { data } = await readApiJson<{ data: { agents: SessionMapSubagent[] } }>(
              await api.providers.sessionAgentMap(sessionId),
            );
            return [[sessionId, data.agents.map(({ id, name, status, parentId }) => ({ id, name, status, parentId }))]] as const;
          } catch {
            // The stored list stands in; the next poll tries again.
            return [];
          }
        }));
        if (cancelled) {
          return;
        }
        setSubagents((previous) => {
          const next = new Map([...previous, ...answers.flat()]);
          return JSON.stringify([...next]) === JSON.stringify([...previous]) ? previous : next;
        });
      }
      timer = setTimeout(() => { void poll(); }, POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key]);

  return subagents;
}
