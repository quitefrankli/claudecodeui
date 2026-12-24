import type { ReactNode, SyntheticEvent } from 'react';
import { useDraggable, useDroppable } from '@dnd-kit/core';

import { cn } from '@/shared/utils';

type DraggableProjectRowProps = {
  projectId: string;
  isDragEnabled: boolean;
  isDragging: boolean;
  /** Which edge of this project marks where the dragged one would land. */
  dropEdge: 'top' | 'bottom' | null;
  children: ReactNode;
};

/**
 * Rendered by SidebarProjectList around each project. The project is dragged by
 * its header, the element marked `data-project-header`; its sessions have their
 * own dragging.
 */
export default function DraggableProjectRow({ projectId, isDragEnabled, isDragging, dropEdge, children }: DraggableProjectRowProps) {
  const { listeners, setNodeRef: setDraggableRef } = useDraggable({ id: projectId, disabled: !isDragEnabled });
  const { setNodeRef: setDroppableRef } = useDroppable({ id: projectId, disabled: !isDragEnabled });

  // Buttons inside the header keep their own press behaviour. On desktop the header itself is a button.
  const startDrag = (listener: 'onMouseDown' | 'onTouchStart') => (event: SyntheticEvent<HTMLElement>) => {
    const target = event.target as Element;
    if (!event.currentTarget.contains(target) || !target.closest('[data-project-header]')) return;
    if (!target.closest('button, input, [data-project-header]')?.hasAttribute('data-project-header')) return;
    listeners?.[listener]?.(event);
  };

  return (
    <div
      ref={(node) => {
        setDraggableRef(node);
        setDroppableRef(node);
      }}
      data-project-id={projectId}
      className={cn(
        'relative',
        isDragEnabled && '[&_[data-project-header]]:select-none [&_[data-project-header]]:[-webkit-touch-callout:none]',
        isDragging && 'opacity-40',
      )}
      onMouseDown={isDragEnabled ? startDrag('onMouseDown') : undefined}
      onTouchStart={isDragEnabled ? startDrag('onTouchStart') : undefined}
    >
      {children}
      {dropEdge && (
        <span
          aria-hidden="true"
          data-drop-edge={dropEdge}
          className={cn('pointer-events-none absolute inset-x-0 z-20 h-0.5 rounded-full bg-primary', dropEdge === 'top' ? '-top-px' : '-bottom-px')}
        />
      )}
    </div>
  );
}
