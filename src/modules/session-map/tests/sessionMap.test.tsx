import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { forwardRef, useImperativeHandle } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { SessionMap } from '@/modules/session-map';
import { api } from '@/shared/api';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { SessionMapData, SessionMapGraphNode, SessionMapLink, SessionMapSession } from '@/shared/types';

// jsdom has no canvas: this stands in for the graph library and records what it was given.
type GraphProps = {
  graphData: { nodes: SessionMapGraphNode[]; links: SessionMapLink[] };
  onNodeClick: (node: SessionMapGraphNode, event: { clientX: number; clientY: number }) => void;
  onNodeHover: (node: SessionMapGraphNode | null) => void;
  linkVisibility: (link: Pick<SessionMapLink, 'kind'>) => boolean;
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
  id, title: `Title ${id}`, provider: 'codex', projectId: 'p1', projectName: 'App', createdAt: null, lastActivity: new Date().toISOString(),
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
  projectLinks: [],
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
  expect(screen.getByRole('button', { name: /Unseen\s*1/ }).getAttribute('aria-pressed')).toBe('true');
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

  const edge = quiet.radius * 0.75;
  act(() => graphProps().onNodeClick(quiet, { clientX: 100 + edge, clientY: 100 - edge }));
  expect(onOpenSession).toHaveBeenCalledTimes(1);
  expect(nodeIds()).toEqual(['busy', 'asking', 'quiet', 'quiet/x']);
});

test('unfolding subagents makes room only for a while', async () => {
  await renderMap();
  const [busy, asking, quiet] = graphProps().graphData.nodes;
  [busy, asking, quiet].forEach((node, index) => Object.assign(node, { x: index * 100, y: 0 }));
  act(() => graphProps().onEngineStop());
  const saved = localStorage.getItem('sessionMap.layout.2');
  const clickBadge = () => act(() => graphProps().onNodeClick(quiet, {
    clientX: quiet.x! + quiet.radius * 0.75, clientY: quiet.y! - quiet.radius * 0.75,
  }));

  clickBadge();
  expect([busy.fx, asking.fx, quiet.fx]).toEqual([undefined, 100, undefined]);
  busy.x = -40;
  act(() => graphProps().onEngineStop());
  expect(localStorage.getItem('sessionMap.layout.2')).toBe(saved);

  clickBadge();
  expect([busy.x, busy.fx]).toEqual([0, 0]);
});

test('only forks and subagents have a line', async () => {
  await renderMap();
  const kinds = ['fork', 'subagent', 'topic', 'files', 'time'] as const;
  expect(kinds.filter((kind) => graphProps().linkVisibility({ kind }))).toEqual(['fork', 'subagent']);
});

test('hovering a session tells what it sits close to and why', async () => {
  await renderMap();
  act(() => graphProps().onNodeHover(graphProps().graphData.nodes[0]));
  const tooltip = screen.getByRole('tooltip').textContent;
  expect(tooltip).toContain('Close to');
  expect(tooltip).toContain('Title quiet');
  expect(tooltip).toContain('Similar topic (72%)');
  expect(tooltip).toContain('3 shared files: login.ts');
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
  expect(localStorage.getItem('sessionMap.layout.2')).toBeNull();
});

test('a settled layout is saved and pinned, and moving a slider loosens it', async () => {
  await renderMap();
  const { nodes } = graphProps().graphData;
  nodes.forEach((node, index) => Object.assign(node, { x: index, y: index }));
  act(() => graphProps().onEngineStop());
  expect(JSON.parse(localStorage.getItem('sessionMap.layout.2')!)).toEqual({ busy: [0, 0], asking: [1, 1], quiet: [2, 2] });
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

test('old sessions are not on the map, unless something is going on in them', async () => {
  const old = { lastActivity: '2020-01-01T00:00:00Z' };
  await renderMap({ ...MAP, nodes: [session('recent'), session('old', old), session('busy', old), session('asks', { ...old, isAwaitingAnswer: true })] });
  expect(graphProps().graphData.nodes.map(({ id }) => id).sort()).toEqual(['asks', 'busy', 'recent']);
});

test('a map with only old sessions says where they are', async () => {
  await renderMap({ ...MAP, nodes: [session('old', { lastActivity: '2020-01-01T00:00:00Z' })], links: [] });
  expect(screen.getByText(/sessionMap.onlyOld|in the sidebar/, { selector: '[role=status]' })).toBeTruthy();
});

test('the age setting decides which sessions are old, and the date filter follows it', async () => {
  const daysAgo = (days: number) => ({ lastActivity: new Date(Date.now() - days * 86_400_000).toISOString() });
  const ids = () => graphProps().graphData.nodes.map(({ id }) => id).sort();
  const ages = () => [...screen.getByLabelText<HTMLSelectElement>('Last active').options].map(({ text }) => text);
  await renderMap({ ...MAP, nodes: [session('a', daysAgo(3)), session('b', daysAgo(10)), session('c', daysAgo(100))], links: [] });
  expect(ids()).toEqual(['a']);
  expect(ages()).toEqual(['Last 5 days', 'Last 24 hours']);

  act(() => writeUserPreference('oldSessionDays', 14));
  expect(ids()).toEqual(['a', 'b']);
  expect(ages()).toEqual(['Last 14 days', 'Last 24 hours', 'Last 7 days']);

  act(() => writeUserPreference('oldSessionDays', 0));
  expect(ids()).toEqual(['a', 'b', 'c']);
  expect(ages()).toEqual(['Any time', 'Last 24 hours', 'Last 7 days', 'Last 30 days']);
  resetUserPreferences();
});
