import { beforeEach, describe, expect, test } from 'vitest';

import { AGE_STEPS, getAgeFade, getContrast, mixColors } from '@/modules/session-map/utils/sessionMapColors';
import { assignProjectColors, buildGraph, filterSessions, getSessionStatus, matchesQuery } from '@/modules/session-map/utils/sessionMapGraph';
import { getFontStep, layoutCircleLabel } from '@/modules/session-map/utils/sessionMapLabel';
import {
  createCollideForce, createProjectForce, findProjectAt, getHull, getLinkStrength, placeProjects, readPositions, writePositions,
} from '@/modules/session-map/utils/sessionMapLayout';
import type { SessionMapGraphNode, SessionMapSession } from '@/shared/types';

const session = (id: string, fields: Partial<SessionMapSession> = {}): SessionMapSession => ({
  id, title: `Title ${id}`, provider: 'claude', projectId: 'p1', projectName: 'App', createdAt: null, lastActivity: '2026-01-10T00:00:00Z',
  messageCount: 4, isAwaitingAnswer: false, subagents: [], ...fields,
});
const node = (id: string, x: number, y: number, projectKey = 'p'): SessionMapGraphNode =>
  ({ id, kind: 'session', sessionId: id, projectKey, radius: 8, x, y, vx: 0, vy: 0 });
const build = (fields: Partial<Parameters<typeof buildGraph>[0]>) => buildGraph({
  sessions: [], links: [], expandedSessionIds: new Set(), subagents: new Map(), positions: {}, cache: new Map(), ...fields,
});

beforeEach(() => localStorage.clear());

test('only a question means waiting; other activity is unseen once the session has stopped', () => {
  const has = new Set(['a']);
  const none = new Set<string>();
  expect(getSessionStatus(session('a', { isAwaitingAnswer: true }), none, has)).toBe('waiting');
  expect(getSessionStatus(session('a'), has, has)).toBe('running');
  expect(getSessionStatus(session('a'), has, none)).toBe('unseen');
  expect(getSessionStatus(session('a'), none, none)).toBe('idle');
});

test('search needs every word, in the title or the project', () => {
  expect(matchesQuery(session('a', { title: 'Fix Login' }), 'login app')).toBe(true);
  expect(matchesQuery(session('a', { title: 'Fix Login' }), 'login shop')).toBe(false);
});

test('filters combine project, status and age', () => {
  const sessions = [
    session('a'), session('b', { projectId: 'p2' }), session('c', { lastActivity: '2025-01-01T00:00:00Z' }), session('d', { lastActivity: null }),
  ];
  const now = Date.parse('2026-01-11T00:00:00Z');
  const ids = (projectKey: string, maxAgeDays: number | null, statuses: Array<'running' | 'idle'> = ['running', 'idle']) =>
    filterSessions(sessions, { projectKey, maxAgeDays, statuses: new Set(statuses) }, ({ id }) => (id === 'a' ? 'running' : 'idle'), now)
      .map(({ id }) => id);
  expect(ids('', null)).toEqual(['a', 'b', 'c', 'd']);
  expect(ids('p1', 7)).toEqual(['a']);
  expect(ids('', null, ['running'])).toEqual(['a']);
});

test('a new project never changes the colours of the others', () => {
  const old = [
    session('a', { projectId: 'z', createdAt: '2026-01-01' }),
    session('b', { projectId: 'm', createdAt: '2026-01-02' }),
  ];
  const before = assignProjectColors(old);
  const after = assignProjectColors([session('c', { projectId: 'a', createdAt: '2026-01-03' }), ...old]);
  expect(after.get('z')).toBe(before.get('z'));
  expect(after.get('m')).toBe(before.get('m'));
  expect(new Set(after.values()).size).toBe(3);
});

test('bubbles fade in steps with age, and an unknown age counts as old', () => {
  const now = Date.parse('2026-02-01T00:00:00Z');
  const fades = ['2026-01-31T12:00:00Z', '2026-01-28T00:00:00Z', '2026-01-10T00:00:00Z', '2025-06-01T00:00:00Z', null]
    .map((lastActivity) => getAgeFade(lastActivity, now));
  expect(fades).toEqual([...AGE_STEPS.map(({ fade }) => fade), AGE_STEPS[3].fade]);
});

test('names stay readable on every project colour at every age, light and dark', () => {
  const colors = new Set(assignProjectColors(Array.from({ length: 12 }, (_, index) =>
    session(String(index), { projectId: `p${index}` }))).values());
  expect(colors.size).toBe(12);
  for (const faded of ['#cfccc5', '#36373b']) {
    for (const { fade } of AGE_STEPS) {
      for (const color of colors) {
        const fill = mixColors(color, faded, fade);
        expect(Math.max(getContrast(fill, '#ffffff'), getContrast(fill, '#1e293b')), `${color} at ${fade}`).toBeGreaterThan(3.8);
      }
    }
  }
});

describe('layoutCircleLabel', () => {
  // Every character half as wide as the font is high.
  const measure = (text: string) => text.length * 0.5;
  const fits = ({ fontSize, lines }: ReturnType<typeof layoutCircleLabel>) => lines.every(({ text, y }) =>
    Math.hypot(measure(text) * fontSize / 2, Math.abs(y) + fontSize / 2) <= 1);

  test('wraps whole words, larger when there is less to say', () => {
    const short = layoutCircleLabel('/login', measure);
    const long = layoutCircleLabel('Check local Nabicat debugging', measure);
    expect(short.lines.map(({ text }) => text)).toEqual(['/login']);
    expect(long.lines.map(({ text }) => text).join(' ')).toBe('Check local Nabicat debugging');
    expect(short.fontSize).toBeGreaterThan(long.fontSize);
    expect(fits(short) && fits(long)).toBe(true);
  });

  test('a larger minimum cuts the end, not a word at the start', () => {
    const label = layoutCircleLabel('Investigate empty search results', measure, 0.31);
    expect(label.lines[0].text).toMatch(/^Inv/);
    expect(label.lines.slice(0, -1).some(({ text }) => text.includes('…'))).toBe(false);
    expect(fits(label)).toBe(true);
    expect(getFontStep(0.29)).toBe(0.31);
    expect(getFontStep(0.5)).toBeNull();
  });

  test('cuts off what cannot fit, long titles and long words alike', () => {
    for (const title of ['word '.repeat(60), 'x'.repeat(80), `see ${'y'.repeat(80)} now`]) {
      const label = layoutCircleLabel(title, measure);
      expect(label.lines.some(({ text }) => text.endsWith('…'))).toBe(true);
      expect(fits(label)).toBe(true);
    }
  });
});

describe('buildGraph', () => {
  test('remembered sessions are pinned, and a newcomer starts among its project', () => {
    const { nodes } = build({
      sessions: [session('a'), session('b'), session('new'), session('far', { projectId: 'p2' })],
      positions: { a: [0, 0], b: [10, 20], far: [900, 900] },
    });
    expect(nodes[0]).toMatchObject({ x: 0, y: 0, fx: 0, fy: 0 });
    expect(nodes[2]).toMatchObject({ x: 5, y: 10 });
    expect(nodes[2].fx).toBeUndefined();
  });

  test('links to hidden sessions are dropped, and the originals stay untouched', () => {
    const links = [
      { source: 'a', target: 'b', kind: 'topic' as const, weight: 0.5 },
      { source: 'a', target: 'hidden', kind: 'topic' as const, weight: 0.5 },
    ];
    const graph = build({ sessions: [session('a'), session('b')], links });
    expect(graph.links).toEqual([links[0]]);
    expect(graph.links[0]).not.toBe(links[0]);
  });

  test('an expanded session gets a child per subagent, nested ones under the agent that launched them', () => {
    const agents = [
      { id: 'x', name: 'X', status: 'running' as const },
      { id: 'y', name: 'Y', status: 'running' as const, parentId: 'x' },
    ];
    const input = { sessions: [session('a')], subagents: new Map([['a', agents]]) };
    expect(build(input).nodes).toHaveLength(1);
    const { nodes, links } = build({ ...input, expandedSessionIds: new Set(['a']) });
    expect(nodes.map(({ id }) => id)).toEqual(['a', 'a/x', 'a/y']);
    expect(links.map(({ source, target }) => [source, target])).toEqual([['a', 'a/x'], ['a/x', 'a/y']]);
  });

  test('unfolded subagents take free places near their session, and a new one after it moved', () => {
    const agents = Array.from({ length: 12 }, (_, index) => ({ id: `${index}`, name: 'X', status: 'running' as const }));
    const cache = new Map<string, SessionMapGraphNode>();
    const input = {
      sessions: [session('a'), session('b'), session('c', { projectId: 'p2' })],
      positions: { a: [0, 0], b: [60, 0], c: [0, 120] } as Record<string, [number, number]>,
      subagents: new Map([['a', agents]]), expandedSessionIds: new Set(['a']), cache,
    };
    const { nodes } = build(input);
    expect(nodes).toHaveLength(15);
    nodes.forEach((first, index) => nodes.slice(index + 1).forEach((second) => {
      expect(Math.hypot(first.x! - second.x!, first.y! - second.y!)).toBeGreaterThan(first.radius + second.radius);
    }));
    expect(nodes.slice(3).every(({ x, fx }) => fx === x)).toBe(true);

    build({ ...input, expandedSessionIds: new Set() });
    Object.assign(cache.get('a')!, { x: 5000, fx: 5000 });
    expect(build(input).nodes[3].x!).toBeGreaterThan(4800);
  });

  test('the same node object comes back, which is where the position lives', () => {
    const cache = new Map<string, SessionMapGraphNode>();
    const [first] = build({ sessions: [session('a')], cache }).nodes;
    expect(build({ sessions: [session('a', { messageCount: 400 })], cache }).nodes[0]).toBe(first);
  });
});

describe('layout', () => {
  test('the sliders scale their own kind, and topics pull harder than files, files harder than time', () => {
    const pulls = { project: 1, topic: 1, files: 1, time: 1 };
    const strength = (kind: 'topic' | 'files' | 'time', override = {}) => getLinkStrength({ kind, weight: 0.5 }, { ...pulls, ...override });
    expect(strength('topic')).toBeGreaterThan(strength('files'));
    expect(strength('files')).toBeGreaterThan(strength('time'));
    expect(strength('topic', { topic: 0 })).toBe(0);
    expect(strength('files', { topic: 0 })).toBe(strength('files'));
  });

  test('the project pull draws members together and pushes overlapping projects apart', () => {
    const together = [node('a', -100, 0), node('b', 100, 0)];
    const force = createProjectForce(() => 1, () => [], () => false);
    force.initialize(together);
    force(1);
    expect(together[0].vx!).toBeGreaterThan(0);
    expect(together[1].vx!).toBeLessThan(0);

    const apart = [node('a', -5, 0, 'p'), node('b', 5, 0, 'q')];
    force.initialize(apart);
    force(1);
    expect(apart[0].vx!).toBeLessThan(0);
    expect(apart[1].vx!).toBeGreaterThan(0);
  });

  test('overlapping circles separate, distant ones are left alone', () => {
    const nodes = [node('a', 0, 0), node('b', 4, 0), node('c', 300, 0)];
    const force = createCollideForce();
    force.initialize(nodes);
    force(1);
    expect(nodes[0].vx!).toBeLessThan(0);
    expect(nodes[1].vx!).toBeGreaterThan(0);
    expect(nodes[2].vx).toBe(0);
  });

  test('the hull goes around the outside only', () => {
    const corners = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
    const hull = getHull([...corners, { x: 5, y: 5 }, { x: 5, y: 0 }]);
    expect(hull).toHaveLength(4);
    expect(hull).toEqual(expect.arrayContaining(corners));
  });

  test('a project is found by its region, the padding around it and its name; the topmost one wins', () => {
    const square = (projectKey: string, left: number) => ({
      projectKey,
      hull: [{ x: left, y: 0 }, { x: left + 100, y: 0 }, { x: left + 100, y: 100 }, { x: left, y: 100 }],
      label: { left: left + 30, right: left + 70, top: -40, bottom: -25 },
    });
    const regions = [square('a', 0), square('b', 90)];
    const at = (x: number, y: number) => findProjectAt(regions, { x, y }, 10);
    expect([at(50, 50), at(-8, 50), at(50, -30), at(95, 50)]).toEqual(['a', 'a', 'a', 'b']);
    expect([at(-12, 50), at(50, -18), at(20, -30)]).toEqual([null, null, null]);
  });

  test('positions survive a reload, and damaged storage is ignored', () => {
    writePositions({ a: [1, 2] });
    expect(readPositions()).toEqual({ a: [1, 2] });
    localStorage.setItem('sessionMap.layout.2', '{"a":[1,2],"b":["x"],"c":null}');
    expect(readPositions()).toEqual({ a: [1, 2] });
    localStorage.setItem('sessionMap.layout.2', 'broken');
    expect(readPositions()).toEqual({});
  });
});

describe('placing projects', () => {
  const projects = Array.from({ length: 10 }, (_, index) => ({ key: `p${index}`, radius: 60 + index * 12 }));
  const links = [
    { source: 'p0', target: 'p9', weight: 1 }, { source: 'p4', target: 'p0', weight: 0.7 }, { source: 'p0', target: 'p6', weight: 0.7 },
    { source: 'p2', target: 'p3', weight: 0.1 },
  ];
  const gap = (places: Map<string, { x: number; y: number }>, a: string, b: string) => {
    const radius = (key: string) => projects.find((project) => project.key === key)!.radius;
    return Math.hypot(places.get(a)!.x - places.get(b)!.x, places.get(a)!.y - places.get(b)!.y) - radius(a) - radius(b);
  };

  test('related projects end up nearest, whatever order they come in, and none overlap', () => {
    const places = placeProjects(projects, links);
    const nearest = projects.map(({ key }) => key).filter((key) => key !== 'p0')
      .sort((a, b) => gap(places, 'p0', a) - gap(places, 'p0', b)).slice(0, 3);
    expect(nearest.sort()).toEqual(['p4', 'p6', 'p9']);
    for (const { key: a } of projects) {
      for (const { key: b } of projects) {
        expect(a === b || gap(places, a, b) > 0).toBe(true);
      }
    }
    expect(placeProjects([...projects].reverse(), links).get('p0')).toEqual(places.get('p0'));
  });

  test('a new project joins its relatives without moving the others', () => {
    const before = placeProjects(projects.slice(0, 9), links);
    const after = placeProjects(projects.map((project) => ({ ...project, fixed: before.get(project.key) })), links);
    for (const [key, place] of before) {
      expect(after.get(key)).toEqual(place);
    }
    expect(gap(after, 'p0', 'p9')).toBeLessThan(500);
  });

  test('the simulation takes projects to their places, and leaves remembered ones alone', () => {
    const run = (remembered: string[]) => {
      const nodes = ['a', 'b', 'c'].map((key, index) => node(key, index * 900, 0, key));
      for (const kept of nodes.filter(({ id }) => remembered.includes(id))) {
        [kept.fx, kept.fy] = [kept.x, kept.y];
      }
      const force = createProjectForce(() => 1, () => [{ source: 'a', target: 'c', weight: 1 }], (id) => remembered.includes(id));
      force.initialize(nodes);
      for (let alpha = 1; alpha > 0.01; alpha *= 0.98) {
        force(alpha);
        for (const moved of nodes) {
          moved.x = moved.fx ?? moved.x! + (moved.vx! *= 0.6);
          moved.y = moved.fy ?? moved.y! + (moved.vy! *= 0.6);
        }
      }
      const distance = (one: number, other: number) => Math.hypot(nodes[one].x! - nodes[other].x!, nodes[one].y! - nodes[other].y!);
      return { ac: distance(0, 2), ab: distance(0, 1) };
    };
    const free = run([]);
    expect(free.ac).toBeLessThan(free.ab / 2);
    expect(run(['a', 'b', 'c']).ac).toBe(1800);
  });
});
