import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useLiveSubagents } from '@/modules/session-map/hooks/useLiveSubagents';
import { useSessionMapData } from '@/modules/session-map/hooks/useSessionMapData';
import { SessionMapGraph } from '@/modules/session-map/SessionMapGraph';
import { SessionMapToolbar } from '@/modules/session-map/SessionMapToolbar';
import { assignProjectColors, filterSessions, getProjectKey, getSessionStatus, matchesQuery } from '@/modules/session-map/utils/sessionMapGraph';
import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import { useOldSessionDays } from '@/shared/hooks/useOldSessionDays';
import type { SessionMapPulls, SessionMapSession, SessionMapStatus } from '@/shared/types';
import { isOldSession } from '@/shared/utils';

type SessionMapProps = {
  selectedSessionId: string | null;
  attentionSessionIds: ReadonlySet<string>;
  onOpenSession: (sessionId: string) => void;
};

const PULLS_KEY = 'sessionMap.pulls';
const DEFAULT_PULLS: SessionMapPulls = { project: 1, topic: 1, files: 1, time: 1 };

function readPulls(): SessionMapPulls {
  try {
    const stored = JSON.parse(localStorage.getItem(PULLS_KEY) ?? '{}') as Partial<Record<string, unknown>>;
    const read = (kind: keyof SessionMapPulls) => {
      const value = stored[kind];
      return typeof value === 'number' && value >= 0 && value <= 2 ? value : DEFAULT_PULLS[kind];
    };
    return { project: read('project'), topic: read('topic'), files: read('files'), time: read('time') };
  } catch {
    return DEFAULT_PULLS;
  }
}

/** Lazy-loaded by the project-workspace module as its Map tab: every session, how they relate, and what each is doing now. */
export function SessionMap({ selectedSessionId, attentionSessionIds, onOpenSession }: SessionMapProps) {
  const { t } = useTranslation();
  const busySessionIds = useBusySessionIdSet();
  const { data, hasFailed } = useSessionMapData(busySessionIds.size > 0);
  // What the search field holds; it highlights rather than hides, to keep the surroundings visible.
  const [query, setQuery] = useState('');
  // The one project shown, or empty for all.
  const [projectKey, setProjectKey] = useState('');
  // The oldest activity shown, or null for all the map has; it leaves old sessions out.
  const [maxAgeDays, setMaxAgeDays] = useState<number | null>(null);
  // The states shown, toggled with the legend buttons.
  const [statuses, setStatuses] = useState<ReadonlySet<SessionMapStatus>>(new Set(['waiting', 'unseen', 'running', 'idle']));
  // The slider values, remembered per browser like the layout they produce.
  const [pulls, setPulls] = useState(readPulls);
  // Sessions whose subagents are drawn as child nodes, toggled with their badge.
  const [expandedSessionIds, setExpandedSessionIds] = useState<ReadonlySet<string>>(new Set());

  const getStatus = useCallback(
    (session: SessionMapSession) => getSessionStatus(session, attentionSessionIds, busySessionIds),
    [attentionSessionIds, busySessionIds],
  );

  const oldSessionDays = useOldSessionDays();
  // Old sessions are left to the sidebar, unless something is going on in them.
  const recentNodes = useMemo(
    () => (data?.nodes ?? []).filter((session) =>
      getStatus(session) !== 'idle' || !isOldSession(session.lastActivity ?? session.createdAt, Date.now(), oldSessionDays)),
    [data, getStatus, oldSessionDays],
  );

  const liveSubagents = useLiveSubagents(recentNodes
    .filter(({ id, provider }) => provider === 'claude' && (busySessionIds.has(id) || expandedSessionIds.has(id)))
    .map(({ id }) => id));
  const subagents = useMemo(
    () => new Map((data?.nodes ?? []).map((session) => [session.id, liveSubagents.get(session.id) ?? session.subagents])),
    [data, liveSubagents],
  );

  const sessions = useMemo(
    () => filterSessions(recentNodes, { projectKey, statuses, maxAgeDays }, getStatus, Date.now()),
    [recentNodes, projectKey, statuses, maxAgeDays, getStatus],
  );
  const projects = useMemo(() => [...new Map(recentNodes.map((session) => [getProjectKey(session), session.projectName]))]
    .map(([key, name]) => ({ key, name }))
    .sort((a, b) => a.name.localeCompare(b.name)), [recentNodes]);
  const projectColors = useMemo(() => assignProjectColors(data?.nodes ?? []), [data]);
  const statusCounts = useMemo(() => {
    const counts: Record<SessionMapStatus, number> = { waiting: 0, unseen: 0, running: 0, idle: 0 };
    for (const session of recentNodes) {
      counts[getStatus(session)] += 1;
    }
    return counts;
  }, [recentNodes, getStatus]);

  const changePulls = (next: SessionMapPulls) => {
    setPulls(next);
    try {
      localStorage.setItem(PULLS_KEY, JSON.stringify(next));
    } catch {
      // Storage is unavailable: the sliders last until the page closes.
    }
  };
  const toggleStatus = (status: SessionMapStatus) => {
    const next = new Set(statuses);
    if (!next.delete(status)) {
      next.add(status);
    }
    setStatuses(next);
  };
  const toggleSubagents = (sessionId: string) => {
    const next = new Set(expandedSessionIds);
    if (!next.delete(sessionId)) {
      next.add(sessionId);
    }
    setExpandedSessionIds(next);
  };
  const trimmedQuery = query.trim();
  const openFirstMatch = () => {
    const match = trimmedQuery && sessions.find((session) => matchesQuery(session, trimmedQuery));
    if (match) {
      onOpenSession(match.id);
    }
  };

  let message: ReactNode = null;
  if (!data) {
    message = hasFailed ? t('sessionMap.loadFailed') : t('sessionMap.loading');
  } else if (data.nodes.length === 0) {
    message = t('sessionMap.noSessions');
  } else if (recentNodes.length === 0) {
    message = t('sessionMap.onlyOld', { count: oldSessionDays });
  } else if (sessions.length === 0) {
    message = t('sessionMap.empty');
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <SessionMapToolbar
        query={query}
        onQueryChange={setQuery}
        onOpenFirstMatch={openFirstMatch}
        projects={projects}
        projectKey={projectKey}
        onProjectChange={setProjectKey}
        maxAgeDays={maxAgeDays}
        onMaxAgeChange={setMaxAgeDays}
        statuses={statuses}
        statusCounts={statusCounts}
        onToggleStatus={toggleStatus}
        pulls={pulls}
        onPullsChange={changePulls}
        onResetPulls={() => changePulls(DEFAULT_PULLS)}
      />
      <div className="relative min-h-0 flex-1">
        {data && data.nodes.length > 0 && (
          <SessionMapGraph
            sessions={sessions}
            allSessions={data.nodes}
            links={data.links}
            projectLinks={data.projectLinks}
            projectColors={projectColors}
            getStatus={getStatus}
            subagents={subagents}
            expandedSessionIds={expandedSessionIds}
            selectedSessionId={selectedSessionId}
            query={trimmedQuery}
            pulls={pulls}
            isIndexing={data.indexing.pending > 0}
            onOpenSession={onOpenSession}
            onToggleSubagents={toggleSubagents}
          />
        )}
        {message && (
          <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-muted-foreground">
            {message}
          </div>
        )}
        {data && (data.indexing.pending > 0 || !data.indexing.topicsAvailable) && (
          <div role="status" className="pointer-events-none absolute bottom-3 left-3 max-w-[50%] rounded-md bg-muted px-2.5 py-1.5 text-xs text-muted-foreground">
            {data.indexing.pending > 0
              ? t('sessionMap.indexing', { count: data.indexing.pending })
              : t('sessionMap.topicsUnavailable')}
          </div>
        )}
      </div>
    </div>
  );
}
