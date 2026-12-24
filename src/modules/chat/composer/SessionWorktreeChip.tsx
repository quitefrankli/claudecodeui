import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy, Folder, GitBranch, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import ChipPopover from '@/modules/chat/composer/ChipPopover';
import { api, readApiJson } from '@/shared/api';
import type { SessionWorktree } from '@/shared/types';
import { cn, copyTextToClipboard } from '@/shared/utils';

type WorktreeSettings = {
  /** False when the project is not a git repository with a commit. */
  canIsolate: boolean;
  enabled: boolean;
  copyFiles: string[];
  setupCommand: string;
  suggestedSetupCommand: string | null;
  /** Null while no branch is checked out. */
  baseBranch: string | null;
  uncommittedFileCount: number;
};

type SessionWorktreeChipProps = {
  /** The project a new chat starts in; null once the chat has a session. */
  newSessionProjectId: string | null;
  /** The worktree of the open session, when it has one. */
  worktree: SessionWorktree | null;
};

const FIELD_CLASS = 'mt-1 w-full rounded-md border border-border/60 bg-background px-2 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const parseFileList = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);
const getErrorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function NewSessionChip({ projectId }: { projectId: string }) {
  const { t } = useTranslation('chat');
  // What the server last said; null (nothing is shown) until it has answered.
  const [settings, setSettings] = useState<WorktreeSettings | null>(null);
  // The switch position being saved, so that it moves at once.
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null);
  // The two fields as typed. They live here and not in the popover, so that
  // text the server refused is still there when the popover is opened again.
  const [copyFilesText, setCopyFilesText] = useState('');
  const [setupCommand, setSetupCommand] = useState('');
  // Why the last save failed.
  const [saveError, setSaveError] = useState<string | null>(null);
  // Whether the settings popover is open.
  const [isOpen, setIsOpen] = useState(false);

  // The saved settings and the typed text as of now, for requests that start
  // after others have finished and for effects that must not re-run on typing.
  const settingsRef = useRef<WorktreeSettings | null>(null);
  const draftRef = useRef({ copyFilesText: '', setupCommand: '' });
  const queueRef = useRef<Promise<void>>(Promise.resolve());

  const setDraft = useCallback((draft: Partial<{ copyFilesText: string; setupCommand: string }>) => {
    draftRef.current = { ...draftRef.current, ...draft };
    setCopyFilesText(draftRef.current.copyFilesText);
    setSetupCommand(draftRef.current.setupCommand);
  }, []);

  const applySettings = useCallback((next: WorktreeSettings, sent?: { copyFilesText: string; setupCommand: string }) => {
    const saved = settingsRef.current;
    const draft = draftRef.current;
    settingsRef.current = next;
    setSettings(next);
    // Only text that nobody has edited since is replaced.
    const base = sent ?? { copyFilesText: saved?.copyFiles.join('\n') ?? '', setupCommand: saved?.setupCommand ?? '' };
    setDraft({
      ...(draft.copyFilesText === base.copyFilesText ? { copyFilesText: next.copyFiles.join('\n') } : {}),
      ...(draft.setupCommand === base.setupCommand ? { setupCommand: next.setupCommand } : {}),
    });
  }, [setDraft]);

  // One request at a time: every save sends all the settings, so two at once
  // (leaving a field by clicking the switch) would undo each other.
  const enqueue = useCallback((request: () => Promise<void>) => {
    queueRef.current = queueRef.current.then(request);
  }, []);

  const load = useCallback(() => {
    enqueue(async () => {
      try {
        const { data } = await readApiJson<{ data: WorktreeSettings }>(await api.worktrees.sessionSettings(projectId));
        applySettings(data);
      } catch (error) {
        // Without an answer there is nothing true to show; opening asks again.
        console.error('Could not read the worktree settings:', error);
      }
    });
  }, [applySettings, enqueue, projectId]);

  useEffect(load, [load]);

  const saveEnabled = (enabled: boolean) => {
    setPendingEnabled(enabled);
    enqueue(async () => {
      const saved = settingsRef.current;
      if (!saved) return;
      try {
        // The saved text, not the typed one: a bad path must not block the switch.
        const { data } = await readApiJson<{ data: WorktreeSettings }>(
          await api.worktrees.saveSessionSettings(projectId, {
            enabled,
            copyFiles: saved.copyFiles,
            setupCommand: saved.setupCommand,
          }),
        );
        applySettings(data);
        setSaveError(null);
      } catch (error) {
        setSaveError(getErrorMessage(error));
      }
      setPendingEnabled(null);
    });
  };

  const saveText = useCallback(() => {
    enqueue(async () => {
      const saved = settingsRef.current;
      const sent = draftRef.current;
      const copyFiles = parseFileList(sent.copyFilesText);
      const command = sent.setupCommand.trim();
      if (!saved) return;
      if (copyFiles.join('\n') === saved.copyFiles.join('\n') && command === saved.setupCommand) {
        // Typed back to what is saved: an earlier refusal no longer applies.
        setSaveError(null);
        return;
      }
      try {
        const { data } = await readApiJson<{ data: WorktreeSettings }>(
          await api.worktrees.saveSessionSettings(projectId, { enabled: saved.enabled, copyFiles, setupCommand: command }),
        );
        applySettings(data, sent);
        setSaveError(null);
      } catch (error) {
        setSaveError(getErrorMessage(error));
      }
    });
  }, [applySettings, enqueue, projectId]);

  // Closing removes the fields before they can lose focus, so it saves too.
  const close = useCallback(() => {
    saveText();
    setIsOpen(false);
  }, [saveText]);

  if (!settings?.canIsolate) {
    return null;
  }

  const enabled = pendingEnabled ?? settings.enabled;
  const suggestion = settings.suggestedSetupCommand;
  const hasUncommitted = settings.uncommittedFileCount > 0;

  return (
    <ChipPopover
      icon={enabled ? <GitBranch className="h-3.5 w-3.5 shrink-0" /> : <Folder className="h-3.5 w-3.5 shrink-0" />}
      label={enabled ? t('worktree.ownBranch') : t('worktree.projectFolder')}
      title={enabled ? t('worktree.ownBranchHint') : t('worktree.projectFolderHint')}
      hasWarning={(enabled && hasUncommitted) || saveError !== null}
      isOpen={isOpen}
      onOpen={() => {
        // The branch and the uncommitted changes may have moved on.
        load();
        setIsOpen(true);
      }}
      onClose={close}
    >
      <div>
        <div className="flex items-start justify-between gap-3">
          <span id="worktree-switch-label" className="font-medium">{t('worktree.switchLabel')}</span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-labelledby="worktree-switch-label"
            onClick={() => saveEnabled(!enabled)}
            className={cn(
              'relative inline-flex h-6 w-10 shrink-0 touch-manipulation items-center rounded-full border-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              enabled ? 'border-primary bg-primary' : 'border-border bg-muted',
            )}
          >
            <span className={cn('h-4 w-4 rounded-full shadow-sm transition-transform', enabled ? 'translate-x-[18px] bg-white' : 'translate-x-0.5 bg-foreground/60')} />
          </button>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">{t('worktree.appliesToProject')}</p>
      </div>

      {!enabled && <p className="text-xs">{t('worktree.projectFolderHint')}</p>}

      {enabled && (
        <>
          <p className="break-words text-xs">
            {settings.baseBranch
              ? t('worktree.startsFrom', { branch: settings.baseBranch })
              : t('worktree.startsFromCommit')}
          </p>
          {hasUncommitted && (
            <p className="flex gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-xs">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
              {t('worktree.uncommitted', { count: settings.uncommittedFileCount })}
            </p>
          )}
          <div>
            <label htmlFor="worktree-copy-files" className="text-xs font-medium">{t('worktree.copyFiles')}</label>
            <textarea
              id="worktree-copy-files"
              rows={3}
              value={copyFilesText}
              onChange={(event) => setDraft({ copyFilesText: event.target.value })}
              onBlur={saveText}
              placeholder=".env"
              spellCheck={false}
              aria-describedby="worktree-copy-files-hint"
              className={FIELD_CLASS}
            />
            <p id="worktree-copy-files-hint" className="text-xs text-muted-foreground">{t('worktree.copyFilesHint')}</p>
          </div>
          <div>
            <label htmlFor="worktree-setup-command" className="text-xs font-medium">{t('worktree.setupCommand')}</label>
            <input
              id="worktree-setup-command"
              type="text"
              value={setupCommand}
              onChange={(event) => setDraft({ setupCommand: event.target.value })}
              onBlur={saveText}
              placeholder={suggestion ?? undefined}
              spellCheck={false}
              autoCapitalize="off"
              className={FIELD_CLASS}
            />
            {suggestion && !setupCommand && (
              <button
                type="button"
                onClick={() => {
                  setDraft({ setupCommand: suggestion });
                  saveText();
                }}
                className="mt-1 max-w-full break-words text-left text-xs text-primary hover:underline"
              >
                {t('worktree.useSuggestion', { command: suggestion })}
              </button>
            )}
          </div>
        </>
      )}

      {saveError && (
        <p role="alert" className="break-words text-xs text-destructive">
          {t('worktree.saveFailed', { message: saveError })}
        </p>
      )}
    </ChipPopover>
  );
}

function SessionBranchChip({ worktree }: { worktree: SessionWorktree }) {
  const { t } = useTranslation('chat');
  // Whether the details popover is open.
  const [isOpen, setIsOpen] = useState(false);
  // Shows for a moment that the path reached the clipboard.
  const [isCopied, setIsCopied] = useState(false);
  const close = useCallback(() => setIsOpen(false), []);

  useEffect(() => {
    if (!isCopied) return undefined;
    const timer = setTimeout(() => setIsCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [isCopied]);

  const details = [
    [t('worktree.branch'), worktree.branch],
    ...(worktree.baseBranch ? [[t('worktree.baseBranch'), worktree.baseBranch]] : []),
  ];
  const copyLabel = isCopied ? t('worktree.pathCopied') : t('worktree.copyPath');

  return (
    <ChipPopover
      icon={worktree.isSettingUp
        ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
        : <GitBranch className="h-3.5 w-3.5 shrink-0" />}
      label={worktree.isSettingUp ? t('worktree.settingUp') : worktree.branch}
      title={worktree.isSettingUp
        ? t('worktree.settingUpBranch', { branch: worktree.branch })
        : t('worktree.sessionBranch', { branch: worktree.branch })}
      isOpen={isOpen}
      onOpen={() => setIsOpen(true)}
      onClose={close}
    >
      <dl className="space-y-2">
        {details.map(([name, value]) => (
          <div key={name}>
            <dt className="text-xs text-muted-foreground">{name}</dt>
            <dd className="break-all font-mono text-xs">{value}</dd>
          </div>
        ))}
        <div>
          <dt className="text-xs text-muted-foreground">{t('worktree.folder')}</dt>
          <dd className="flex items-start gap-2">
            <span className="min-w-0 flex-1 break-all font-mono text-xs">{worktree.path}</span>
            <button
              type="button"
              onClick={() => {
                void copyTextToClipboard(worktree.path).then((didCopy) => setIsCopied(didCopy));
              }}
              aria-label={copyLabel}
              title={copyLabel}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {isCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            </button>
          </dd>
        </div>
      </dl>
    </ChipPopover>
  );
}

/**
 * Rendered by chat's ChatComposer among its controls: says whether a new chat
 * will get its own branch, with the project's settings for that, or names the
 * branch the open session works on. Renders nothing where neither applies.
 */
export default function SessionWorktreeChip({ newSessionProjectId, worktree }: SessionWorktreeChipProps) {
  if (newSessionProjectId) {
    return <NewSessionChip key={newSessionProjectId} projectId={newSessionProjectId} />;
  }
  return worktree ? <SessionBranchChip key={worktree.workspaceId} worktree={worktree} /> : null;
}
