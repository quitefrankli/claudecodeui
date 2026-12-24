import { useCallback, useMemo } from 'react';

import { useRowDrag } from '@/modules/sidebar/hooks/useRowDrag';
import { getDropTargets, moveSession } from '@/modules/sidebar/utils/sessionOrder';
import type { buildProjectSessionTree } from '@/modules/sidebar/utils/projectSessionTree';

type TreeRows = ReturnType<typeof buildProjectSessionTree>;

/** Drag state for one project's session list, used by SidebarProjectSessions. */
export function useSessionDrag(treeRows: TreeRows, visibleRows: TreeRows, onReorder: (sessionIds: string[]) => void) {
  const { activeId, targetId, targets, contextProps } = useRowDrag(
    useCallback((id: string) => getDropTargets(treeRows, id), [treeRows]),
    (id, target) => onReorder(moveSession(treeRows, id, target)),
  );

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
    contextProps,
  };
}
