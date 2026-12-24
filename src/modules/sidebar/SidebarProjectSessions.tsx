import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { DndContext, DragOverlay } from '@dnd-kit/core';
import { ArrowDownWideNarrow, CheckSquare, ChevronRight, Plus, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import { useOldSessionDays } from '@/shared/hooks/useOldSessionDays';
import { Button } from '@/shared/ui';
import { cn, isOldSession } from '@/shared/utils';
import type { LLMProvider, Project, ProjectSession, SessionWithProvider, SidebarSessionSelection } from '@/shared/types';
import DraggableSessionRow from '@/modules/sidebar/DraggableSessionRow';
import SidebarSessionItem from '@/modules/sidebar/SidebarSessionItem';
import { useCompactSidebar } from '@/modules/sidebar/hooks/useCompactSidebar';
import { useSessionDrag } from '@/modules/sidebar/hooks/useSessionDrag';
import { useSessionPins } from '@/modules/sidebar/hooks/useSessionPins';
import { buildProjectSessionTree } from '@/modules/sidebar/utils/projectSessionTree';

const FORK_INDENT_PX = 12;
const MAX_FORK_INDENT_DEPTH = 4;

type SidebarProjectSessionsProps = {
  project: Project;
  isExpanded: boolean;
  includeOffPagePins?: boolean;
  sessions: SessionWithProvider[];
  selectedSession: ProjectSession | null;
  initialSessionsLoaded: boolean;
  hasMoreSessions: boolean;
  isLoadingMoreSessions: boolean;
  activeSessions: ReadonlySet<string>;
  backgroundSessionIds: ReadonlySet<string>;
  attentionSessionIds: ReadonlySet<string>;
  currentTime: Date;
  /** The session being renamed, when it belongs to this project. */
  sessionRenameId: string | null;
  sessionRenameDraft: string;
  onRenameDraftChange: (draft: string) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectName: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  onProjectSelect: (project: Project) => void;
  onSessionSelect: (session: SessionWithProvider, projectName: string) => void;
  onArchiveSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  onForkSession?: (session: SessionWithProvider) => void;
  onLoadMoreSessions: (projectId: string) => void;
  onReorderSessions?: (projectId: string, sessionIds: string[] | null) => void;
  onNewSession: (project: Project) => void;
  /** The sessions ticked here, or null when this project's list is not in selection mode. */
  selectedSessionIds: ReadonlySet<string> | null;
  onSetSessionSelection: (selection: SidebarSessionSelection) => void;
  onToggleSessionSelected: (projectId: string, sessionId: string) => void;
  onCancelSessionSelection: () => void;
  onDeleteSelectedSessions: (sessionIds: string[]) => void;
  t: TFunction;
};

function SessionListSkeleton() {
  return (
    <>
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="rounded-md p-2">
          <div className="flex items-start gap-2">
            <div className="mt-0.5 h-3 w-3 animate-pulse rounded-full bg-muted" />
            <div className="flex-1 space-y-1">
              <div className="h-3 animate-pulse rounded bg-muted" style={{ width: `${60 + index * 15}%` }} />
              <div className="h-2 w-1/2 animate-pulse rounded bg-muted" />
            </div>
          </div>
        </div>
      ))}
    </>
  );
}

/** Rendered by SidebarProjectItem to show an expanded project's sessions, delegating each row to SidebarSessionItem. */
export default function SidebarProjectSessions({
  project,
  isExpanded,
  includeOffPagePins = true,
  sessions: loadedSessions,
  selectedSession,
  initialSessionsLoaded,
  hasMoreSessions,
  isLoadingMoreSessions,
  activeSessions,
  backgroundSessionIds,
  attentionSessionIds,
  currentTime,
  sessionRenameId,
  sessionRenameDraft,
  onRenameDraftChange,
  onStartEditingSession,
  onCancelEditingSession,
  onSaveEditingSession,
  onProjectSelect,
  onSessionSelect,
  onArchiveSession,
  onDeleteSession,
  onForkSession,
  onLoadMoreSessions,
  onReorderSessions,
  onNewSession,
  selectedSessionIds,
  onSetSessionSelection,
  onToggleSessionSelected,
  onCancelSessionSelection,
  onDeleteSelectedSessions,
  t,
}: SidebarProjectSessionsProps) {
  const isCompact = useCompactSidebar();
  const pins = useSessionPins();
  const oldSessionDays = useOldSessionDays();
  const isManualOrder = Boolean(project.sessionMeta?.isManualOrder);
  // Whether the user asked for this project's old sessions; they stay hidden until then.
  const [isShowingOlder, setIsShowingOlder] = useState(false);
  // Everything below works on `sessions`, so what is hidden is never selected, deleted or dragged either.
  const sessions = useMemo(() => {
    if (isShowingOlder) {
      return loadedSessions;
    }
    const byId = new Map(loadedSessions.map((session) => [session.id, session]));
    const kept = new Set<string>();
    for (const session of loadedSessions) {
      const isInUse = session.id === selectedSession?.id || session.id === sessionRenameId
        || activeSessions.has(session.id) || attentionSessionIds.has(session.id)
        || backgroundSessionIds.has(session.id) || pins?.pinnedIds.has(session.id);
      if (!isInUse && isOldSession(session.lastActivity ?? session.updated_at ?? session.createdAt, currentTime.getTime(), oldSessionDays)) {
        continue;
      }
      // A fork keeps the sessions it hangs from.
      let id: string | null | undefined = session.id;
      while (id && byId.has(id) && !kept.has(id)) {
        kept.add(id);
        id = byId.get(id)!.forkedFromSessionId;
      }
    }
    return kept.size === loadedSessions.length ? loadedSessions : loadedSessions.filter(({ id }) => kept.has(id));
  }, [loadedSessions, isShowingOlder, selectedSession?.id, sessionRenameId, activeSessions, attentionSessionIds,
    backgroundSessionIds, pins?.pinnedIds, currentTime, oldSessionDays]);
  const treeRows = useMemo(() => {
    const projectPins = pins?.sessions.filter((pin) => pin.projectId === project.projectId) ?? [];
    const loadedIds = new Set(sessions.map((session) => session.id));
    const ancestors = new Map(sessions.flatMap((session) => session.forkAncestors ?? []).map((ancestor) => [ancestor.id, ancestor]));
    // Include pins beyond the loaded page without changing page offsets or
    // replacing loaded rows' fork metadata with the smaller pin summaries.
    const offPagePins: SessionWithProvider[] = projectPins.filter((pin) => includeOffPagePins && !loadedIds.has(pin.sessionId)).map((pin) => ({
      forkedFromSessionId: pin.forkedFromSessionId,
      forkAncestors: pin.forkAncestors,
      ...ancestors.get(pin.sessionId),
      id: pin.sessionId, summary: pin.sessionTitle, __provider: pin.provider,
      __projectId: project.projectId, lastActivity: pin.lastActivity ?? undefined,
      createdAt: pin.createdAt ?? undefined, sortPosition: pin.sortPosition,
    }));
    return buildProjectSessionTree([...sessions, ...offPagePins], project.projectId, projectPins.map((pin) => pin.sessionId), isManualOrder);
  }, [sessions, project.projectId, isManualOrder, pins?.sessions, includeOffPagePins]);
  const selectedSessionId = selectedSession?.id ?? null;
  const targetAncestors = useMemo(() => {
    const parents = new Map(treeRows.map((row) => [row.session.id, row.parentId]));
    const reveal = new Set<string>();
    for (const target of [selectedSessionId, sessionRenameId]) {
      let parentId = target ? parents.get(target) : null;
      while (parentId && !reveal.has(parentId)) {
        reveal.add(parentId);
        parentId = parents.get(parentId);
      }
    }
    return reveal;
  }, [treeRows, selectedSessionId, sessionRenameId]);
  // Retain explicit branch collapses, while revealing a newly selected or renamed descendant.
  const [forkTreeState, setForkTreeState] = useState(() => ({
    targetAncestors, selectedSessionId, sessionRenameId, collapsedForks: new Set<string>(),
  }));
  const { collapsedForks } = forkTreeState;

  // Reveal a newly selected/renamed fork before committing a hidden row. Later
  // title/activity updates must not undo an explicit collapse by the user.
  if (forkTreeState.selectedSessionId !== selectedSessionId
    || forkTreeState.sessionRenameId !== sessionRenameId
    || forkTreeState.targetAncestors.size !== targetAncestors.size
    || [...targetAncestors].some((id) => !forkTreeState.targetAncestors.has(id))) {
    setForkTreeState({
      targetAncestors, selectedSessionId, sessionRenameId,
      collapsedForks: new Set([...collapsedForks].filter((id) => !targetAncestors.has(id))),
    });
  }

  const visibleRows = useMemo(() => {
    let hiddenBelowDepth = Infinity;
    const visible: (typeof treeRows[number] & { continuationDepths: number[] })[] = [];
    const continuingAncestors = new Set<number>();
    for (const row of treeRows) {
      if (row.depth > hiddenBelowDepth) continue;
      hiddenBelowDepth = row.hasChildren && collapsedForks.has(row.session.id) ? row.depth : Infinity;
      // Keep sibling rails running through an expanded child's descendants.
      // Only visible columns are retained, so a deep chain stays linear in size.
      for (const depth of continuingAncestors) {
        if (depth >= row.depth) continuingAncestors.delete(depth);
      }
      visible.push({ ...row, continuationDepths: [...continuingAncestors] });
      if (row.depth > 0 && row.depth < MAX_FORK_INDENT_DEPTH && !row.isLastSibling) {
        continuingAncestors.add(row.depth);
      }
    }
    return visible;
  }, [treeRows, collapsedForks]);
  const isDragEnabled = Boolean(onReorderSessions) && selectedSessionIds === null && sessionRenameId === null;
  const drag = useSessionDrag(treeRows, visibleRows, (sessionIds) => onReorderSessions?.(project.projectId, sessionIds));
  if (!isExpanded) {
    return null;
  }

  const hiddenCount = loadedSessions.length - sessions.length;
  // Most recent first, everything after an old session is old too, so the pages not loaded yet belong to the hidden ones.
  const isRestOlder = hiddenCount > 0 && !isManualOrder;
  const olderCount = hiddenCount
    + (isRestOlder ? Math.max(0, (project.sessionMeta?.total ?? 0) - loadedSessions.length) : 0);
  const hasSessions = treeRows.length > 0;
  const isSelecting = selectedSessionIds !== null;
  // A session with a response in flight cannot be deleted — the same rule the
  // row's options menu applies — so it is not selectable either.
  const isSessionRunning = (session: SessionWithProvider) =>
    activeSessions.has(session.id) && !backgroundSessionIds.has(session.id);
  const selectableSessionIds = treeRows.filter(({ session }) => !isSessionRunning(session)).map(({ session }) => session.id);
  // Re-derived from the selectable rows rather than read straight off the
  // selection, so a row that started running after it was ticked drops out of
  // the count, the button and the ids the confirmation is opened with.
  const effectiveSelectedIds = selectedSessionIds
    ? selectableSessionIds.filter((sessionId) => selectedSessionIds.has(sessionId))
    : [];
  const checkedSessionIds = new Set(effectiveSelectedIds);
  const allLoadedSelected =
    selectableSessionIds.length > 0 && effectiveSelectedIds.length === selectableSessionIds.length;
  // With more sessions on the server than on screen, the button only reaches the
  // loaded rows, so it offers "Select all loaded" rather than a "Select all" it
  // could not honour. Once those rows are ticked it flips to "Clear" either way.
  const selectAllLabel = allLoadedSelected
    ? t('sessions.clearSelection')
    : hasMoreSessions
      ? t('sessions.selectAllLoaded')
      : t('sessions.selectAll');

  return (
    <div className="ml-1.5 space-y-1 border-l border-border/70 pl-1.5">
      {isCompact ? (
        <div className="px-3 pb-1 pt-1">
          <button
            className="flex h-8 w-full items-center justify-center gap-2 rounded-md bg-primary text-xs font-medium text-primary-foreground transition-all duration-150 hover:bg-primary/90 active:scale-[0.98]"
            onClick={() => {
              onProjectSelect(project);
              onNewSession(project);
            }}
          >
            <Plus className="h-3 w-3" />
            {t('sessions.newSession')}
          </button>
        </div>
      ) : (
        <Button
          variant="default"
          size="sm"
          className="flex h-8 w-full justify-start gap-2 bg-primary text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          onClick={() => onNewSession(project)}
        >
          <Plus className="h-3 w-3" />
          {t('sessions.newSession')}
        </Button>
      )}

      {(isSelecting || (initialSessionsLoaded && selectableSessionIds.length > 0)) && (
        <div className={cn('space-y-1', isCompact && 'px-3')}>
          {isSelecting ? (
            <>
              {/* Wraps rather than clips: at the narrowest sidebar width a long
                  translated "Select all loaded" leaves no room for Cancel. */}
              <div className="flex flex-wrap items-center justify-between gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() =>
                    onSetSessionSelection({
                      projectId: project.projectId,
                      sessionIds: new Set(allLoadedSelected ? [] : selectableSessionIds),
                    })
                  }
                  disabled={selectableSessionIds.length === 0}
                >
                  {selectAllLabel}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={onCancelSessionSelection}
                >
                  {t('actions.cancel')}
                </Button>
              </div>
              <Button
                variant="destructive"
                size="sm"
                className="h-8 w-full justify-center gap-2 bg-red-600 text-xs font-medium text-white hover:bg-red-700"
                onClick={() => onDeleteSelectedSessions(effectiveSelectedIds)}
                disabled={effectiveSelectedIds.length === 0}
              >
                <Trash2 className="h-3 w-3" />
                {t('sessions.deleteSelected', { count: effectiveSelectedIds.length })}
              </Button>
            </>
          ) : (
            <div className="flex flex-wrap justify-end">
              {isManualOrder && onReorderSessions && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mr-auto h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => onReorderSessions(project.projectId, null)}
                >
                  <ArrowDownWideNarrow className="h-3 w-3" />
                  {t('sessions.sortByRecent', 'Sort by recent')}
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() =>
                  onSetSessionSelection({ projectId: project.projectId, sessionIds: new Set() })
                }
              >
                <CheckSquare className="h-3 w-3" />
                {t('sessions.select')}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* A page emptied by deleting every loaded row still has sessions behind
          it on the server, so it keeps its "Load more" instead of "No sessions". */}
      {!initialSessionsLoaded ? (
        <SessionListSkeleton />
      ) : !hasSessions && !hasMoreSessions && olderCount === 0 ? (
        <div className="px-3 py-2 text-left">
          <p className="text-xs text-muted-foreground">{t('sessions.noSessions')}</p>
        </div>
      ) : (
        <>
          <DndContext {...drag.contextProps}>
          <div data-testid="project-session-tree">
            {/* Put spacing inside each row so the fork rails reach the next row. */}
            {visibleRows.map(({ session, parentId, depth, hasChildren, isLastSibling, continuationDepths }) => (
              <DraggableSessionRow
                key={session.id}
                sessionId={session.id}
                isDragEnabled={isDragEnabled}
                isDragging={drag.draggedIds.has(session.id)}
                dropEdge={drag.dropLine?.sessionId === session.id ? drag.dropLine.edge : null}
                data-session-id={session.id}
                data-parent-session-id={parentId ?? undefined}
                data-fork-depth={depth}
                data-fork-branch={hasChildren || undefined}
                className={cn('relative flex min-w-0 items-stretch', isCompact ? 'py-1' : 'py-0.5')}
                style={depth > 0 ? { paddingLeft: `${Math.min(depth, MAX_FORK_INDENT_DEPTH) * FORK_INDENT_PX}px` } : undefined}
              >
                {parentId && (
                  <span
                    aria-hidden="true"
                    data-fork-connector={isLastSibling ? 'last' : 'branch'}
                    className="pointer-events-none absolute inset-y-0"
                    style={{ left: `${(Math.min(depth, MAX_FORK_INDENT_DEPTH) - 1) * FORK_INDENT_PX + FORK_INDENT_PX / 2}px`, width: `${FORK_INDENT_PX}px` }}
                  >
                    <span className={cn('absolute left-0 top-0 border-l border-muted-foreground/50', isLastSibling ? 'bottom-1/2' : 'bottom-0')} />
                    <span className="absolute left-0 top-1/2 border-t border-muted-foreground/50" style={{ width: hasChildren ? '6px' : '12px' }} />
                  </span>
                )}
                {continuationDepths.map((ancestorDepth) => (
                  <span
                    key={ancestorDepth}
                    aria-hidden="true"
                    data-fork-continuation={ancestorDepth}
                    className="pointer-events-none absolute inset-y-0 border-l border-muted-foreground/50"
                    style={{ left: `${(ancestorDepth - 1) * FORK_INDENT_PX + FORK_INDENT_PX / 2}px` }}
                  />
                ))}
                {hasChildren && !collapsedForks.has(session.id) && (
                  <span
                    aria-hidden="true"
                    data-fork-stem=""
                    className="pointer-events-none absolute bottom-0 border-l border-muted-foreground/50"
                    style={{ left: `${Math.min(depth, MAX_FORK_INDENT_DEPTH - 1) * FORK_INDENT_PX + FORK_INDENT_PX / 2}px`, top: 'calc(50% + 7px)' }}
                  />
                )}
                {/* Keep the same gutter before each card when branches are added or removed. */}
                <div className="w-4 flex-shrink-0">
                  {hasChildren && (
                    <button
                      type="button"
                      className="relative flex h-full w-3 items-center justify-center rounded text-foreground/70 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-expanded={!collapsedForks.has(session.id)}
                      aria-label={collapsedForks.has(session.id)
                        ? t('sessions.expandForks', { session: session.summary || session.name || t('projects.newSession') })
                        : t('sessions.collapseForks', { session: session.summary || session.name || t('projects.newSession') })}
                      onClick={() => setForkTreeState((previous) => {
                        const next = new Set(previous.collapsedForks);
                        if (next.has(session.id)) next.delete(session.id);
                        else next.add(session.id);
                        return { ...previous, collapsedForks: next };
                      })}
                    >
                      <ChevronRight className={cn('h-3 w-3 transition-transform', !collapsedForks.has(session.id) && 'rotate-90')} strokeWidth={2.5} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <div className={cn('min-w-0 flex-1', isCompact && 'mr-3')}>
                  <SidebarSessionItem
                    project={project}
                    session={session}
                    selectedSession={selectedSession}
                    isProcessing={isSessionRunning(session)}
                    hasBackgroundWork={backgroundSessionIds.has(session.id)}
                    needsAttention={attentionSessionIds.has(session.id)}
                    currentTime={currentTime}
                    onRenameDraftChange={onRenameDraftChange}
                    isEditing={session.id === sessionRenameId}
                    renameDraft={session.id === sessionRenameId ? sessionRenameDraft : ''}
                    onStartEditingSession={onStartEditingSession}
                    onCancelEditingSession={onCancelEditingSession}
                    onSaveEditingSession={onSaveEditingSession}
                    onProjectSelect={onProjectSelect}
                    onSessionSelect={onSessionSelect}
                    onArchiveSession={onArchiveSession}
                    onDeleteSession={onDeleteSession}
                    onForkSession={onForkSession}
                    isSelecting={isSelecting}
                    isChecked={checkedSessionIds.has(session.id)}
                    onToggleSessionSelected={onToggleSessionSelected}
                    t={t}
                  />
                </div>
              </DraggableSessionRow>
            ))}
          </div>
          {createPortal(
            <DragOverlay dropAnimation={null}>
              {drag.activeSession && (
                <div className="truncate rounded-md border border-primary/40 bg-card p-2 text-sm text-foreground opacity-90 shadow-lg">
                  {drag.activeSession.summary || drag.activeSession.name || t('projects.newSession')}
                </div>
              )}
            </DragOverlay>,
            document.body,
          )}
          </DndContext>

          {hasMoreSessions && !isRestOlder && (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-full justify-center text-xs text-muted-foreground hover:text-foreground"
              onClick={() => onLoadMoreSessions(project.projectId)}
              disabled={isLoadingMoreSessions}
            >
              {isLoadingMoreSessions ? t('sessions.loadingSessions') : 'Load more sessions'}
            </Button>
          )}
          {(olderCount > 0 || isShowingOlder) && (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-full justify-center text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setIsShowingOlder(!isShowingOlder)}
            >
              {isShowingOlder ? t('sessions.hideOlder') : t('sessions.showOlder', { count: olderCount })}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
