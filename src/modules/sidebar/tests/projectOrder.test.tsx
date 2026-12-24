import { DndContext } from '@dnd-kit/core';
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import DraggableProjectRow from '@/modules/sidebar/DraggableProjectRow';
import { useProjectDrag } from '@/modules/sidebar/hooks/useProjectDrag';
import { moveProject, sortProjects } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import type { Project } from '@/shared/types';

const project = (projectId: string, isStarred = false) => ({ projectId, displayName: projectId, isStarred }) as Project;
const ids = (projects: Project[]) => projects.map(({ projectId }) => projectId);

afterEach(() => vi.restoreAllMocks());

test('a moved project takes the place of the one it was dropped on', () => {
  const projects = ['a', 'b', 'c', 'd'].map((id) => project(id));
  expect(moveProject(projects, 'a', 'c')).toEqual(['b', 'c', 'a', 'd']);
  expect(moveProject(projects, 'd', 'b')).toEqual(['a', 'd', 'b', 'c']);
  expect(moveProject(projects, 'a', 'gone')).toEqual(['a', 'b', 'c', 'd']);
});

test('the dragged order holds below the favourites, and new projects come first', () => {
  const projects = [project('a'), project('b'), project('c'), project('new'), project('star', true)];
  expect(ids(sortProjects(projects, 'manual', ['c', 'a', 'star', 'b']))).toEqual(['star', 'new', 'c', 'a', 'b']);
  expect(ids(sortProjects(projects, 'name', ['c', 'a', 'star', 'b']))).toEqual(['star', 'a', 'b', 'c', 'new']);
});

function List({ projects, onReorder }: { projects: Project[]; onReorder: (id: string, targetId: string) => void }) {
  const drag = useProjectDrag(projects, onReorder);
  return (
    <DndContext {...drag.contextProps}>
      {projects.map(({ projectId }) => (
        <DraggableProjectRow
          key={projectId}
          projectId={projectId}
          isDragEnabled
          isDragging={drag.activeProject?.projectId === projectId}
          dropEdge={drag.dropLine?.projectId === projectId ? drag.dropLine.edge : null}
        >
          <button type="button" data-project-header>{projectId}</button>
          <p>session of {projectId}</p>
        </DraggableProjectRow>
      ))}
    </DndContext>
  );
}

test('a project is dragged by its header, and only among projects of its own group', async () => {
  // Rows of 20px each, in document order; jsdom has no layout.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: Element) {
    const index = [...document.querySelectorAll('[data-project-id]')].indexOf(this);
    return new DOMRect(0, Math.max(index, 0) * 20, 100, 20);
  });
  const onReorder = vi.fn();
  const { getByText, container } = render(<List projects={[project('star', true), project('a'), project('b'), project('c')]} onReorder={onReorder} />);
  const settle = () => act(() => new Promise((resolve) => { setTimeout(resolve, 60); }));
  const drag = async (text: string, fromY: number, toY: number) => {
    fireEvent.mouseDown(getByText(text), { button: 0, clientX: 5, clientY: fromY });
    fireEvent.mouseMove(document, { clientX: 5, clientY: (fromY + toY) / 2 });
    await settle();
    fireEvent.mouseMove(document, { clientX: 5, clientY: toY });
    await settle();
    const edge = container.querySelector('[data-drop-edge]')?.closest('[data-project-id]')?.getAttribute('data-project-id');
    fireEvent.mouseUp(document, { clientX: 5, clientY: toY });
    await settle();
    return edge;
  };

  expect(await drag('a', 25, 75)).toBe('c');
  expect(onReorder).toHaveBeenLastCalledWith('a', 'c');
  // Above the favourite there is no place for it: the first place below counts.
  expect(await drag('c', 75, 5)).toBe('a');
  expect(onReorder).toHaveBeenLastCalledWith('c', 'a');

  onReorder.mockClear();
  await drag('session of a', 25, 75);
  expect(onReorder).not.toHaveBeenCalled();
});
