import { useMemo, useState } from 'react';
import { MouseSensor, TouchSensor, useSensor, useSensors } from '@dnd-kit/core';
import type { CollisionDetection, DragEndEvent } from '@dnd-kit/core';

import { getDropTargets, moveSession } from '@/modules/sidebar/utils/sessionOrder';
import type { buildProjectSessionTree } from '@/modules/sidebar/utils/projectSessionTree';

type TreeRows = ReturnType<typeof buildProjectSessionTree>;

const swallowClick = (event: MouseEvent) => {
  event.preventDefault();
  event.stopPropagation();
};

/**
 * Drag state for one project's session list, used by SidebarProjectSessions.
 *
 * Mouse drags start after a short movement, so clicks still open a session.
 * Touch drags start after a hold, so swiping still scrolls the list.
 */
export function useSessionDrag(treeRows: TreeRows, visibleRows: TreeRows, onReorder: (sessionIds: string[]) => void) {
  // The session being dragged and the row the pointer is nearest to.
  const [activeId, setActiveId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  );

  const targets = useMemo(
    () => (activeId ? getDropTargets(treeRows, activeId) : new Map<string, string>()),
    [treeRows, activeId],
  );
  const targetId = overId ? targets.get(overId) ?? null : null;

  // Only rows the session may move to count, and the nearest one always wins.
  const collisionDetection: CollisionDetection = ({ droppableContainers, droppableRects, pointerCoordinates }) => {
    if (!pointerCoordinates) return [];
    let nearest: { id: string; distance: number } | null = null;
    for (const { id } of droppableContainers) {
      const rect = droppableRects.get(id);
      if (!rect || !targets.has(String(id))) continue;
      const distance = Math.max(rect.top - pointerCoordinates.y, pointerCoordinates.y - rect.bottom, 0);
      if (!nearest || distance < nearest.distance) nearest = { id: String(id), distance };
    }
    return nearest ? [{ id: nearest.id }] : [];
  };

  const finish = () => {
    setActiveId(null);
    setOverId(null);
    // Releasing over a row's link would otherwise follow it.
    window.setTimeout(() => window.removeEventListener('click', swallowClick, true), 50);
  };

  const dropLine = useMemo(() => {
    if (!activeId || !targetId || targetId === activeId) return null;
    const ids = treeRows.map((row) => row.session.id);
    if (ids.indexOf(targetId) < ids.indexOf(activeId)) return { sessionId: targetId, edge: 'top' as const };
    // Moving down lands below the target's last visible fork.
    const last = visibleRows.filter((row) => targets.get(row.session.id) === targetId).at(-1);
    return last ? { sessionId: last.session.id, edge: 'bottom' as const } : null;
  }, [activeId, targetId, targets, treeRows, visibleRows]);

  const draggedIds = useMemo(
    () => new Set([...targets].filter(([, sibling]) => sibling === activeId).map(([id]) => id)),
    [targets, activeId],
  );

  return {
    activeSession: treeRows.find((row) => row.session.id === activeId)?.session ?? null,
    draggedIds,
    dropLine,
    contextProps: {
      sensors,
      collisionDetection,
      // Keep dnd-kit's announcements out of the session list.
      accessibility: { container: document.body },
      onDragStart: ({ active }: { active: { id: string | number } }) => {
        setActiveId(String(active.id));
        window.addEventListener('click', swallowClick, true);
      },
      onDragOver: ({ over }: { over: { id: string | number } | null }) => setOverId(over ? String(over.id) : null),
      onDragCancel: finish,
      onDragEnd: ({ active, over }: DragEndEvent) => {
        const dropTarget = over ? targets.get(String(over.id)) : undefined;
        if (dropTarget && dropTarget !== active.id) onReorder(moveSession(treeRows, String(active.id), dropTarget));
        finish();
      },
    },
  };
}
