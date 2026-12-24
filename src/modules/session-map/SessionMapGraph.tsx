import { Maximize, Shuffle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import ForceGraph2D, { type ForceGraphMethods } from 'react-force-graph-2d';

import { SessionMapTooltip } from '@/modules/session-map/SessionMapTooltip';
import { buildGraph, getProjectKey, matchesQuery } from '@/modules/session-map/utils/sessionMapGraph';
import {
  createCollideForce,
  createProjectForce,
  getHull,
  getLinkStrength,
  readPositions,
  writePositions,
} from '@/modules/session-map/utils/sessionMapLayout';
import { useTheme } from '@/shared/context/ThemeContext';
import type {
  BackgroundTaskStatus,
  SessionMapGraphNode,
  SessionMapLink,
  SessionMapPulls,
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
  links: SessionMapLink[];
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

// Status is also drawn as a shape (a mark, a ring), so colour is never the only sign.
// Regions and halos match the app's --muted and --background, which a canvas cannot read.
const PALETTES = {
  light: {
    region: '#ebe9e4', regionLabel: '#64748b', text: '#1e293b', halo: '#f7f6f3', strongLine: '#475569',
    faintLine: 'rgba(100,116,139,0.38)', dimLine: 'rgba(100,116,139,0.08)', activeLine: '#2563eb', selected: '#2563eb', badge: '#475569', badgeText: '#ffffff',
    waiting: '#d97706', running: '#15803d', idle: '#94a3b8', completed: '#94a3b8', failed: '#dc2626', stopped: '#64748b',
  },
  dark: {
    region: '#222224', regionLabel: '#94a3b8', text: '#e2e8f0', halo: '#141414', strongLine: '#cbd5e1',
    faintLine: 'rgba(148,163,184,0.32)', dimLine: 'rgba(148,163,184,0.07)', activeLine: '#60a5fa', selected: '#60a5fa', badge: '#cbd5e1', badgeText: '#0b0f19',
    waiting: '#d97706', running: '#16a34a', idle: '#64748b', completed: '#64748b', failed: '#ef4444', stopped: '#475569',
  },
} satisfies Record<string, Record<SessionMapStatus | BackgroundTaskStatus | string, string>>;

const FONT_FAMILY = 'system-ui, sans-serif';
const REGION_PADDING = 18;
const FIT_PADDING = 50;
/** Zoomed in this far, every session shows its title. */
const TITLE_SCALE = 1.5;
const MAX_FIT_SCALE = 2.4;
const MAX_TITLE_LENGTH = 32;

const getLinkEndId = (end: string | SessionMapGraphNode): string => (typeof end === 'object' ? end.id : end);

/** The badge sits on the upper right edge; it grows as the map shrinks, but never covers its node. */
function getBadge(node: SessionMapGraphNode, scale: number) {
  return {
    x: node.x! + node.radius * 0.8,
    y: node.y! - node.radius * 0.8,
    radius: Math.min(Math.max(4.5, 7 / scale), Math.max(4.5, node.radius * 0.7)),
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
  links,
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
  const nodeCacheRef = useRef(new Map<string, SessionMapGraphNode>());
  const positionsRef = useRef<Record<string, [number, number]> | null>(null);
  positionsRef.current ??= readPositions();
  // The view shows the whole map until the user pans or zooms; the fit and rearrange buttons bring that back.
  const isFollowingRef = useRef(true);
  const isReady = size.width > 0 && size.height > 0;

  const sessionsById = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);
  const agentsByNodeId = useMemo(() => new Map<string, SessionMapSubagent>([...subagents].flatMap(([sessionId, agents]) =>
    agents.map((agent) => [`${sessionId}/${agent.id}`, agent] as const))), [subagents]);

  // Handing the canvas a new graph restarts its simulation, so that only
  // happens when what is on the map changes, not with every title or state.
  const graphKey = JSON.stringify([
    sessions.map((session) => [session.id, session.messageCount]),
    links.flatMap((link) => (link.kind === 'time' ? [] : [[link.source, link.target, link.kind, link.weight.toFixed(1)]])),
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
    graph.d3Force('charge')?.strength(-45).distanceMax(220);
    graph.d3Force('project', createProjectForce(() => pullsRef.current.project) as never);
    graph.d3Force('collide', createCollideForce() as never);
    graph.d3Force('link')
      ?.distance((link: GraphLink) => (link.kind === 'subagent' ? 26 : 55))
      .strength((link: GraphLink) => getLinkStrength(link, pullsRef.current));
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
    graphRef.current?.d3Force('link')?.strength((link: GraphLink) => getLinkStrength(link, pulls));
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

  const savePositions = (nodes: SessionMapGraphNode[]) => {
    for (const node of nodes) {
      if (node.kind === 'session' && node.x !== undefined && node.y !== undefined) {
        node.fx = node.x;
        node.fy = node.y;
        positionsRef.current![node.id] = [Math.round(node.x), Math.round(node.y)];
      }
    }
    writePositions(positionsRef.current!);
  };

  const handleEngineStop = () => {
    if (isFollowingRef.current) {
      fit(0);
    }
    if (!isIndexing) {
      savePositions(graphData.nodes);
    }
  };

  const drawRegions = useCallback((context: CanvasRenderingContext2D, scale: number) => {
    const regions = new Map<string, { name: string; points: Array<{ x: number; y: number }> }>();
    for (const node of graphData.nodes) {
      const session = sessionsById.get(node.id);
      if (!session || node.x === undefined || node.y === undefined) {
        continue;
      }
      const region = regions.get(getProjectKey(session)) ?? { name: session.projectName, points: [] };
      // Two points per node, so that a lone session still has an outline.
      region.points.push({ x: node.x - node.radius, y: node.y }, { x: node.x + node.radius, y: node.y });
      regions.set(getProjectKey(session), region);
    }
    context.lineJoin = 'round';
    context.lineCap = 'round';
    for (const { points } of regions.values()) {
      context.beginPath();
      getHull(points).forEach(({ x, y }, index) => (index === 0 ? context.moveTo(x, y) : context.lineTo(x, y)));
      context.closePath();
      context.fillStyle = palette.region;
      context.strokeStyle = palette.region;
      context.lineWidth = REGION_PADDING * 2;
      context.fill();
      context.stroke();
    }
    context.font = `600 ${12 / scale}px ${FONT_FAMILY}`;
    context.textAlign = 'center';
    context.textBaseline = 'bottom';
    context.lineWidth = 3 / scale;
    for (const { name, points } of regions.values()) {
      const xs = points.map(({ x }) => x);
      const top = Math.min(...points.map(({ y }) => y)) - REGION_PADDING - 2 / scale;
      drawText(context, name, (Math.min(...xs) + Math.max(...xs)) / 2, top, palette.regionLabel, palette.halo);
    }
  }, [graphData, sessionsById, palette]);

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
    fillCircle(context, x, y, node.radius, palette[status]);
    if (status === 'running' || isSelected) {
      context.beginPath();
      context.arc(x, y, node.radius + 3, 0, 2 * Math.PI);
      context.lineWidth = isSelected ? 2.5 : 1.5;
      context.strokeStyle = isSelected ? palette.selected : palette.running;
      context.stroke();
    }
    if (status === 'waiting') {
      context.font = `700 ${node.radius * 1.5}px ${FONT_FAMILY}`;
      context.textBaseline = 'middle';
      drawText(context, '!', x, y + node.radius * 0.1, '#ffffff');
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
  }, [sessionsById, agentsByNodeId, subagents, getStatus, selectedSessionId, query, palette]);

  // After all nodes, so that no title disappears behind a neighbour.
  const drawTitles = useCallback((context: CanvasRenderingContext2D, scale: number) => {
    context.font = `${11 / scale}px ${FONT_FAMILY}`;
    context.textAlign = 'center';
    context.textBaseline = 'top';
    context.lineWidth = 3 / scale;
    const titles = graphData.nodes.flatMap((node) => {
      const owner = sessionsById.get(node.sessionId);
      if (!owner || node.x === undefined || node.y === undefined) {
        return [];
      }
      const agent = agentsByNodeId.get(node.id);
      const status = agent ? 'idle' : getStatus(owner);
      const isPointedAt = node.id === hoveredNodeId || node.id === selectedSessionId;
      const isFound = Boolean(query) && matchesQuery(owner, query);
      const isShown = isPointedAt || (query ? isFound : status !== 'idle' || scale >= TITLE_SCALE);
      const priority = isPointedAt ? 0 : status === 'waiting' ? 1 : status === 'running' ? 2 : 3;
      const title = agent?.name ?? owner.title;
      return isShown ? [{
        text: title.length > MAX_TITLE_LENGTH ? `${title.slice(0, MAX_TITLE_LENGTH - 1)}…` : title,
        x: node.x,
        y: node.y + node.radius + 4 + 1 / scale,
        priority,
      }] : [];
    }).sort((a, b) => a.priority - b.priority);

    // Two titles on top of each other are both unreadable: the more important one stays.
    const taken: Array<{ left: number; right: number; y: number }> = [];
    for (const { text, x, y } of titles) {
      const half = context.measureText(text).width / 2;
      if (taken.some((other) => x - half < other.right && x + half > other.left && Math.abs(y - other.y) < 13 / scale)) {
        continue;
      }
      taken.push({ left: x - half, right: x + half, y });
      drawText(context, text, x, y, palette.text, palette.halo);
    }
  }, [graphData, sessionsById, agentsByNodeId, getStatus, selectedSessionId, hoveredNodeId, query, palette]);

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
    return link.kind === 'fork' || link.kind === 'subagent' ? palette.strongLine : palette.faintLine;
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
        />
      );
    }
    if (!hovered?.link) {
      return null;
    }
    const sourceId = getLinkEndId(hovered.link.source);
    const targetId = getLinkEndId(hovered.link.target);
    // Lines between the same two sessions lie on top of each other, so name every reason.
    const reasons = graphData.links.filter((link) => {
      const ends = [getLinkEndId(link.source), getLinkEndId(link.target)];
      return link.kind !== 'time' && ends.includes(sourceId) && ends.includes(targetId);
    });
    const getName = (id: string) => sessionsById.get(id)?.title ?? agentsByNodeId.get(id)?.name ?? '';
    return <SessionMapTooltip reasons={reasons} sourceName={getName(sourceId)} targetName={getName(targetId)} />;
  };
  const tooltip = describeHovered();

  return (
    <div
      ref={containerRef}
      role="img"
      aria-label={t('sessionMap.canvasLabel', { count: sessions.length })}
      className="relative h-full min-h-0 w-full overflow-hidden"
      onPointerMove={handlePointerMove}
      onPointerDownCapture={(event) => { pressedAtRef.current = { x: event.clientX, y: event.clientY }; }}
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
          d3AlphaMin={0.005}
          d3AlphaDecay={0.03}
          onEngineTick={() => { if (isFollowingRef.current) fit(0); }}
          onEngineStop={handleEngineStop}
          onRenderFramePre={drawRegions}
          onRenderFramePost={drawTitles}
          nodeLabel=""
          nodeCanvasObject={drawNode}
          nodePointerAreaPaint={paintNodeArea}
          linkLabel=""
          linkVisibility={(link) => link.kind !== 'time'}
          linkColor={getLinkColor}
          linkWidth={(link) => (link.kind === 'fork' || link.kind === 'subagent' ? 1.8 : 0.6 + link.weight * 1.4)}
          linkLineDash={(link) => (link.kind === 'files' ? [3, 3] : null)}
          linkDirectionalArrowLength={(link) => (link.kind === 'fork' ? 8 : link.kind === 'subagent' ? 5 : 0)}
          linkDirectionalArrowRelPos={1}
          linkDirectionalArrowColor={getLinkColor}
          linkHoverPrecision={6}
          onNodeClick={handleNodeClick}
          onNodeHover={(node) => setHovered(node ? { node, ...pointerRef.current } : null)}
          onNodeDragEnd={(node) => savePositions([node])}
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
