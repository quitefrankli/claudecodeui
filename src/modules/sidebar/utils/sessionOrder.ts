import type { ProjectSession } from '@/shared/types';

/** Milliseconds of the first readable timestamp; 0 when a session carries none. */
const toTime = (...timestamps: (string | undefined)[]): number => (
  new Date(timestamps.find(Boolean) ?? 0).getTime() || 0
);

/** Most recent activity first: the order of a project nobody has rearranged. */
export const compareByRecency = (a: ProjectSession, b: ProjectSession): number => (
  toTime(b.lastActivity, b.createdAt, b.created_at) - toTime(a.lastActivity, a.createdAt, a.created_at)
);

/**
 * The order set by dragging. Sessions created since then have no position yet:
 * they come first, newest at the top, and activity never moves any of them.
 * The server pages sessions in this same order.
 */
export const compareByManualOrder = (a: ProjectSession, b: ProjectSession): number => {
  const aPosition = a.sortPosition ?? null;
  const bPosition = b.sortPosition ?? null;
  if (aPosition !== null && bPosition !== null) return aPosition - bPosition;
  if (aPosition !== null) return 1;
  if (bPosition !== null) return -1;
  return toTime(b.createdAt, b.created_at, b.lastActivity) - toTime(a.createdAt, a.created_at, a.lastActivity);
};

type SessionTreeRow = { session: ProjectSession; parentId: string | null; depth: number; isPinned: boolean };

/** Index just past a row's last descendant. */
const familyEnd = (rows: readonly SessionTreeRow[], start: number): number => {
  let end = start + 1;
  while (end < rows.length && rows[end].depth > rows[start].depth) end += 1;
  return end;
};

/**
 * Maps every row a session can be dropped on to the sibling it belongs to.
 *
 * A session only moves among its siblings: a fork stays under its parent, and
 * pinned sessions stay above the others.
 */
export function getDropTargets(rows: readonly SessionTreeRow[], activeId: string): Map<string, string> {
  const targets = new Map<string, string>();
  const active = rows.find((row) => row.session.id === activeId);
  if (!active) return targets;
  rows.forEach((row, index) => {
    if (row.parentId !== active.parentId || row.isPinned !== active.isPinned) return;
    for (const member of rows.slice(index, familyEnd(rows, index))) targets.set(member.session.id, row.session.id);
  });
  return targets;
}

/** Moves a session, with its forks, to a sibling's place. Returns every row's id in the new order. */
export function moveSession(rows: readonly SessionTreeRow[], activeId: string, targetId: string): string[] {
  const ids = rows.map((row) => row.session.id);
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) return ids;
  const family = ids.slice(from, familyEnd(rows, from));
  const insertAt = to < from ? to : familyEnd(rows, to);
  const moving = new Set(family);
  const keep = (id: string) => !moving.has(id);
  return [...ids.slice(0, insertAt).filter(keep), ...family, ...ids.slice(insertAt).filter(keep)];
}
