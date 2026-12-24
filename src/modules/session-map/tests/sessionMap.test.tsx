import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { forwardRef, useImperativeHandle } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { SessionMap } from '@/modules/session-map';
import { api } from '@/shared/api';
import type { SessionMapData, SessionMapGraphNode, SessionMapLink, SessionMapSession } from '@/shared/types';

// jsdom has no canvas: this stands in for the graph library and records what it was given.
type GraphProps = {
  graphData: { nodes: SessionMapGraphNode[]; links: SessionMapLink[] };
  onNodeClick: (node: SessionMapGraphNode, event: { clientX: number; clientY: number }) => void;
  onLinkHover: (link: SessionMapLink | null) => void;
  onEngineStop: () => void;
};
const graph = vi.hoisted(() => ({ props: null as unknown }));
const graphProps = () => graph.props as GraphProps;

vi.mock('react-force-graph-2d', () => ({
  default: forwardRef((props: unknown, ref) => {
    graph.props = props;
    useImperativeHandle(ref, () => {
      const force = { strength: () => force, distance: () => force, distanceMax: () => force };
      return {
        d3Force: () => force,
        d3ReheatSimulation: () => undefined,
        zoom: () => 1,
        zoomToFit: () => undefined,
        centerAt: () => undefined,
        graph2ScreenCoords: (x: number, y: number) => ({ x, y }),
        screen2GraphCoords: (x: number, y: number) => ({ x, y }),
      };
    });
    return null;
  }),
}));

const BUSY = new Set(['busy']);
vi.mock('@/shared/context/SessionProtectionContext', () => ({ useBusySessionIdSet: () => BUSY }));
vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));

const session = (id: string, fields: Partial<SessionMapSession> = {}): SessionMapSession => ({
  id, title: `Title ${id}`, provider: 'codex', projectId: 'p1', projectName: 'App', lastActivity: '2026-01-10T00:00:00Z',
  messageCount: 4, isAwaitingAnswer: false, subagents: [], ...fields,
});
const MAP: SessionMapData = {
  nodes: [
    session('busy'),
    session('asking', { projectId: 'p2', projectName: 'Shop' }),
    session('quiet', { subagents: [{ id: 'x', name: 'Explorer', status: 'completed' }] }),
  ],
  links: [
    { source: 'busy', target: 'quiet', kind: 'topic', weight: 0.72 },
    { source: 'busy', target: 'quiet', kind: 'files', weight: 0.5, files: ['/work/app/src/deep/login.ts'], sharedFileCount: 3 },
  ],
  indexing: { pending: 0, topicsAvailable: true },
};
const ATTENTION = new Set(['asking']);

const nodeIds = () => graphProps().graphData.nodes.map(({ id }) => id);
const respond = (data: SessionMapData) => new Response(JSON.stringify({ success: true, data }));

async function renderMap(data = MAP) {
  vi.spyOn(api, 'sessionMap').mockImplementation(async () => respond(data));
  const onOpenSession = vi.fn();
  render(<SessionMap selectedSessionId={null} attentionSessionIds={ATTENTION} onOpenSession={onOpenSession} />);
  await waitFor(() => expect(graph.props).not.toBeNull());
  return onOpenSession;
}

beforeEach(() => {
  graph.props = null;
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: () => void) {}
    observe() { this.callback(); }
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
});

test('the legend counts each state and hides it when switched off', async () => {
  await renderMap();
  expect(nodeIds()).toEqual(['busy', 'asking', 'quiet']);
  fireEvent.click(screen.getByRole('button', { name: /Idle\s*1/ }));
  expect(nodeIds()).toEqual(['busy', 'asking']);
  expect(screen.getByRole('button', { name: /Waiting for me\s*1/ }).getAttribute('aria-pressed')).toBe('true');
});

test('the project filter leaves only that project', async () => {
  await renderMap();
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'p2' } });
  expect(nodeIds()).toEqual(['asking']);
});

test('clicking a node opens it, clicking its badge unfolds the subagents instead', async () => {
  const onOpenSession = await renderMap();
  const quiet = graphProps().graphData.nodes[2];
  Object.assign(quiet, { x: 100, y: 100 });

  act(() => graphProps().onNodeClick(quiet, { clientX: 100, clientY: 100 }));
  expect(onOpenSession).toHaveBeenCalledWith('quiet');

  const edge = quiet.radius * 0.8;
  act(() => graphProps().onNodeClick(quiet, { clientX: 100 + edge, clientY: 100 - edge }));
  expect(onOpenSession).toHaveBeenCalledTimes(1);
  expect(nodeIds()).toEqual(['busy', 'asking', 'quiet', 'quiet/x']);
});

test('hovering a line gives every reason the two sessions are linked', async () => {
  await renderMap();
  act(() => graphProps().onLinkHover(graphProps().graphData.links[0]));
  const tooltip = screen.getByRole('tooltip').textContent;
  expect(tooltip).toContain('Similar topic (72%)');
  expect(tooltip).toContain('3 shared files');
  expect(tooltip).toContain('…/src/deep/login.ts');
  expect(tooltip).toContain('and 2 more');
});

test('Enter in the search field opens the first match', async () => {
  const onOpenSession = await renderMap();
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'shop' } });
  expect(nodeIds()).toHaveLength(3);
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(onOpenSession).toHaveBeenCalledWith('asking');
});

test('the settled layout is remembered, but not while sessions are still being read', async () => {
  await renderMap({ ...MAP, indexing: { pending: 2, topicsAvailable: true } });
  expect(screen.getByText('Reading sessions: 2 left')).toBeTruthy();
  graphProps().graphData.nodes.forEach((node, index) => Object.assign(node, { x: index, y: index }));
  act(() => graphProps().onEngineStop());
  expect(localStorage.getItem('sessionMap.positions')).toBeNull();
});

test('a settled layout is saved and pinned, and moving a slider loosens it', async () => {
  await renderMap();
  const { nodes } = graphProps().graphData;
  nodes.forEach((node, index) => Object.assign(node, { x: index, y: index }));
  act(() => graphProps().onEngineStop());
  expect(JSON.parse(localStorage.getItem('sessionMap.positions')!)).toEqual({ busy: [0, 0], asking: [1, 1], quiet: [2, 2] });
  expect(nodes[1].fx).toBe(1);

  fireEvent.click(screen.getByRole('button', { name: 'What pulls sessions together' }));
  fireEvent.change(screen.getByRole('slider', { name: /Similar topic/ }), { target: { value: '2' } });
  expect(nodes[1].fx).toBeUndefined();
  expect(JSON.parse(localStorage.getItem('sessionMap.pulls')!).topic).toBe(2);
});

test('a map that cannot be loaded says so', async () => {
  vi.spyOn(api, 'sessionMap').mockRejectedValue(new Error('down'));
  render(<SessionMap selectedSessionId={null} attentionSessionIds={ATTENTION} onOpenSession={vi.fn()} />);
  expect(await screen.findByText('The session map could not be loaded.')).toBeTruthy();
});
