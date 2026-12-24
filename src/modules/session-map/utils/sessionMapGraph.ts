import type {
  SessionMapGraphNode,
  SessionMapLink,
  SessionMapSession,
  SessionMapStatus,
  SessionMapSubagent,
} from '@/shared/types';

const SUBAGENT_RADIUS = 4;

/** Used by the map to group sessions; sessions without a project still group by its name. */
export const getProjectKey = (session: SessionMapSession): string => session.projectId ?? session.projectName;

/**
 * Used by the map for colour and filtering. `attentionSessionIds` holds every
 * session with activity the user has not looked at, so a busy one only counts
 * as waiting when it is really stopped on a question.
 */
export function getSessionStatus(
  session: SessionMapSession,
  attentionSessionIds: ReadonlySet<string>,
  busySessionIds: ReadonlySet<string>,
): SessionMapStatus {
  if (session.isAwaitingAnswer) {
    return 'waiting';
  }
  if (busySessionIds.has(session.id)) {
    return 'running';
  }
  return attentionSessionIds.has(session.id) ? 'waiting' : 'idle';
}

/** Used by the map to dim what the search does not find; every word must occur in the title or project. */
export function matchesQuery(session: SessionMapSession, query: string): boolean {
  const text = `${session.title} ${session.projectName}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** Used by the map to hide sessions; an empty project or a null age means "any". */
export function filterSessions(
  sessions: SessionMapSession[],
  filters: { projectKey: string; statuses: ReadonlySet<SessionMapStatus>; maxAgeDays: number | null },
  getStatus: (session: SessionMapSession) => SessionMapStatus,
  now: number,
): SessionMapSession[] {
  return sessions.filter((session) => {
    if (filters.projectKey && getProjectKey(session) !== filters.projectKey) {
      return false;
    }
    if (!filters.statuses.has(getStatus(session))) {
      return false;
    }
    return filters.maxAgeDays === null
      || (session.lastActivity !== null && now - Date.parse(session.lastActivity) <= filters.maxAgeDays * 86_400_000);
  });
}

/** Area grows with the messages, and stops before a marathon session covers its neighbours. */
const getSessionRadius = (messageCount: number): number => 5 + Math.min(15, Math.sqrt(messageCount) * 0.8);

/**
 * Used by the map graph to turn sessions into what the simulation moves. Nodes
 * come from `cache` when known, because the simulation keeps positions on the
 * node objects themselves.
 */
export function buildGraph(input: {
  sessions: SessionMapSession[];
  links: SessionMapLink[];
  expandedSessionIds: ReadonlySet<string>;
  subagents: ReadonlyMap<string, SessionMapSubagent[]>;
  positions: Record<string, [number, number]>;
  cache: Map<string, SessionMapGraphNode>;
}): { nodes: SessionMapGraphNode[]; links: SessionMapLink[] } {
  const nodes: SessionMapGraphNode[] = [];
  const childLinks: SessionMapLink[] = [];
  const visibleIds = new Set(input.sessions.map((session) => session.id));

  for (const session of input.sessions) {
    let node = input.cache.get(session.id);
    if (!node) {
      const projectKey = getProjectKey(session);
      node = { id: session.id, kind: 'session', sessionId: session.id, projectKey, radius: 0 };
      const position = input.positions[session.id];
      if (position) {
        [node.x, node.y] = position;
        [node.fx, node.fy] = position;
      } else {
        // A newcomer starts among its own project instead of crossing the map.
        const neighbours = input.sessions.flatMap((other) =>
          getProjectKey(other) === projectKey && input.positions[other.id] ? [input.positions[other.id]] : []);
        if (neighbours.length > 0) {
          node.x = neighbours.reduce((sum, [x]) => sum + x, 0) / neighbours.length;
          node.y = neighbours.reduce((sum, [, y]) => sum + y, 0) / neighbours.length;
        }
      }
      input.cache.set(session.id, node);
    }
    node.radius = getSessionRadius(session.messageCount);
    nodes.push(node);

    if (!input.expandedSessionIds.has(session.id)) {
      continue;
    }
    const agents = input.subagents.get(session.id) ?? [];
    const agentIds = new Set(agents.map((agent) => agent.id));
    agents.forEach((agent, index) => {
      // Prefixed: agent ids are only unique within their session.
      const id = `${session.id}/${agent.id}`;
      let child = input.cache.get(id);
      if (!child) {
        const angle = (index / agents.length) * 2 * Math.PI;
        const distance = node.radius + 20;
        child = {
          id,
          kind: 'subagent',
          sessionId: session.id,
          projectKey: node.projectKey,
          radius: SUBAGENT_RADIUS,
          x: (node.x ?? 0) + Math.cos(angle) * distance,
          y: (node.y ?? 0) + Math.sin(angle) * distance,
        };
        input.cache.set(id, child);
      }
      nodes.push(child);
      childLinks.push({
        source: agent.parentId && agentIds.has(agent.parentId) ? `${session.id}/${agent.parentId}` : session.id,
        target: id,
        kind: 'subagent',
        weight: 1,
      });
    });
  }

  return {
    nodes,
    links: [
      // Copies: the simulation replaces both ends with node objects.
      ...input.links
        .filter((link) => visibleIds.has(link.source) && visibleIds.has(link.target))
        .map((link) => ({ ...link })),
      ...childLinks,
    ],
  };
}
