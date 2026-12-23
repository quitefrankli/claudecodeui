import type { HTMLAttributes, SyntheticEvent } from 'react';
import { useDraggable, useDroppable } from '@dnd-kit/core';

import { cn } from '@/shared/utils';

type DraggableSessionRowProps = HTMLAttributes<HTMLDivElement> & {
  sessionId: string;
  isDragEnabled: boolean;
  isDragging: boolean;
  /** Which edge of this row marks where the dragged session would land. */
  dropEdge: 'top' | 'bottom' | null;
};

/** Rendered by SidebarProjectSessions around each row, so the whole row can be dragged to reorder it. */
export default function DraggableSessionRow({
  sessionId,
  isDragEnabled,
  isDragging,
  dropEdge,
  className,
  children,
  ...rowProps
}: DraggableSessionRowProps) {
  const { listeners, setNodeRef: setDraggableRef } = useDraggable({ id: sessionId, disabled: !isDragEnabled });
  const { setNodeRef: setDroppableRef } = useDroppable({ id: sessionId, disabled: !isDragEnabled });

  // Buttons keep their own press behaviour. React also bubbles events out of
  // the row's portalled menus and dialogs, which are not part of the row.
  const startDrag = (listener: 'onMouseDown' | 'onTouchStart') => (event: SyntheticEvent<HTMLElement>) => {
    const target = event.target as Element;
    if (!event.currentTarget.contains(target) || target.closest('button, input')) return;
    listeners?.[listener]?.(event);
  };

  return (
    <div
      {...rowProps}
      ref={(node) => {
        setDraggableRef(node);
        setDroppableRef(node);
      }}
      className={cn(className, isDragEnabled && 'select-none [-webkit-touch-callout:none]', isDragging && 'opacity-40')}
      onMouseDown={isDragEnabled ? startDrag('onMouseDown') : undefined}
      onTouchStart={isDragEnabled ? startDrag('onTouchStart') : undefined}
    >
      {children}
      {dropEdge && (
        <span
          aria-hidden="true"
          data-drop-edge={dropEdge}
          className={cn('pointer-events-none absolute inset-x-0 h-0.5 rounded-full bg-primary', dropEdge === 'top' ? '-top-px' : '-bottom-px')}
        />
      )}
    </div>
  );
}
