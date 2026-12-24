import type { SessionMapGraphNode, SessionMapLink, SessionMapProjectLink, SessionMapPulls, SessionMapRegion } from '@/shared/types';

type Point = { x: number; y: number };
type Force = ((alpha: number) => void) & { initialize: (nodes: SessionMapGraphNode[]) => void };

// Bump the number when projects are placed differently, so remembered places do not hide it.
const POSITIONS_KEY = 'sessionMap.layout.2';
const NODE_GAP = 9;
const PROJECT_GAP = 50;
/** How much further apart than touching two unrelated projects would like to be. */
const UNRELATED_DISTANCE = 400;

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
 * Places project centres so that distance reflects how related projects are:
 * strong ties end up side by side, whatever has none fills the outside.
 * Exported for its tests; the project force calls it. `fixed` centres stay put.
 *
 * The usual force simulation cannot do this: projects start in arbitrary places
 * and block each other's way. Moving a dozen bare circles from several starting
 * arrangements, and keeping the best, takes a few milliseconds.
 */
export function placeProjects(
  projects: Array<{ key: string; radius: number; fixed?: Point }>,
  links: SessionMapProjectLink[],
): Map<string, Point> {
  const weights = new Map(links.flatMap(({ source, target, weight }) =>
    [[`${source}\u0000${target}`, weight], [`${target}\u0000${source}`, weight]] as Array<[string, number]>));
  // The same projects give the same map, whatever order the sessions come in.
  const ordered = [...projects].sort((a, b) => a.key.localeCompare(b.key));
  const pairs = ordered.flatMap((first, a) => ordered.slice(a + 1).map((second, offset) => {
    const weight = weights.get(`${first.key}\u0000${second.key}`) ?? 0;
    const touching = first.radius + second.radius + PROJECT_GAP;
    return { a, b: a + 1 + offset, touching, ideal: touching + (1 - weight) * UNRELATED_DISTANCE, stiffness: 0.02 + weight ** 2 };
  }));

  if (ordered.every(({ fixed }) => fixed)) {
    return new Map(ordered.map(({ key, fixed }) => [key, fixed!]));
  }
  let best: { points: Point[]; stress: number } | null = null;
  for (let start = 0; start < 12; start += 1) {
    const points = ordered.map(({ fixed }, index) => {
      const angle = ((index * (start + 1)) % ordered.length + start / 12) / ordered.length * 2 * Math.PI;
      return fixed ? { ...fixed } : { x: Math.cos(angle) * (500 + index), y: Math.sin(angle) * (500 + index) };
    });
    const rounds = 300;
    for (let round = 0; round < rounds; round += 1) {
      const isSeparating = round > rounds * 0.6;
      for (const { a, b, touching, ideal, stiffness } of pairs) {
        const dx = points[b].x - points[a].x || 0.1;
        const dy = points[b].y - points[a].y || 0.1;
        const distance = Math.hypot(dx, dy);
        // Ties pull all along; overlaps are only resolved at the end, so projects can pass each other.
        let step = ((distance - ideal) / distance) * stiffness * 0.3 * (1 - round / rounds);
        if (isSeparating && distance < touching) {
          step = ((distance - touching) / distance) * 0.5;
        }
        const isFirstFixed = Boolean(ordered[a].fixed);
        const isSecondFixed = Boolean(ordered[b].fixed);
        const firstShare = isFirstFixed ? 0 : isSecondFixed ? 2 : 1;
        const secondShare = isSecondFixed ? 0 : isFirstFixed ? 2 : 1;
        points[a].x += dx * step * firstShare;
        points[a].y += dy * step * firstShare;
        points[b].x -= dx * step * secondShare;
        points[b].y -= dy * step * secondShare;
      }
    }
    const stress = pairs.reduce((sum, { a, b, touching, ideal, stiffness }) => {
      const distance = Math.hypot(points[b].x - points[a].x, points[b].y - points[a].y);
      const overlap = Math.max(0, touching - distance);
      return sum + stiffness * (distance - ideal) ** 2 + overlap ** 2;
    }, 0);
    if (!best || stress < best.stress) {
      best = { points, stress };
    }
  }
  // Around the origin, unless the fixed ones already say where the map is.
  const { points } = best!;
  const isFree = ordered.every(({ fixed }) => !fixed);
  const middle = (axis: 'x' | 'y') => (isFree ? points.reduce((sum, point) => sum + point[axis], 0) / points.length : 0);
  const [middleX, middleY] = [middle('x'), middle('y')];
  return new Map(ordered.map(({ key }, index) => [key, { x: points[index].x - middleX, y: points[index].y - middleY }]));
}

/**
 * Used by the map graph as the "same project" pull. Members are drawn to their
 * project's centre, whole projects move to where `placeProjects` wants them, and
 * push each other apart, which keeps the labelled regions readable without a
 * line between every pair. Once the user has a remembered layout, projects in it
 * stay, and only new ones are placed.
 */
export function createProjectForce(
  getPull: () => number,
  getProjectLinks: () => SessionMapProjectLink[],
  isRemembered: (nodeId: string) => boolean,
): Force {
  let nodes: SessionMapGraphNode[] = [];
  let targets: Map<string, Point> | null = null;
  let previousAlpha = 0;
  const force = (alpha: number) => {
    const pull = getPull();
    const groups = new Map<string, Point & { members: SessionMapGraphNode[]; area: number }>();
    for (const node of nodes) {
      if (node.kind !== 'session') {
        continue;
      }
      node.vx ??= 0;
      node.vy ??= 0;
      const group = groups.get(node.projectKey) ?? { x: 0, y: 0, members: [], area: 0 };
      group.x += node.x!;
      group.y += node.y!;
      group.area += (node.radius + NODE_GAP) ** 2;
      group.members.push(node);
      groups.set(node.projectKey, group);
    }

    const placed = [...groups].map(([key, { x, y, members, area }]) => ({
      key,
      x: x / members.length,
      y: y / members.length,
      members,
      radius: Math.sqrt(area) * 1.6,
    }));
    // The simulation was heated up again: something changed, or the user asked for a new layout.
    if (!targets || alpha > previousAlpha) {
      const isLayoutKept = nodes.some((node) => node.fx !== undefined);
      targets = placeProjects(placed.map(({ key, radius, x, y, members }) => ({
        key, radius, fixed: isLayoutKept && members.some(({ id }) => isRemembered(id)) ? { x, y } : undefined,
      })), getProjectLinks());
    }
    previousAlpha = alpha;
    for (const group of placed) {
      const target = targets.get(group.key) ?? group;
      for (const node of group.members) {
        node.vx! += (target.x - group.x) * 0.15 * alpha;
        node.vy! += (target.y - group.y) * 0.15 * alpha;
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
  return Object.assign(force, { initialize: (next: SessionMapGraphNode[]) => { nodes = next; targets = null; } });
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

/** Used by the map graph: the project whose region, `padding` wider than its outline, or name is at a point; the topmost one if they overlap. */
export function findProjectAt(regions: SessionMapRegion[], { x, y }: Point, padding: number): string | null {
  const isAt = ({ hull, label }: SessionMapRegion) => {
    if (x >= label.left && x <= label.right && y >= label.top && y <= label.bottom) {
      return true;
    }
    let isInside = false;
    for (let index = 0; index < hull.length; index += 1) {
      const from = hull[index];
      const to = hull[(index + 1) % hull.length];
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const along = Math.min(1, Math.max(0, ((x - from.x) * dx + (y - from.y) * dy) / (dx * dx + dy * dy || 1)));
      if (Math.hypot(x - from.x - along * dx, y - from.y - along * dy) <= padding) {
        return true;
      }
      if ((from.y > y) !== (to.y > y) && x < from.x + ((y - from.y) / dy) * dx) {
        isInside = !isInside;
      }
    }
    return isInside;
  };
  return regions.filter(isAt).at(-1)?.projectKey ?? null;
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

/** Used by the map graph after the layout settles or a session or project is dragged. */
export function writePositions(positions: Record<string, [number, number]>): void {
  try {
    localStorage.setItem(POSITIONS_KEY, JSON.stringify(positions));
  } catch {
    // Storage is full or unavailable: the map lays itself out again next time.
  }
}
