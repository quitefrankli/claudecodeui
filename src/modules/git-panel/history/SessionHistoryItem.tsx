import { useTranslation } from 'react-i18next';

import CommitGraphStrip from '@/modules/git-panel/history/CommitGraphStrip';
import { useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import type { CommitGraphRow, SessionBranch } from '@/shared/types';
import { LLMProviderLogo } from '@/shared/ui';

type SessionHistoryItemProps = {
  session: SessionBranch;
  graphRow?: CommitGraphRow;
  isSelected: boolean;
  /** Finished something the user has not looked at. */
  isUnseen: boolean;
  onOpen: () => void;
};

/** Rendered by HistoryView for a session, at the end of the branch it works on. */
export default function SessionHistoryItem({ session, graphRow, isSelected, isUnseen, onOpen }: SessionHistoryItemProps) {
  const { t } = useTranslation();
  const isRunning = useBusySessionIdSet().has(session.sessionId);
  const { commits, uncommittedFileCount, unmergedCommitCount } = session;

  let state = t('git:history.session.noCommits');
  if (unmergedCommitCount > 0) {
    state = t('git:history.session.unmerged', { count: unmergedCommitCount });
  } else if (commits.length > 0) {
    state = t('git:history.session.merged');
  }

  return (
    <div className={`flex border-b border-border last:border-0 ${isSelected ? 'bg-primary/10' : 'bg-muted/30'}`}>
      {graphRow && (
        <CommitGraphStrip row={graphRow} session={{ isRunning, hasUncommittedWork: uncommittedFileCount > 0 }} />
      )}
      <button
        type="button"
        aria-current={isSelected || undefined}
        title={t('git:history.session.open')}
        className="flex min-h-14 min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent px-3 py-2 text-left transition-colors hover:bg-accent/50"
        onClick={onOpen}
      >
        <LLMProviderLogo provider={session.provider} className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{session.title}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {state}
            {uncommittedFileCount > 0 && ` \u2022 ${t('git:history.session.uncommitted', { count: uncommittedFileCount })}`}
          </span>
        </span>
        {(isRunning || isUnseen) && (
          <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
            isRunning ? 'bg-primary/15 text-primary' : 'bg-green-500/15 text-green-700 dark:text-green-400'}`}
          >
            {t(isRunning ? 'git:history.session.running' : 'git:history.session.unseen')}
          </span>
        )}
      </button>
    </div>
  );
}
