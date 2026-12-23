import assert from 'node:assert/strict';

import { test } from 'vitest';

import { buildProjectSessionTree } from '@/modules/sidebar/utils/projectSessionTree';
import { getDropTargets, moveSession } from '@/modules/sidebar/utils/sessionOrder';
import { getAllSessions } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import type { SessionWithProvider } from '@/shared/types';

const session = (id: string, overrides: Partial<SessionWithProvider> = {}): SessionWithProvider => ({
  id, __provider: 'claude', ...overrides,
});
const ids = (rows: { session: { id: string } }[]) => rows.map((row) => row.session.id);

test('activity moves a session only while the project has no manual order', () => {
  const sessions = [
    session('first', { sortPosition: 0, lastActivity: '2026-01-01', createdAt: '2026-01-01' }),
    session('busy', { sortPosition: 1, lastActivity: '2026-05-01', createdAt: '2026-01-01' }),
    session('new-older', { sortPosition: null, lastActivity: '2026-06-01', createdAt: '2026-03-01' }),
    session('new-newer', { sortPosition: null, lastActivity: '2026-04-02', createdAt: '2026-04-01' }),
  ];
  const project = { projectId: 'p', displayName: 'p', fullPath: '/p', sessions };
  assert.deepEqual(getAllSessions(project).map(({ id }) => id), ['new-older', 'busy', 'new-newer', 'first']);
  assert.deepEqual(
    getAllSessions({ ...project, sessionMeta: { isManualOrder: true } }).map(({ id }) => id),
    ['new-newer', 'new-older', 'first', 'busy'],
  );
});

test('in a manual order a new fork does not lift its family, and pins stay first', () => {
  const sessions = [
    session('a', { sortPosition: 0 }), session('b', { sortPosition: 1 }),
    session('pin-late', { sortPosition: 3 }), session('pin-early', { sortPosition: 2 }),
    session('b-fork', { sortPosition: null, forkedFromSessionId: 'b', createdAt: '2026-05-01' }),
  ];
  assert.deepEqual(
    ids(buildProjectSessionTree(sessions, 'p', ['pin-late', 'pin-early'], true)),
    ['pin-early', 'pin-late', 'a', 'b', 'b-fork'],
  );
});

test('a session moves with its forks, among its siblings only', () => {
  const sessions = [
    session('pin'), session('a'), session('a1', { forkedFromSessionId: 'a' }), session('a2', { forkedFromSessionId: 'a' }),
    session('b'), session('b1', { forkedFromSessionId: 'b' }), session('c'),
  ];
  const rows = buildProjectSessionTree(sessions, 'p', ['pin']);
  assert.deepEqual(moveSession(rows, 'a', 'b'), ['pin', 'b', 'b1', 'a', 'a1', 'a2', 'c']);
  assert.deepEqual(moveSession(rows, 'c', 'a'), ['pin', 'c', 'a', 'a1', 'a2', 'b', 'b1']);
  assert.deepEqual(moveSession(rows, 'a2', 'a1'), ['pin', 'a', 'a2', 'a1', 'b', 'b1', 'c']);
  assert.deepEqual(moveSession(rows, 'a', 'c'), ['pin', 'b', 'b1', 'c', 'a', 'a1', 'a2']);

  const targets = getDropTargets(rows, 'c');
  assert.equal(targets.get('b1'), 'b', 'dropping on a fork means dropping on its family');
  assert.equal(targets.has('pin'), false);
  assert.deepEqual([...getDropTargets(rows, 'a1').keys()], ['a1', 'a2']);
});
