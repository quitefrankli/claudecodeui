import { useMemo, useState } from 'react';
import { MouseSensor, TouchSensor, useSensor, useSensors } from '@dnd-kit/core';
import type { CollisionDetection, DragEndEvent } from '@dnd-kit/core';

const NO_TARGETS: ReadonlyMap<string, string> = new Map();

const swallowClick = (event: MouseEvent) => {
  event.preventDefault();
  event.stopPropagation();
};

/**
 * Dragging a row of a sidebar list to another place in it, used by
 * useSessionDrag and useProjectDrag.
 *
 * `getTargets` maps each row the dragged one may be dropped on to the row whose
 * place it then takes. Memoize it: it is called again whenever it changes.
 *
 * Mouse drags start after a short movement, so clicks still open a row.
 * Touch drags start after a hold, so swiping still scrolls the list.
 */
export function useRowDrag(
  getTargets: (activeId: string) => ReadonlyMap<string, string>,
  onDrop: (activeId: string, targetId: string) => void,
) {
  // The row being dragged and the row the pointer is nearest to.
  const [activeId, setActiveId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  );

  const targets = useMemo(() => (activeId ? getTargets(activeId) : NO_TARGETS), [getTargets, activeId]);

  // Only rows the dragged one may move to count, and the nearest one always wins.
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

  return {
    activeId,
    targetId: overId ? targets.get(overId) ?? null : null,
    targets,
    contextProps: {
      sensors,
      collisionDetection,
      // Keep dnd-kit's announcements out of the list.
      accessibility: { container: document.body },
      onDragStart: ({ active }: { active: { id: string | number } }) => {
        setActiveId(String(active.id));
        window.addEventListener('click', swallowClick, true);
      },
      onDragOver: ({ over }: { over: { id: string | number } | null }) => setOverId(over ? String(over.id) : null),
      onDragCancel: finish,
      onDragEnd: ({ active, over }: DragEndEvent) => {
        const dropTarget = over ? targets.get(String(over.id)) : undefined;
        if (dropTarget && dropTarget !== active.id) onDrop(String(active.id), dropTarget);
        finish();
      },
    },
  };
}
