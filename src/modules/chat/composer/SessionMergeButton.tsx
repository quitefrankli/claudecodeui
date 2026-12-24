import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle, Check, GitMerge, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import ChipPopover from '@/modules/chat/composer/ChipPopover';
import { api, ApiRequestError, readApiJson } from '@/shared/api';
import { Button } from '@/shared/ui';

type MergeState = {
  /** Null while no branch is checked out in the project folder. */
  targetBranch: string | null;
  /** The branch the session started from; null when there was none. */
  baseBranch: string | null;
  commitCount: number;
  uncommittedFileCount: number;
  projectUncommittedFileCount: number;
};

type MergeFailure = {
  message: string;
  /** The branch and files the agent is asked to merge; null when it was not a conflict. */
  conflict: { branch: string; files: string[] } | null;
};

type SessionMergeButtonProps = {
  sessionId: string;
  /** The agent, or the setup before it, is working. */
  isBusy: boolean;
  onAskAgent: (text: string) => void;
};

const getErrorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function Warning({ children }: { children: ReactNode }) {
  return (
    <div className="flex gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-xs">
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
      <div className="min-w-0 flex-1 space-y-2 break-words">{children}</div>
    </div>
  );
}

/**
 * Rendered by chat's ChatComposer for a session with its own worktree: merges
 * the session's commits into the branch its project folder is on. Shown only
 * while the session has work the project does not.
 */
export default function SessionMergeButton({ sessionId, isBusy, onAskAgent }: SessionMergeButtonProps) {
  const { t } = useTranslation('chat');
  // What the server last said there is to merge; null until it has answered.
  const [state, setState] = useState<MergeState | null>(null);
  // Why it could not be asked, shown when the popover is open.
  const [loadError, setLoadError] = useState<string | null>(null);
  // Whether the popover is open.
  const [isOpen, setIsOpen] = useState(false);
  // Keeps the merge from being started twice.
  const [isMerging, setIsMerging] = useState(false);
  // The merge just made, confirmed until the popover closes.
  const [merged, setMerged] = useState<{ branch: string; count: number } | null>(null);
  // Why the last merge was refused.
  const [failure, setFailure] = useState<MergeFailure | null>(null);
  // Counts requests, so that a slow old answer does not replace a newer one.
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    try {
      const { data } = await readApiJson<{ data: MergeState }>(await api.worktrees.sessionMergeState(sessionId));
      if (request !== requestRef.current) return;
      setState(data);
      setLoadError(null);
    } catch (error) {
      if (request === requestRef.current) setLoadError(getErrorMessage(error));
    }
  }, [sessionId]);

  // Again after each turn, and on coming back from a terminal or another app.
  useEffect(() => {
    void load();
    const handleFocus = () => { void load(); };
    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
      requestRef.current += 1;
    };
  }, [load, isBusy]);

  const close = useCallback(() => {
    setIsOpen(false);
    setMerged(null);
    setFailure(null);
  }, []);

  if (!state || (!isOpen && state.commitCount === 0 && state.uncommittedFileCount === 0)) {
    return null;
  }

  const { baseBranch, commitCount, projectUncommittedFileCount, targetBranch, uncommittedFileCount } = state;

  const merge = async () => {
    if (!targetBranch) return;
    setIsMerging(true);
    setFailure(null);
    try {
      const { data } = await readApiJson<{ data: { targetBranch: string; commitCount: number } }>(
        await api.worktrees.mergeSession(sessionId, targetBranch),
      );
      setMerged({ branch: data.targetBranch, count: data.commitCount });
    } catch (error) {
      const isConflict = error instanceof ApiRequestError && error.code === 'SESSION_MERGE_CONFLICT';
      setFailure({
        message: getErrorMessage(error),
        conflict: isConflict ? { branch: targetBranch, files: error.details as string[] } : null,
      });
    }
    // A refusal usually means that something has changed since the last answer.
    await load();
    setIsMerging(false);
  };

  const ask = (text: string) => {
    close();
    onAskAgent(text);
  };

  const canMerge = Boolean(targetBranch) && commitCount > 0 && !isBusy && !isMerging
    && uncommittedFileCount === 0 && projectUncommittedFileCount === 0;

  return (
    <ChipPopover
      icon={<GitMerge className="h-3.5 w-3.5 shrink-0" />}
      label={commitCount > 0 ? t('sessionMerge.buttonCount', { count: commitCount }) : t('sessionMerge.button')}
      title={t('sessionMerge.title')}
      hasWarning={uncommittedFileCount > 0 && !isBusy}
      isOpen={isOpen}
      onOpen={() => {
        void load();
        setIsOpen(true);
      }}
      onClose={close}
    >
      <p className="font-medium">{t('sessionMerge.title')}</p>

      {merged ? (
        <p role="status" className="flex gap-2 text-xs">
          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-green-600 dark:text-green-400" aria-hidden />
          {t('sessionMerge.merged', merged)}
        </p>
      ) : (
        <>
          {isBusy && <Warning>{t('sessionMerge.busy')}</Warning>}
          {!targetBranch && <Warning>{t('sessionMerge.noBranch')}</Warning>}
          {targetBranch && baseBranch && targetBranch !== baseBranch && (
            <Warning>{t('sessionMerge.otherBranch', { base: baseBranch, branch: targetBranch })}</Warning>
          )}
          {uncommittedFileCount > 0 && !isBusy && (
            <Warning>
              <p>{t('sessionMerge.uncommitted', { count: uncommittedFileCount })}</p>
              <Button variant="outline" size="sm" onClick={() => ask(t('sessionMerge.commitPrompt'))}>
                {t('sessionMerge.askCommit')}
              </Button>
            </Warning>
          )}
          {projectUncommittedFileCount > 0 && (
            <Warning>{t('sessionMerge.projectUncommitted', { count: projectUncommittedFileCount })}</Warning>
          )}
          {failure && (
            <div role="alert" className="space-y-2 break-words text-xs text-destructive">
              <p>{failure.message}</p>
              {failure.conflict && (
                <>
                  <ul className="max-h-24 list-inside list-disc overflow-y-auto break-all font-mono">
                    {failure.conflict.files.map((file) => <li key={file}>{file}</li>)}
                  </ul>
                  <Button
                    variant="outline"
                    size="sm"
                    className="text-foreground"
                    disabled={isBusy}
                    onClick={() => ask(t('sessionMerge.resolvePrompt', {
                      branch: failure.conflict!.branch,
                      files: failure.conflict!.files.join(', '),
                      // It goes to the agent as text, not into the page.
                      interpolation: { escapeValue: false },
                    }))}
                  >
                    {t('sessionMerge.askResolve')}
                  </Button>
                </>
              )}
            </div>
          )}
          {loadError && (
            <p role="alert" className="break-words text-xs text-destructive">
              {t('sessionMerge.loadFailed', { message: loadError })}
            </p>
          )}
          {targetBranch && commitCount === 0 && (
            <p className="text-xs">{t('sessionMerge.nothing', { branch: targetBranch })}</p>
          )}
          {targetBranch && commitCount > 0 && (
            <Button size="sm" className="h-auto min-h-9 w-full whitespace-normal break-all" disabled={!canMerge} onClick={() => { void merge(); }}>
              {isMerging && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              {isMerging
                ? t('sessionMerge.merging')
                : t('sessionMerge.merge', { count: commitCount, branch: targetBranch })}
            </Button>
          )}
        </>
      )}
      <p className="text-xs text-muted-foreground">{t('sessionMerge.local')}</p>
    </ChipPopover>
  );
}
