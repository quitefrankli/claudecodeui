import { History, RefreshCw } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { GitDiffMap, GitCommitSummary, SessionBranch } from '@/shared/types';
import { computeCommitGraph } from '@/modules/git-panel/utils/commitGraph';
import { buildHistoryRows } from '@/modules/git-panel/utils/historyRows';
import CommitHistoryItem from '@/modules/git-panel/history/CommitHistoryItem';
import SessionHistoryItem from '@/modules/git-panel/history/SessionHistoryItem';

type HistoryViewProps = {
  isMobile: boolean;
  isLoading: boolean;
  recentCommits: GitCommitSummary[];
  /** Sessions with a worktree in this repository, drawn on the commit each is on. */
  sessionBranches: SessionBranch[];
  selectedSessionId: string | null;
  attentionSessionIds: ReadonlySet<string>;
  onOpenSession: (sessionId: string) => void;
  commitDiffs: GitDiffMap;
  wrapText: boolean;
  onFetchCommitDiff: (commitHash: string) => Promise<void>;
};

/** Rendered by GitPanel for the Commits tab, drawing recent commits and the sessions working on them as one graph. */
export default function HistoryView({
  isMobile,
  isLoading,
  recentCommits,
  sessionBranches,
  selectedSessionId,
  attentionSessionIds,
  onOpenSession,
  commitDiffs,
  wrapText,
  onFetchCommitDiff,
}: HistoryViewProps) {
  const { t } = useTranslation();
  const [expandedCommits, setExpandedCommits] = useState<Set<string>>(new Set());

  const rows = useMemo(() => buildHistoryRows(recentCommits, sessionBranches), [recentCommits, sessionBranches]);

  // Lane layout for the commit graph; its rows align 1:1 with `rows`.
  // Older API responses without `parents` degrade to plain rows (no strip).
  const graphRows = useMemo(() => {
    if (!recentCommits.some((commit) => commit.parents !== undefined)) {
      return null;
    }
    return computeCommitGraph(rows);
  }, [recentCommits, rows]);

  const toggleCommitExpanded = useCallback(
    (commitHash: string) => {
      const isExpanding = !expandedCommits.has(commitHash);

      setExpandedCommits((previous) => {
        const next = new Set(previous);
        if (next.has(commitHash)) {
          next.delete(commitHash);
        } else {
          next.add(commitHash);
        }
        return next;
      });

      // Load commit diff lazily only the first time a commit is expanded.
      if (isExpanding && !commitDiffs[commitHash]) {
        onFetchCommitDiff(commitHash).catch((err) => {
          console.error('Failed to fetch commit diff:', err);
        });
      }
    },
    [commitDiffs, expandedCommits, onFetchCommitDiff, setExpandedCommits],
  );

  return (
    <div className="flex-1 overflow-y-auto">
      {isLoading ? (
        <div className="flex h-32 items-center justify-center">
          <RefreshCw className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      ) : recentCommits.length === 0 ? (
        <div className="flex h-32 flex-col items-center justify-center text-muted-foreground">
          <History className="mb-2 h-10 w-10 opacity-40" />
          <p className="text-sm">{t('git:history.noCommits')}</p>
        </div>
      ) : (
        <div className={isMobile ? 'pb-4' : ''}>
          {rows.map((row, index) => (row.kind === 'session' ? (
            <SessionHistoryItem
              key={row.hash}
              session={row.session}
              graphRow={graphRows?.[index]}
              isSelected={row.session.sessionId === selectedSessionId}
              isUnseen={attentionSessionIds.has(row.session.sessionId)}
              onOpen={() => onOpenSession(row.session.sessionId)}
            />
          ) : (
            <CommitHistoryItem
              key={row.hash}
              commit={row.commit}
              isExpanded={expandedCommits.has(row.hash)}
              diff={commitDiffs[row.hash]}
              isMobile={isMobile}
              wrapText={wrapText}
              graphRow={graphRows?.[index]}
              sessionTitle={row.session?.title}
              onToggle={() => toggleCommitExpanded(row.hash)}
            />
          )))}
        </div>
      )}
    </div>
  );
}
