import { Maximize, Shuffle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import ForceGraph2D, { type ForceGraphMethods } from 'react-force-graph-2d';

import { SessionMapTooltip } from '@/modules/session-map/SessionMapTooltip';
import { AGE_STEPS, getAgeFade, getContrast, mixColors, STATUS_MARKS } from '@/modules/session-map/utils/sessionMapColors';
import { buildGraph, findRelatedSessions, getProjectKey, matchesQuery } from '@/modules/session-map/utils/sessionMapGraph';
import { getFontStep, layoutCircleLabel, type CircleLabel } from '@/modules/session-map/utils/sessionMapLabel';
import {
  createCollideForce,
  createProjectForce,
  findProjectAt,
  getHull,
  getLinkStrength,
  readPositions,
  writePositions,
} from '@/modules/session-map/utils/sessionMapLayout';
import { useTheme } from '@/shared/context/ThemeContext';
import { useOldSessionDays } from '@/shared/hooks/useOldSessionDays';
import type {
  BackgroundTaskStatus,
  SessionMapGraphNode,
  SessionMapLink,
  SessionMapProjectLink,
  SessionMapPulls,
  SessionMapRegion,
  SessionMapSession,
  SessionMapStatus,
  SessionMapSubagent,
} from '@/shared/types';

type GraphLink = Omit<SessionMapLink, 'source' | 'target'> & {
  source: string | SessionMapGraphNode;
  target: string | SessionMapGraphNode;
};
type GraphMethods = ForceGraphMethods<SessionMapGraphNode, GraphLink>;
type Hovered = { x: number; y: number } & (
  | { node: SessionMapGraphNode; link?: undefined }
  | { link: GraphLink; node?: undefined }
);

type SessionMapGraphProps = {
  /** The sessions that pass the filters. */
  sessions: SessionMapSession[];
  /** Those and the hidden ones, whose remembered places follow when their project is dragged. */
  allSessions: SessionMapSession[];
  links: SessionMapLink[];
  /** How related projects are, which decides which ones lie side by side. */
  projectLinks: SessionMapProjectLink[];
  /** Fill colour per project key; every one is dark enough for white text. */
  projectColors: ReadonlyMap<string, string>;
  getStatus: (session: SessionMapSession) => SessionMapStatus;
  subagents: ReadonlyMap<string, SessionMapSubagent[]>;
  expandedSessionIds: ReadonlySet<string>;
  selectedSessionId: string | null;
  query: string;
  pulls: SessionMapPulls;
  /** While transcripts are still being read the layout stays loose, because links keep arriving. */
  isIndexing: boolean;
  onOpenSession: (sessionId: string) => void;
  onToggleSubagents: (sessionId: string) => void;
};

// Fill says which project; state is a ring plus a mark, so colour is never the only sign of it.
// Regions and halos match the app's --muted and --background, which a canvas cannot read.
const PALETTES = {
  light: {
    // `faded` is what old bubbles turn into: near the background, but still a bubble.
    region: '#ebe9e4', regionLabel: '#64748b', text: '#1e293b', halo: '#f7f6f3', strongLine: '#475569',
    dimLine: 'rgba(100,116,139,0.08)', activeLine: '#2563eb', selected: '#1e293b', faded: '#cfccc5', unseen: '#2563eb', badge: '#475569', badgeText: '#ffffff',
    waiting: '#d97706', running: '#15803d', completed: '#64748b', failed: '#dc2626', stopped: '#92400e',
  },
  dark: {
    region: '#222224', regionLabel: '#94a3b8', text: '#e2e8f0', halo: '#141414', strongLine: '#cbd5e1',
    dimLine: 'rgba(148,163,184,0.07)', activeLine: '#60a5fa', selected: '#ffffff', faded: '#36373b', unseen: '#3b82f6', badge: '#cbd5e1', badgeText: '#0b0f19',
    waiting: '#d97706', running: '#16a34a', completed: '#64748b', failed: '#dc2626', stopped: '#92400e',
  },
} satisfies Record<string, Record<BackgroundTaskStatus | string, string>>;

const FONT_FAMILY = 'system-ui, sans-serif';
const REGION_PADDING = 12;
const FIT_PADDING = 50;
/** Text in a bubble smaller than this on screen is left out. */
const MIN_READABLE_PX = 7;
/** How much of the project's colour its region takes on. */
const REGION_TINT = 0.14;
const DEFAULT_COLOR = '#475569';
const DARK_TEXT = '#1e293b';
const AGE_LEGEND_COLOR = '#2563eb';
const MAX_FIT_SCALE = 2.4;
const MAX_TITLE_LENGTH = 32;
/** On a touch screen a project moves after a hold, so that swiping over one still moves the map. */
const HOLD_MS = 250;
const HOLD_TOLERANCE_PX = 8;

/**
 * Projects are placed by how related they are, so a link between two of them
 * only decides which side of its project a session is on. At full strength it
 * drags single sessions out and stretches the region.
 */
const CROSS_PROJECT_PULL = 0.1;
const getPull = (link: GraphLink, pulls: SessionMapPulls): number => {
  const isWithinProject = (link.source as SessionMapGraphNode).projectKey === (link.target as SessionMapGraphNode).projectKey;
  return getLinkStrength(link, pulls) * (isWithinProject ? 1 : CROSS_PROJECT_PULL);
};
/** Only these lines are drawn; the other links just pull. */
const isParentLink = (link: GraphLink): boolean => link.kind === 'fork' || link.kind === 'subagent';

const getLinkEndId = (end: string | SessionMapGraphNode): string => (typeof end === 'object' ? end.id : end);

/** The badge sits on the upper right edge; it grows as the map shrinks, but never covers its node. */
function getBadge(node: SessionMapGraphNode, scale: number) {
  return {
    x: node.x! + node.radius * 0.75,
    y: node.y! - node.radius * 0.75,
    radius: Math.min(Math.max(5, 7 / scale), node.radius * 0.45),
  };
}

function fillCircle(context: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string) {
  context.beginPath();
  context.arc(x, y, radius, 0, 2 * Math.PI);
  context.fillStyle = color;
  context.fill();
}

function drawText(context: CanvasRenderingContext2D, text: string, x: number, y: number, color: string, halo?: string) {
  if (halo) {
    context.lineJoin = 'round';
    context.strokeStyle = halo;
    context.strokeText(text, x, y);
  }
  context.fillStyle = color;
  context.fillText(text, x, y);
}

/** Rendered by SessionMap: the interactive canvas, which owns layout, positions, hovering and zooming. */
export function SessionMapGraph({
  sessions,
  allSessions,
  links,
  projectLinks,
  projectColors,
  getStatus,
  subagents,
  expandedSessionIds,
  selectedSessionId,
  query,
  pulls,
  isIndexing,
  onOpenSession,
  onToggleSubagents,
}: SessionMapGraphProps) {
  const { t } = useTranslation();
  const oldSessionDays = useOldSessionDays();
  // The legend ends where sessions become old and leave the map.
  const ageSteps = AGE_STEPS.filter((_, index) =>
    oldSessionDays === 0 || index === 0 || AGE_STEPS[index - 1].maxAgeMs < oldSessionDays * 86_400_000);
  const { isDarkMode } = useTheme();
  const palette = isDarkMode ? PALETTES.dark : PALETTES.light;
  const containerRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<GraphMethods | undefined>(undefined);
  // The canvas needs its size in pixels; zero until first measured.
  const [size, setSize] = useState({ width: 0, height: 0 });
  // What is under the pointer and where, for the tooltip and for highlighting its links.
  const [hovered, setHovered] = useState<Hovered | null>(null);
  const pointerRef = useRef({ x: 0, y: 0 });
  const pressedAtRef = useRef({ x: 0, y: 0 });
  const pullsRef = useRef(pulls);
  const projectLinksRef = useRef(projectLinks);
  projectLinksRef.current = projectLinks;
  // Wrapping a title takes many measurements, and every frame needs it.
  const labelCacheRef = useRef(new Map<string, CircleLabel>());
  const nodeCacheRef = useRef(new Map<string, SessionMapGraphNode>());
  const positionsRef = useRef<Record<string, [number, number]> | null>(null);
  positionsRef.current ??= readPositions();
  // The view shows the whole map until the user pans or zooms; the fit and rearrange buttons bring that back.
  const isFollowingRef = useRef(true);
  const regionsRef = useRef<SessionMapRegion[]>([]);
  // The project being dragged: it is outlined, and the canvas keeps redrawing although nothing is simulated.
  const [draggedProjectKey, setDraggedProjectKey] = useState<string | null>(null);
  const projectDragRef = useRef<{ stop: () => void } | null>(null);
  const isReady = size.width > 0 && size.height > 0;

  const sessionsById = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);
  const agentsByNodeId = useMemo(() => new Map<string, SessionMapSubagent>([...subagents].flatMap(([sessionId, agents]) =>
    agents.map((agent) => [`${sessionId}/${agent.id}`, agent] as const))), [subagents]);

  // Handing the canvas a new graph restarts its simulation, so that only
  // happens when what is on the map changes, not with every title or state.
  const graphKey = JSON.stringify([
    sessions.map((session) => [session.id, session.messageCount]),
    links.flatMap((link) => (link.kind === 'time' ? [] : [[link.source, link.target, link.kind, link.weight.toFixed(1)]])),
    projectLinks.map((link) => [link.source, link.target, link.weight.toFixed(1)]),
    [...expandedSessionIds].map((id) => [id, (subagents.get(id) ?? []).map((agent) => agent.id)]),
  ]);
  const graphDataRef = useRef<{ key: string; data: { nodes: SessionMapGraphNode[]; links: GraphLink[] } } | null>(null);
  if (graphDataRef.current?.key !== graphKey) {
    graphDataRef.current = {
      key: graphKey,
      data: buildGraph({
        sessions, links, expandedSessionIds, subagents, positions: positionsRef.current, cache: nodeCacheRef.current,
      }),
    };
  }
  const graphData = graphDataRef.current.data;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      setSize({ width: container.clientWidth, height: container.clientHeight });
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const graph = graphRef.current;
    if (!isReady || !graph) {
      return;
    }
    graph.d3Force('center', null);
    graph.d3Force('charge')?.strength(-90).distanceMax(300);
    graph.d3Force('project', createProjectForce(
      () => pullsRef.current.project,
      () => projectLinksRef.current,
      (nodeId) => positionsRef.current?.[nodeId] !== undefined,
    ) as never);
    graph.d3Force('collide', createCollideForce() as never);
    graph.d3Force('link')
      ?.distance((link: GraphLink) => {
        // Between edges, not centres. Both ends are nodes by the time the simulation asks.
        const radii = (link.source as SessionMapGraphNode).radius + (link.target as SessionMapGraphNode).radius;
        return radii + (link.kind === 'subagent' ? 12 : 30);
      })
      .strength((link: GraphLink) => getPull(link, pullsRef.current));
  }, [isReady]);

  /** Lets every session move again; they are pinned anew when the layout settles. */
  const loosen = useCallback(() => {
    for (const node of nodeCacheRef.current.values()) {
      node.fx = undefined;
      node.fy = undefined;
    }
    graphRef.current?.d3ReheatSimulation();
  }, []);

  useEffect(() => {
    if (pullsRef.current === pulls) {
      return;
    }
    pullsRef.current = pulls;
    // Set again because the link force caches the strengths it was given.
    graphRef.current?.d3Force('link')?.strength((link: GraphLink) => getPull(link, pulls));
    loosen();
  }, [pulls, loosen]);

  useEffect(() => {
    if (!isIndexing) {
      graphRef.current?.d3ReheatSimulation();
    }
  }, [isIndexing]);

  const fit = useCallback((duration: number) => {
    const graph = graphRef.current;
    if (!graph) {
      return;
    }
    graph.zoomToFit(duration, Math.min(FIT_PADDING, size.width / 10));
    if (duration === 0 && graph.zoom() > MAX_FIT_SCALE) {
      graph.zoom(MAX_FIT_SCALE);
    }
  }, [size]);

  // Opening the side panel narrows the map: show all of it again, or at least the opened session.
  useEffect(() => {
    if (!isReady) {
      return undefined;
    }
    // The canvas takes on its new size a moment after this render.
    const timer = setTimeout(() => {
      if (isFollowingRef.current) {
        fit(0);
        return;
      }
      const node = selectedSessionId ? nodeCacheRef.current.get(selectedSessionId) : undefined;
      const graph = graphRef.current;
      if (!node || node.x === undefined || node.y === undefined || !graph) {
        return;
      }
      const { x, y } = graph.graph2ScreenCoords(node.x, node.y);
      if (x < 40 || y < 40 || x > size.width - 40 || y > size.height - 40) {
        graph.centerAt(node.x, node.y, 300);
      }
    }, 100);
    return () => clearTimeout(timer);
  }, [selectedSessionId, isReady, size, fit]);

  const pin = (node: SessionMapGraphNode, isRemembered: boolean) => {
    if (node.kind !== 'session' || node.x === undefined || node.y === undefined) {
      return;
    }
    node.fx = node.x;
    node.fy = node.y;
    if (isRemembered) {
      positionsRef.current![node.id] = [Math.round(node.x), Math.round(node.y)];
    }
  };

  // A project makes room while subagents are unfolded in it, and returns to its remembered places afterwards.
  const openProjectKeys = useMemo(
    () => new Set(sessions.filter(({ id }) => expandedSessionIds.has(id)).map(getProjectKey)),
    [sessions, expandedSessionIds],
  );
  const openProjectsRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const previous = openProjectsRef.current;
    openProjectsRef.current = openProjectKeys;
    for (const node of nodeCacheRef.current.values()) {
      const position = positionsRef.current?.[node.id];
      if (openProjectKeys.has(node.projectKey)) {
        node.fx = undefined;
        node.fy = undefined;
      } else if (previous.has(node.projectKey) && node.kind === 'session' && position) {
        [node.x, node.y] = position;
        [node.fx, node.fy] = position;
      }
    }
  }, [openProjectKeys]);

  const handleEngineStop = () => {
    if (isFollowingRef.current) {
      fit(0);
    }
    if (!isIndexing) {
      for (const node of graphData.nodes) {
        pin(node, !openProjectKeys.has(node.projectKey));
      }
      writePositions(positionsRef.current!);
    }
  };

  /** The project to drag from this place on the screen; none on a bubble, which is dragged by itself. */
  const getProjectAt = (event: { clientX: number; clientY: number }): string | null => {
    const graph = graphRef.current;
    const bounds = containerRef.current?.getBoundingClientRect();
    if (!graph || !bounds) {
      return null;
    }
    const point = graph.screen2GraphCoords(event.clientX - bounds.left, event.clientY - bounds.top);
    const scale = graph.zoom();
    const isOnNode = graphData.nodes.some((node) => {
      const badge = getBadge(node, scale);
      return Math.hypot(point.x - node.x!, point.y - node.y!) <= Math.max(node.radius, 9 / scale)
        || Math.hypot(point.x - badge.x, point.y - badge.y) <= badge.radius;
    });
    return isOnNode ? null : findProjectAt(regionsRef.current, point, REGION_PADDING);
  };

  const moveProject = (projectKey: string, dx: number, dy: number) => {
    for (const node of nodeCacheRef.current.values()) {
      if (node.projectKey !== projectKey || node.x === undefined || node.y === undefined) {
        continue;
      }
      node.x += dx;
      node.y += dy;
      if (node.kind === 'session') {
        node.fx = node.x;
        node.fy = node.y;
      }
    }
  };

  const rememberMovedProject = (projectKey: string, dx: number, dy: number) => {
    const positions = positionsRef.current!;
    for (const session of allSessions) {
      const position = positions[session.id];
      if (position && getProjectKey(session) === projectKey) {
        positions[session.id] = [Math.round(position[0] + dx), Math.round(position[1] + dy)];
      }
    }
    // An unfolded project returns to its remembered places, so those stay as they were, only moved.
    for (const node of graphData.nodes) {
      if (node.projectKey === projectKey && (!positions[node.id] || !openProjectKeys.has(projectKey))) {
        pin(node, true);
      }
    }
    writePositions(positions);
  };

  const startProjectDrag = (projectKey: string, pressed: { pointerId: number; clientX: number; clientY: number }) => {
    const graph = graphRef.current!;
    const start = graph.screen2GraphCoords(pressed.clientX, pressed.clientY);
    let moved = { x: 0, y: 0 };
    const move = (event: globalThis.PointerEvent) => {
      if (event.pointerId !== pressed.pointerId) {
        return;
      }
      const isFirst = moved.x === 0 && moved.y === 0;
      if (isFirst && Math.hypot(event.clientX - pressed.clientX, event.clientY - pressed.clientY) < 4) {
        return;
      }
      isFollowingRef.current = false;
      const point = graph.screen2GraphCoords(event.clientX, event.clientY);
      const next = { x: point.x - start.x, y: point.y - start.y };
      moveProject(projectKey, next.x - moved.x, next.y - moved.y);
      moved = next;
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      projectDragRef.current = null;
      setDraggedProjectKey(null);
      if (moved.x !== 0 || moved.y !== 0) {
        rememberMovedProject(projectKey, moved.x, moved.y);
      }
    };
    const end = (event: globalThis.PointerEvent) => {
      if (event.pointerId === pressed.pointerId) {
        stop();
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    projectDragRef.current = { stop };
    setHovered(null);
    setDraggedProjectKey(projectKey);
  };

  const holdProject = (projectKey: string, pressed: { pointerId: number; clientX: number; clientY: number }) => {
    const cancel = () => {
      clearTimeout(timer);
      window.removeEventListener('pointermove', checkMoved);
      window.removeEventListener('pointerup', cancel);
      window.removeEventListener('pointercancel', cancel);
      projectDragRef.current = null;
    };
    const checkMoved = (event: globalThis.PointerEvent) => {
      if (Math.hypot(event.clientX - pressed.clientX, event.clientY - pressed.clientY) > HOLD_TOLERANCE_PX) {
        cancel();
      }
    };
    const timer = setTimeout(() => {
      cancel();
      startProjectDrag(projectKey, pressed);
    }, HOLD_MS);
    window.addEventListener('pointermove', checkMoved);
    window.addEventListener('pointerup', cancel);
    window.addEventListener('pointercancel', cancel);
    projectDragRef.current = { stop: cancel };
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    pressedAtRef.current = { x: event.clientX, y: event.clientY };
    if (projectDragRef.current) {
      // A second finger: the user wants to zoom.
      projectDragRef.current.stop();
      return;
    }
    if (event.button !== 0 || !(event.target instanceof HTMLCanvasElement)) {
      return;
    }
    const projectKey = getProjectAt(event);
    if (projectKey === null) {
      return;
    }
    const pressed = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY };
    if (event.pointerType === 'touch') {
      holdProject(projectKey, pressed);
    } else {
      startProjectDrag(projectKey, pressed);
    }
  };
  useEffect(() => () => projectDragRef.current?.stop(), []);

  const drawRegions = useCallback((context: CanvasRenderingContext2D, scale: number) => {
    const regions = new Map<string, { name: string; color: string; points: Array<{ x: number; y: number }> }>();
    for (const node of graphData.nodes) {
      const session = sessionsById.get(node.id);
      if (!session || node.x === undefined || node.y === undefined) {
        continue;
      }
      const region = regions.get(getProjectKey(session)) ?? {
        name: session.projectName,
        // Opaque: a region is filled and outlined, and see-through colour would double where they overlap.
        color: mixColors(palette.region, projectColors.get(getProjectKey(session)) ?? DEFAULT_COLOR, REGION_TINT),
        points: [],
      };
      for (let corner = 0; corner < 8; corner += 1) {
        const angle = (corner * Math.PI) / 4;
        region.points.push({ x: node.x + Math.cos(angle) * node.radius, y: node.y + Math.sin(angle) * node.radius });
      }
      regions.set(getProjectKey(session), region);
    }
    context.lineJoin = 'round';
    context.lineCap = 'round';
    regionsRef.current = [];
    for (const [projectKey, { color, points }] of regions) {
      const hull = getHull(points);
      regionsRef.current.push({ projectKey, hull, label: { left: 0, right: 0, top: 0, bottom: 0 } });
      context.beginPath();
      hull.forEach(({ x, y }, index) => (index === 0 ? context.moveTo(x, y) : context.lineTo(x, y)));
      context.closePath();
      context.fillStyle = color;
      context.strokeStyle = color;
      if (projectKey === draggedProjectKey) {
        context.strokeStyle = palette.activeLine;
        context.lineWidth = REGION_PADDING * 2 + 4 / scale;
        context.stroke();
        context.strokeStyle = color;
      }
      context.lineWidth = REGION_PADDING * 2;
      context.fill();
      context.stroke();
    }
    context.font = `600 ${12 / scale}px ${FONT_FAMILY}`;
    context.textAlign = 'center';
    context.textBaseline = 'bottom';
    context.lineWidth = 3 / scale;
    [...regions.values()].forEach(({ name, points }, index) => {
      const xs = points.map(({ x }) => x);
      const top = Math.min(...points.map(({ y }) => y)) - REGION_PADDING - 2 / scale;
      const middle = (Math.min(...xs) + Math.max(...xs)) / 2;
      drawText(context, name, middle, top, palette.regionLabel, palette.halo);
      const half = context.measureText(name).width / 2 + 4 / scale;
      regionsRef.current[index].label = { left: middle - half, right: middle + half, top: top - 16 / scale, bottom: top + 2 / scale };
    });
  }, [graphData, sessionsById, palette, projectColors, draggedProjectKey]);

  /** The title as it fits the bubble at this zoom, or null when it would be too small to read. */
  const getLabel = useCallback((
    context: CanvasRenderingContext2D, title: string, radius: number, scale: number,
  ): CircleLabel | null => {
    const minFontSize = getFontStep(MIN_READABLE_PX / (radius * scale));
    if (minFontSize === null) {
      return null;
    }
    const key = `${minFontSize} ${title}`;
    let label = labelCacheRef.current.get(key);
    if (!label) {
      context.font = `500 100px ${FONT_FAMILY}`;
      label = layoutCircleLabel(title, (text) => context.measureText(text).width / 100, minFontSize);
      labelCacheRef.current.set(key, label);
    }
    return label;
  }, []);

  const hoveredNodeId = hovered?.node?.id;
  const drawNode = useCallback((node: SessionMapGraphNode, context: CanvasRenderingContext2D, scale: number) => {
    const x = node.x!;
    const y = node.y!;
    const owner = sessionsById.get(node.sessionId);
    if (!owner) {
      return;
    }
    const isMatch = !query || matchesQuery(owner, query);
    context.globalAlpha = isMatch ? 1 : 0.15;
    context.textAlign = 'center';

    const agent = agentsByNodeId.get(node.id);
    const status = agent?.status ?? getStatus(owner);
    const isSelected = node.id === selectedSessionId;
    const color = agent ? palette[agent.status] : projectColors.get(node.projectKey) ?? DEFAULT_COLOR;
    // Whatever is going on now matters at any age.
    const isCurrent = agent ? agent.status === 'running' : status !== 'idle';
    const fill = mixColors(color, palette.faded, isCurrent ? 0 : getAgeFade(owner.lastActivity, Date.now()));
    fillCircle(context, x, y, node.radius, fill);
    const textColor = getContrast(fill, '#ffffff') >= getContrast(fill, DARK_TEXT) ? '#ffffff' : DARK_TEXT;

    const label = getLabel(context, agent?.name ?? owner.title, node.radius, scale);
    if (label) {
      context.font = `500 ${label.fontSize * node.radius}px ${FONT_FAMILY}`;
      context.textBaseline = 'middle';
      for (const line of label.lines) {
        drawText(context, line.text, x, y + line.y * node.radius, textColor);
      }
    }

    const drawRing = (distance: number, color: string) => {
      context.beginPath();
      context.arc(x, y, node.radius + distance, 0, 2 * Math.PI);
      context.lineWidth = 3;
      context.strokeStyle = color;
      context.stroke();
    };
    if (!agent && status !== 'idle') {
      drawRing(3.5, palette[status]);
      const mark = getBadge(node, scale);
      const markX = 2 * x - mark.x;
      fillCircle(context, markX, mark.y, mark.radius, palette[status]);
      context.font = `700 ${mark.radius * 1.4}px ${FONT_FAMILY}`;
      context.textBaseline = 'middle';
      drawText(context, STATUS_MARKS[status as SessionMapStatus], markX, mark.y + mark.radius * 0.08, '#ffffff');
    }
    if (isSelected) {
      drawRing(status === 'idle' ? 3.5 : 7.5, palette.selected);
    }

    const count = node.kind === 'session' ? subagents.get(node.id)?.length ?? 0 : 0;
    if (count > 0) {
      const badge = getBadge(node, scale);
      fillCircle(context, badge.x, badge.y, badge.radius + 1 / scale, palette.region);
      fillCircle(context, badge.x, badge.y, badge.radius, palette.badge);
      context.font = `600 ${badge.radius * (count > 9 ? 1.1 : 1.4)}px ${FONT_FAMILY}`;
      context.textBaseline = 'middle';
      drawText(context, count > 99 ? '99+' : String(count), badge.x, badge.y + badge.radius * 0.08, palette.badgeText);
    }
    context.globalAlpha = 1;
  }, [sessionsById, agentsByNodeId, subagents, getStatus, selectedSessionId, query, palette, projectColors, getLabel]);

  // Below the bubble, only for what matters now and only while its own text is too small to read.
  const drawTitles = useCallback((context: CanvasRenderingContext2D, scale: number) => {
    const titles = graphData.nodes.flatMap((node) => {
      const owner = sessionsById.get(node.sessionId);
      if (!owner || node.x === undefined || node.y === undefined) {
        return [];
      }
      const agent = agentsByNodeId.get(node.id);
      const status = agent ? 'idle' : getStatus(owner);
      const isPointedAt = node.id === hoveredNodeId || node.id === selectedSessionId;
      const isFound = Boolean(query) && matchesQuery(owner, query);
      const isShown = isPointedAt || (query ? isFound : status !== 'idle');
      const priority = isPointedAt ? 0 : status === 'waiting' ? 1 : status === 'unseen' ? 2 : status === 'running' ? 3 : 4;
      const title = agent?.name ?? owner.title;
      return isShown && !getLabel(context, title, node.radius, scale) ? [{
        text: title.length > MAX_TITLE_LENGTH ? `${title.slice(0, MAX_TITLE_LENGTH - 1)}…` : title,
        x: node.x,
        y: node.y + node.radius + 5 + 3 / scale,
        priority,
        border: isPointedAt || status === 'idle' ? palette.selected : palette[status],
      }] : [];
    }).sort((a, b) => a.priority - b.priority);

    context.font = `${11 / scale}px ${FONT_FAMILY}`;
    context.textAlign = 'center';
    context.textBaseline = 'top';
    // Two titles on top of each other are both unreadable: the more important one stays.
    const taken: Array<{ left: number; right: number; y: number }> = [];
    for (const { text, x, y, border } of titles) {
      const half = context.measureText(text).width / 2 + 5 / scale;
      if (taken.some((other) => x - half < other.right && x + half > other.left && Math.abs(y - other.y) < 18 / scale)) {
        continue;
      }
      taken.push({ left: x - half, right: x + half, y });
      // A tag in the colour of its bubble's ring, so that it cannot be taken for a neighbour's.
      context.beginPath();
      context.roundRect(x - half, y, half * 2, 17 / scale, 4 / scale);
      context.fillStyle = palette.halo;
      context.fill();
      context.lineWidth = 1.5 / scale;
      context.strokeStyle = border;
      context.stroke();
      drawText(context, text, x, y + 3.5 / scale, palette.text);
    }
  }, [graphData, sessionsById, agentsByNodeId, getStatus, selectedSessionId, hoveredNodeId, query, palette, getLabel]);

  const paintNodeArea = useCallback((
    node: SessionMapGraphNode, color: string, context: CanvasRenderingContext2D, scale: number,
  ) => {
    fillCircle(context, node.x!, node.y!, Math.max(node.radius, 9 / scale), color);
    if (node.kind === 'session' && (subagents.get(node.id)?.length ?? 0) > 0) {
      const badge = getBadge(node, scale);
      fillCircle(context, badge.x, badge.y, badge.radius, color);
    }
  }, [subagents]);

  const isHighlighted = useCallback((link: GraphLink) => hovered?.link === link || (hoveredNodeId !== undefined
    && (getLinkEndId(link.source) === hoveredNodeId || getLinkEndId(link.target) === hoveredNodeId)), [hovered, hoveredNodeId]);
  const getLinkColor = useCallback((link: GraphLink) => {
    if (isHighlighted(link)) {
      return palette.activeLine;
    }
    const isFound = (end: string | SessionMapGraphNode) => {
      const session = sessionsById.get(getLinkEndId(end));
      return session !== undefined && matchesQuery(session, query);
    };
    if (query && !isFound(link.source) && !isFound(link.target)) {
      return palette.dimLine;
    }
    return palette.strongLine;
  }, [isHighlighted, palette, query, sessionsById]);

  const trackPointer = (event: { clientX: number; clientY: number }) => {
    const bounds = containerRef.current?.getBoundingClientRect();
    if (bounds) {
      pointerRef.current = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    }
  };
  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    trackPointer(event);
    const { x, y } = pressedAtRef.current;
    // A drag, not the few pixels a finger moves during a tap.
    if (event.buttons !== 0 && Math.hypot(event.clientX - x, event.clientY - y) > 6) {
      isFollowingRef.current = false;
    }
    if (event.buttons === 0) {
      containerRef.current?.toggleAttribute('data-over-project', getProjectAt(event) !== null);
    }
  };

  const handleNodeClick = (node: SessionMapGraphNode, event: MouseEvent) => {
    trackPointer(event);
    const graph = graphRef.current;
    if (graph && node.kind === 'session' && (subagents.get(node.id)?.length ?? 0) > 0) {
      const badge = getBadge(node, graph.zoom());
      const point = graph.screen2GraphCoords(pointerRef.current.x, pointerRef.current.y);
      if (Math.hypot(point.x - badge.x, point.y - badge.y) <= badge.radius) {
        onToggleSubagents(node.id);
        return;
      }
    }
    onOpenSession(node.sessionId);
  };

  const describeHovered = (): ReactNode => {
    if (hovered?.node) {
      const session = sessionsById.get(hovered.node.sessionId);
      return session && (
        <SessionMapTooltip
          session={session}
          status={getStatus(session)}
          agent={agentsByNodeId.get(hovered.node.id)}
          subagentCount={subagents.get(session.id)?.length ?? 0}
          related={findRelatedSessions(session.id, links, sessionsById)}
        />
      );
    }
    if (!hovered?.link) {
      return null;
    }
    const getName = (id: string) => sessionsById.get(id)?.title ?? agentsByNodeId.get(id)?.name ?? '';
    return (
      <SessionMapTooltip
        parentLink={hovered.link.kind}
        sourceName={getName(getLinkEndId(hovered.link.source))}
        targetName={getName(getLinkEndId(hovered.link.target))}
      />
    );
  };
  const tooltip = describeHovered();

  return (
    <div
      ref={containerRef}
      role="img"
      aria-label={t('sessionMap.canvasLabel', { count: sessions.length })}
      className="relative h-full min-h-0 w-full touch-none overflow-hidden [&[data-over-project]_canvas]:!cursor-move"
      onPointerMove={handlePointerMove}
      onPointerDownCapture={handlePointerDown}
      // The map began to follow this finger before the hold was over; keep the rest of the gesture from it.
      onTouchMoveCapture={(event) => { if (draggedProjectKey !== null) event.stopPropagation(); }}
      onWheelCapture={() => { isFollowingRef.current = false; }}
      onPointerLeave={() => setHovered(null)}
    >
      {isReady && (
        <ForceGraph2D<SessionMapGraphNode, GraphLink>
          ref={graphRef}
          width={size.width}
          height={size.height}
          graphData={graphData}
          minZoom={0.1}
          maxZoom={6}
          // Pressing a project with the mouse drags it instead of the map.
          enablePanInteraction={(event: MouseEvent) => event.type !== 'mousedown' || projectDragRef.current === null}
          autoPauseRedraw={draggedProjectKey === null}
          d3AlphaMin={0.005}
          d3AlphaDecay={0.03}
          onEngineTick={() => { if (isFollowingRef.current) fit(0); }}
          onEngineStop={handleEngineStop}
          onRenderFramePre={drawRegions}
          onRenderFramePost={drawTitles}
          // Tells the library the real size, which it needs to end arrows at the edge.
          nodeRelSize={1}
          nodeVal={(node) => node.radius ** 2}
          nodeLabel=""
          nodeCanvasObject={drawNode}
          nodePointerAreaPaint={paintNodeArea}
          linkLabel=""
          linkVisibility={isParentLink}
          linkColor={getLinkColor}
          linkWidth={2}
          linkDirectionalArrowLength={8}
          linkDirectionalArrowRelPos={1}
          linkDirectionalArrowColor={getLinkColor}
          linkHoverPrecision={6}
          onNodeClick={handleNodeClick}
          onNodeHover={(node) => setHovered(node ? { node, ...pointerRef.current } : null)}
          onNodeDragEnd={(node) => {
            pin(node, true);
            writePositions(positionsRef.current!);
          }}
          onLinkHover={(link) => setHovered(link ? { link, ...pointerRef.current } : null)}
          onLinkClick={(link, event) => {
            trackPointer(event);
            setHovered({ link, ...pointerRef.current });
          }}
          onBackgroundClick={() => setHovered(null)}
        />
      )}

      {hovered && tooltip && (
        <div
          role="tooltip"
          className="pointer-events-none absolute z-10 max-w-[min(20rem,80%)] rounded-lg border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-lg"
          style={{
            ...(hovered.x > size.width / 2 ? { right: size.width - hovered.x + 14 } : { left: hovered.x + 14 }),
            ...(hovered.y > size.height / 2 ? { bottom: size.height - hovered.y + 14 } : { top: hovered.y + 14 }),
          }}
        >
          {tooltip}
        </div>
      )}

      <div className="pointer-events-none absolute left-3 top-3 hidden items-center gap-3 rounded-md bg-background/80 px-2 py-1 text-[11px] text-muted-foreground sm:flex">
        {t('sessionMap.age.title')}
        {ageSteps.map(({ key, fade }, index) => (
          <span key={key} className="flex items-center gap-1">
            <span
              aria-hidden="true"
              className="h-3 w-3 rounded-full"
              style={{ backgroundColor: mixColors(AGE_LEGEND_COLOR, palette.faded, fade) }}
            />
            {oldSessionDays > 0 && index === ageSteps.length - 1
              ? t('sessionMap.age.days', { count: oldSessionDays })
              : t(`sessionMap.age.${key}`)}
          </span>
        ))}
      </div>

      <div className="absolute bottom-3 right-3 flex gap-2">
        <button
          type="button"
          onClick={() => { isFollowingRef.current = true; loosen(); }}
          className="flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs text-muted-foreground shadow-sm hover:text-foreground"
        >
          <Shuffle className="h-3.5 w-3.5" />
          {t('sessionMap.rearrange')}
        </button>
        <button
          type="button"
          onClick={() => { isFollowingRef.current = true; fit(300); }}
          title={t('sessionMap.fit')}
          aria-label={t('sessionMap.fit')}
          className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground shadow-sm hover:text-foreground"
        >
          <Maximize className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
