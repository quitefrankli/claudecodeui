import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';

/** A composer chip and the popover it opens above itself. Used by chat's SessionWorktreeChip and SessionMergeButton. */
export default function ChipPopover({ icon, label, title, isOpen, onOpen, onClose, hasWarning = false, children }: {
  icon: ReactNode;
  label: string;
  title: string;
  isOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
  hasWarning?: boolean;
  children: ReactNode;
}) {
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(isOpen, onClose);
  const width = Math.min(360, window.innerWidth - 16);
  const isShown = isOpen && anchor !== null;

  // The popover sits at the end of the page, so the keyboard has to be taken there.
  useEffect(() => {
    if (isShown) {
      menuRef.current?.focus();
    }
  }, [isShown, menuRef]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          if (isOpen) {
            onClose();
            return;
          }
          updateAnchor();
          onOpen();
        }}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={title}
        title={title}
        className="inline-flex h-8 min-w-0 max-w-28 items-center gap-1.5 rounded-lg border border-border/70 bg-background/70 px-2 text-xs text-muted-foreground shadow-sm transition-colors hover:border-primary/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:max-w-48"
      >
        {icon}
        <span className="truncate">{label}</span>
        {hasWarning && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" aria-hidden />}
      </button>

      {isShown && createPortal(
        <div
          ref={menuRef}
          role="dialog"
          aria-label={title}
          tabIndex={-1}
          className="fixed z-[100] space-y-3 overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-3 text-sm text-popover-foreground shadow-xl outline-none"
          style={{
            width,
            // Near the chip, and kept on screen.
            left: Math.max(8, Math.min(window.innerWidth - anchor.right - 120, window.innerWidth - width - 8)),
            bottom: anchor.bottom,
            maxHeight: anchor.maxHeight,
          }}
        >
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}
