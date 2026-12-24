import ReactDOM from 'react-dom';
import { AlertTriangle, FolderGit2, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Button } from '@/shared/ui';
import type { PendingSidebarDeletion } from '@/shared/types';

type UnmergedSessionWorkDialogProps = {
  pending: Extract<PendingSidebarDeletion, { kind: 'unmergedWork' }>;
  onCancel: () => void;
  onConfirm: (unmergedWork: 'keep' | 'delete') => void;
  t: TFunction;
};

/**
 * Rendered by SidebarModals when a session that is being archived or deleted has
 * work that exists only in its worktree: asks whether that work stays on disk.
 */
export default function UnmergedSessionWorkDialog({ pending, onCancel, onConfirm, t }: UnmergedSessionWorkDialogProps) {
  const { branch, commitCount, hardDelete, uncommittedFileCount } = pending;
  return ReactDOM.createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="unmerged-session-work-title"
        className="w-full max-w-md overflow-hidden rounded-xl border border-border bg-card shadow-2xl"
      >
        <div className="flex items-start gap-4 p-6">
          <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-full bg-orange-100 dark:bg-orange-900/30">
            <AlertTriangle className="h-6 w-6 text-orange-600 dark:text-orange-400" />
          </div>
          <div className="min-w-0 flex-1 text-sm text-muted-foreground">
            <h3 id="unmerged-session-work-title" className="mb-2 text-lg font-semibold text-foreground">
              {t('unmergedWork.title')}
            </h3>
            <p>{t('unmergedWork.description')}</p>
            <ul className="mt-2 list-disc pl-5 text-foreground">
              {commitCount > 0 && <li>{t('unmergedWork.commits', { count: commitCount })}</li>}
              {uncommittedFileCount > 0 && <li>{t('unmergedWork.files', { count: uncommittedFileCount })}</li>}
            </ul>
            <p className="mt-2 break-all font-mono text-xs">{branch}</p>
          </div>
        </div>
        <div className="flex flex-col gap-2 border-t border-border bg-muted/30 p-4">
          <Button variant="outline" className="w-full justify-start" onClick={() => onConfirm('keep')}>
            <FolderGit2 className="mr-2 h-4 w-4" />
            {t(hardDelete ? 'unmergedWork.deleteAndKeep' : 'unmergedWork.archiveAndKeep')}
          </Button>
          <Button
            variant="destructive"
            className="w-full justify-start bg-red-600 text-white hover:bg-red-700"
            onClick={() => onConfirm('delete')}
          >
            <Trash2 className="mr-2 h-4 w-4" />
            {t(hardDelete ? 'unmergedWork.deleteAndDiscard' : 'unmergedWork.archiveAndDiscard')}
          </Button>
          <Button variant="ghost" className="w-full" onClick={onCancel}>
            {t('actions.cancel')}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
