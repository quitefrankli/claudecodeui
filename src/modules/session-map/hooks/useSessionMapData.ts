import { useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { SessionMapData } from '@/shared/types';

const POLL_MS = 15_000;
// A running session can stop on a question at any moment.
const BUSY_POLL_MS = 4_000;
const INDEXING_POLL_MS = 2_000;

/** Loads the map and keeps it current, faster while sessions run or their transcripts are still being read. */
export function useSessionMapData(isAnyBusy: boolean): { data: SessionMapData | null; hasFailed: boolean } {
  // The last map received; kept through failed polls so the map never blanks.
  const [data, setData] = useState<SessionMapData | null>(null);
  // Whether the latest request failed, shown only while there is no map at all.
  const [hasFailed, setHasFailed] = useState(false);
  const lastTextRef = useRef('');

  useEffect(() => {
    const idleDelay = isAnyBusy ? BUSY_POLL_MS : POLL_MS;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      let delay = idleDelay;
      if (!document.hidden) {
        try {
          const { data: next } = await readApiJson<{ data: SessionMapData }>(await api.sessionMap());
          if (cancelled) {
            return;
          }
          // Same content, same object: nothing downstream has to run again.
          const text = JSON.stringify(next);
          if (text !== lastTextRef.current) {
            lastTextRef.current = text;
            setData(next);
          }
          setHasFailed(false);
          delay = next.indexing.pending > 0 ? INDEXING_POLL_MS : idleDelay;
        } catch {
          if (cancelled) {
            return;
          }
          setHasFailed(true);
        }
      }
      timer = setTimeout(() => { void poll(); }, delay);
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isAnyBusy]);

  return { data, hasFailed };
}
