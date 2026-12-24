import { useCallback } from 'react';

import { useRowDrag } from '@/modules/sidebar/hooks/useRowDrag';
import type { Project } from '@/shared/types';

/** Drag state for the project list, used by SidebarProjectList. Favourites stay above the other projects. */
export function useProjectDrag(projects: Project[], onReorder: (projectId: string, targetId: string) => void) {
  const { activeId, targetId, contextProps } = useRowDrag(
    useCallback((id: string) => {
      const isStarred = Boolean(projects.find(({ projectId }) => projectId === id)?.isStarred);
      return new Map(projects
        .filter((project) => Boolean(project.isStarred) === isStarred)
        .map(({ projectId }) => [projectId, projectId]));
    }, [projects]),
    onReorder,
  );
  const indexOf = (id: string | null) => projects.findIndex(({ projectId }) => projectId === id);

  return {
    activeProject: projects[indexOf(activeId)] ?? null,
    dropLine: activeId && targetId && targetId !== activeId
      ? { projectId: targetId, edge: indexOf(targetId) < indexOf(activeId) ? 'top' as const : 'bottom' as const }
      : null,
    contextProps,
  };
}
