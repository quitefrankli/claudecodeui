import type {
  SessionMapGraphNode,
  SessionMapLink,
  SessionMapSession,
  SessionMapStatus,
  SessionMapSubagent,
} from '@/shared/types';

const SUBAGENT_RADIUS = 16;
/** Keeps an unfolded subagent out of a neighbouring project's region. */
const OTHER_PROJECT_GAP = 40;
const MAX_RELATED = 3;
// White text reads on all of these. No greys, which would look like an old session. Greens and ambers are left out: they mean running and waiting.
const PROJECT_COLORS = [
  '#2563eb', '#be185d', '#0f766e', '#7c3aed', '#a34a28', '#0369a1',
  '#a21caf', '#dc2626', '#4338ca', '#9f1239', '#0e7490', '#8a5a00',
];

/** Used by the map to group sessions; sessions without a project still group by its name. */
export const getProjectKey = (session: SessionMapSession): string => session.projectId ?? session.projectName;

/**
 * Used by the map for colour and filtering. `attentionSessionIds` holds every
 * session with activity the user has not looked at, so a busy one is not
 * "unseen" yet, and only a pending question makes it "waiting".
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
  return attentionSessionIds.has(session.id) ? 'unseen' : 'idle';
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

/**
 * Used by the map for its bubbles and regions. Projects take colours in the
 * order they appeared, so a new project never recolours the others; past the
 * last colour they repeat, and the region's name tells them apart.
 */
export function assignProjectColors(sessions: SessionMapSession[]): Map<string, string> {
  const firstSeen = new Map<string, string>();
  for (const session of sessions) {
    const key = getProjectKey(session);
    const created = session.createdAt ?? '9999';
    if (created < (firstSeen.get(key) ?? '~')) {
      firstSeen.set(key, created);
    }
  }
  return new Map([...firstSeen]
    .sort(([keyA, a], [keyB, b]) => a.localeCompare(b) || keyA.localeCompare(keyB))
    .map(([key], index) => [key, PROJECT_COLORS[index % PROJECT_COLORS.length]]));
}

/** Used by the map graph's tooltip: the visible sessions this one is pulled to most, and every reason why. */
export function findRelatedSessions(
  sessionId: string,
  links: SessionMapLink[],
  sessionsById: ReadonlyMap<string, SessionMapSession>,
): Array<{ id: string; title: string; reasons: SessionMapLink[] }> {
  const related = new Map<string, { id: string; title: string; reasons: SessionMapLink[] }>();
  for (const link of links) {
    if ((link.kind !== 'topic' && link.kind !== 'files') || (link.source !== sessionId && link.target !== sessionId)) {
      continue;
    }
    const id = link.source === sessionId ? link.target : link.source;
    const session = sessionsById.get(id);
    if (session) {
      const entry = related.get(id) ?? { id, title: session.title, reasons: [] };
      entry.reasons.push(link);
      related.set(id, entry);
    }
  }
  const getTotal = (reasons: SessionMapLink[]) => reasons.reduce((sum, { weight }) => sum + weight, 0);
  return [...related.values()].sort((a, b) => getTotal(b.reasons) - getTotal(a.reasons)).slice(0, MAX_RELATED);
}

/** Big enough to hold a title, growing with the messages up to a limit, so a marathon session leaves room for others. */
const getSessionRadius = (messageCount: number): number => 18 + Math.min(20, Math.sqrt(messageCount));

/**
 * The free place nearest to `parent` for one more subagent. Nothing else has to
 * move for it, so unfolding a session leaves the map as the user knows it.
 */
function findFreePlace(parent: SessionMapGraphNode, others: Iterable<SessionMapGraphNode>): { x: number; y: number } {
  const taken = [...others].filter((other) => other.x !== undefined && other.y !== undefined);
  const x = parent.x ?? 0;
  const y = parent.y ?? 0;
  for (let distance = parent.radius + SUBAGENT_RADIUS + 12; distance < 3000; distance += 10) {
    const count = Math.ceil((2 * Math.PI * distance) / 12);
    for (let index = 0; index < count; index += 1) {
      const angle = (index / count) * 2 * Math.PI;
      const place = { x: x + Math.cos(angle) * distance, y: y + Math.sin(angle) * distance };
      const isFree = taken.every((other) => Math.hypot(place.x - other.x!, place.y - other.y!)
        >= other.radius + SUBAGENT_RADIUS + (other.projectKey === parent.projectKey ? 6 : OTHER_PROJECT_GAP));
      if (isFree) {
        return place;
      }
    }
  }
  return { x: x + parent.radius + SUBAGENT_RADIUS + 12, y };
}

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
  // Folded subagents forget their place: their session may be elsewhere when they come back.
  for (const node of input.cache.values()) {
    if (node.kind === 'subagent' && !(visibleIds.has(node.sessionId) && input.expandedSessionIds.has(node.sessionId))) {
      input.cache.delete(node.id);
    }
  }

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
  }

  // After all sessions, whose places are taken.
  for (const session of input.sessions) {
    if (!input.expandedSessionIds.has(session.id)) {
      continue;
    }
    const node = input.cache.get(session.id)!;
    const agents = input.subagents.get(session.id) ?? [];
    const agentIds = new Set(agents.map((agent) => agent.id));
    for (const agent of agents) {
      // Prefixed: agent ids are only unique within their session.
      const id = `${session.id}/${agent.id}`;
      const parentId = agent.parentId && agentIds.has(agent.parentId) ? `${session.id}/${agent.parentId}` : session.id;
      let child = input.cache.get(id);
      if (!child) {
        const place = findFreePlace(input.cache.get(parentId) ?? node, nodes);
        child = {
          id,
          kind: 'subagent',
          sessionId: session.id,
          projectKey: node.projectKey,
          radius: SUBAGENT_RADIUS,
          ...place,
          // While the layout is still loose, so is the subagent.
          ...(node.fx === undefined ? {} : { fx: place.x, fy: place.y }),
        };
        input.cache.set(id, child);
      }
      nodes.push(child);
      childLinks.push({
        source: parentId,
        target: id,
        kind: 'subagent',
        weight: 1,
      });
    }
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
