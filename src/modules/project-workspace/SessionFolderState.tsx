import { AlertTriangle, Loader2, RotateCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/shared/ui';

type SessionFolderStateProps = {
  hasFailed: boolean;
  onRetry: () => void;
};

/** Rendered by WorkspaceMain in place of the files, git and shell panels while the selected session's folder is not known. */
export default function SessionFolderState({ hasFailed, onRetry }: SessionFolderStateProps) {
  const { t } = useTranslation();

  if (!hasFailed) {
    return (
      <div role="status" className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        {t('sessionFolder.loading')}
      </div>
    );
  }

  return (
    <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted-foreground">
      <AlertTriangle className="h-5 w-5" aria-hidden />
      <p>{t('sessionFolder.failed')}</p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        <RotateCw className="h-4 w-4" />
        {t('sessionFolder.retry')}
      </Button>
    </div>
  );
}
