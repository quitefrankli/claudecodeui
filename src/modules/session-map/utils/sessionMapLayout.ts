import type { SessionMapGraphNode, SessionMapLink, SessionMapPulls } from '@/shared/types';

type Point = { x: number; y: number };
type Force = ((alpha: number) => void) & { initialize: (nodes: SessionMapGraphNode[]) => void };

const POSITIONS_KEY = 'sessionMap.positions';
const NODE_GAP = 9;
const PROJECT_GAP = 50;

/** Used by the map graph: how hard a link pulls its two ends together. */
export function getLinkStrength(link: Pick<SessionMapLink, 'kind' | 'weight'>, pulls: SessionMapPulls): number {
  switch (link.kind) {
    case 'subagent': return 0.8;
    case 'fork': return 0.4;
    case 'topic': return 0.2 * link.weight * pulls.topic;
    case 'files': return 0.08 * link.weight * pulls.files;
    default: return 0.01 * link.weight * pulls.time;
  }
}

/**
 * Used by the map graph as the "same project" pull. Members are drawn to their
 * project's centre and whole projects push each other apart, which keeps the
 * labelled regions readable without a line between every pair.
 */
export function createProjectForce(getPull: () => number): Force {
  let nodes: SessionMapGraphNode[] = [];
  const force = (alpha: number) => {
    const pull = getPull();
    const groups = new Map<string, Point & { members: SessionMapGraphNode[]; area: number }>();
    for (const node of nodes) {
      if (node.kind !== 'session') {
        continue;
      }
      // Holds on to everything, so that unlinked projects do not drift away.
      node.vx = (node.vx ?? 0) - node.x! * 0.03 * alpha;
      node.vy = (node.vy ?? 0) - node.y! * 0.03 * alpha;
      const group = groups.get(node.projectKey) ?? { x: 0, y: 0, members: [], area: 0 };
      group.x += node.x!;
      group.y += node.y!;
      group.area += (node.radius + NODE_GAP) ** 2;
      group.members.push(node);
      groups.set(node.projectKey, group);
    }

    const placed = [...groups.values()].map(({ x, y, members, area }) => ({
      x: x / members.length,
      y: y / members.length,
      members,
      radius: Math.sqrt(area) * 1.6,
    }));
    for (const group of placed) {
      for (const node of group.members) {
        node.vx! += (group.x - node.x!) * 0.3 * pull * alpha;
        node.vy! += (group.y - node.y!) * 0.3 * pull * alpha;
      }
    }
    for (let a = 0; a < placed.length; a += 1) {
      for (let b = a + 1; b < placed.length; b += 1) {
        const dx = placed[b].x - placed[a].x || 0.1;
        const dy = placed[b].y - placed[a].y || 0.1;
        const distance = Math.hypot(dx, dy);
        const overlap = placed[a].radius + placed[b].radius + PROJECT_GAP - distance;
        if (overlap <= 0) {
          continue;
        }
        const push = (overlap / distance) * 0.35 * Math.min(1, pull) * alpha;
        for (const node of placed[a].members) {
          node.vx! -= dx * push;
          node.vy! -= dy * push;
        }
        for (const node of placed[b].members) {
          node.vx! += dx * push;
          node.vy! += dy * push;
        }
      }
    }
  };
  return Object.assign(force, { initialize: (next: SessionMapGraphNode[]) => { nodes = next; } });
}

/** Used by the map graph to keep circles from covering each other. */
export function createCollideForce(): Force {
  let nodes: SessionMapGraphNode[] = [];
  const force = () => {
    for (let a = 0; a < nodes.length; a += 1) {
      for (let b = a + 1; b < nodes.length; b += 1) {
        const first = nodes[a];
        const second = nodes[b];
        const dx = second.x! - first.x! || 0.1;
        const dy = second.y! - first.y! || 0.1;
        const minimum = first.radius + second.radius + NODE_GAP;
        if (Math.abs(dx) >= minimum || Math.abs(dy) >= minimum) {
          continue;
        }
        const distance = Math.hypot(dx, dy);
        if (distance >= minimum) {
          continue;
        }
        const push = ((minimum - distance) / distance) * 0.5;
        first.vx = (first.vx ?? 0) - dx * push;
        first.vy = (first.vy ?? 0) - dy * push;
        second.vx = (second.vx ?? 0) + dx * push;
        second.vy = (second.vy ?? 0) + dy * push;
      }
    }
  };
  return Object.assign(force, { initialize: (next: SessionMapGraphNode[]) => { nodes = next; } });
}

/** Used by the map graph to outline a project: the convex hull, in drawing order. */
export function getHull(points: Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (sorted.length < 3) {
    return sorted;
  }
  const half = (ordered: Point[]) => {
    const chain: Point[] = [];
    for (const point of ordered) {
      while (chain.length >= 2) {
        const [origin, last] = chain.slice(-2);
        const turn = (last.x - origin.x) * (point.y - origin.y) - (last.y - origin.y) * (point.x - origin.x);
        if (turn > 0) {
          break;
        }
        chain.pop();
      }
      chain.push(point);
    }
    return chain.slice(0, -1);
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

/** Used by the map graph: where this browser last left every session. */
export function readPositions(): Record<string, [number, number]> {
  try {
    const stored = JSON.parse(localStorage.getItem(POSITIONS_KEY) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, [number, number]] =>
      Array.isArray(entry[1]) && entry[1].length === 2 && entry[1].every(Number.isFinite)));
  } catch {
    return {};
  }
}

/** Used by the map graph after the layout settles or a node is dragged. */
export function writePositions(positions: Record<string, [number, number]>): void {
  try {
    localStorage.setItem(POSITIONS_KEY, JSON.stringify(positions));
  } catch {
    // Storage is full or unavailable: the map lays itself out again next time.
  }
}
