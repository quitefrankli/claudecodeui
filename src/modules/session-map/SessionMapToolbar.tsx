import { SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { STATUS_MARKS } from '@/modules/session-map/utils/sessionMapColors';
import { useOldSessionDays } from '@/shared/hooks/useOldSessionDays';
import { Input } from '@/shared/ui';
import type { SessionMapPulls, SessionMapStatus } from '@/shared/types';
import { cn } from '@/shared/utils';

type SessionMapToolbarProps = {
  query: string;
  onQueryChange: (query: string) => void;
  /** Enter in the search field. */
  onOpenFirstMatch: () => void;
  projects: Array<{ key: string; name: string }>;
  projectKey: string;
  onProjectChange: (projectKey: string) => void;
  maxAgeDays: number | null;
  onMaxAgeChange: (days: number | null) => void;
  statuses: ReadonlySet<SessionMapStatus>;
  statusCounts: Record<SessionMapStatus, number>;
  onToggleStatus: (status: SessionMapStatus) => void;
  pulls: SessionMapPulls;
  onPullsChange: (pulls: SessionMapPulls) => void;
  onResetPulls: () => void;
};

const STATUSES: SessionMapStatus[] = ['waiting', 'unseen', 'running', 'idle'];
const PULL_KINDS: Array<keyof SessionMapPulls> = ['project', 'topic', 'files', 'time'];
const AGES = [
  { days: 1, labelKey: 'sessionMap.lastDay' },
  { days: 7, labelKey: 'sessionMap.lastWeek' },
  { days: 30, labelKey: 'sessionMap.lastMonth' },
];
// The same colours and marks the canvas draws, which makes these buttons its legend.
const STATUS_CLASS: Record<SessionMapStatus, string> = {
  waiting: 'bg-[#d97706]',
  unseen: 'bg-[#2563eb] dark:bg-[#3b82f6]',
  running: 'bg-[#15803d] dark:bg-[#16a34a]',
  idle: 'border border-muted-foreground',
};
const SELECT_CLASS = 'h-8 min-w-0 max-w-44 rounded-md border border-border bg-background px-2 text-xs text-foreground';

/** Rendered by SessionMap above the canvas: search, filters (which double as the legend) and the pull sliders. */
export function SessionMapToolbar({
  query,
  onQueryChange,
  onOpenFirstMatch,
  projects,
  projectKey,
  onProjectChange,
  maxAgeDays,
  onMaxAgeChange,
  statuses,
  statusCounts,
  onToggleStatus,
  pulls,
  onPullsChange,
  onResetPulls,
}: SessionMapToolbarProps) {
  const { t } = useTranslation();
  const oldSessionDays = useOldSessionDays();
  // Whether the slider panel is open; it covers part of the map, so it starts closed.
  const [isTuning, setIsTuning] = useState(false);

  return (
    <div className="relative z-20 flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
      <Input
        type="search"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            onOpenFirstMatch();
          }
        }}
        placeholder={t('sessionMap.search')}
        aria-label={t('sessionMap.search')}
        title={t('sessionMap.searchHint')}
        className="h-8 w-full text-xs sm:w-48"
      />
      <select
        value={projectKey}
        onChange={(event) => onProjectChange(event.target.value)}
        aria-label={t('sessionMap.project')}
        className={SELECT_CLASS}
      >
        <option value="">{t('sessionMap.allProjects')}</option>
        {projects.map(({ key, name }) => <option key={key} value={key}>{name}</option>)}
      </select>
      <select
        value={maxAgeDays ?? ''}
        onChange={(event) => onMaxAgeChange(event.target.value ? Number(event.target.value) : null)}
        aria-label={t('sessionMap.date')}
        title={oldSessionDays > 0 ? t('sessionMap.olderHint') : undefined}
        className={SELECT_CLASS}
      >
        <option value="">{oldSessionDays > 0 ? t('sessionMap.lastDays', { count: oldSessionDays }) : t('sessionMap.anyTime')}</option>
        {AGES.filter(({ days }) => oldSessionDays === 0 || days < oldSessionDays)
          .map(({ days, labelKey }) => <option key={days} value={days}>{t(labelKey)}</option>)}
      </select>

      <div className="flex flex-wrap gap-1">
        {STATUSES.map((status) => (
          <button
            key={status}
            type="button"
            aria-pressed={statuses.has(status)}
            onClick={() => onToggleStatus(status)}
            className={cn(
              'flex h-8 items-center gap-1.5 rounded-md border border-border px-2 text-xs text-foreground',
              !statuses.has(status) && 'line-through opacity-50',
            )}
          >
            <span
              aria-hidden="true"
              className={cn('flex h-3 w-3 items-center justify-center rounded-full text-[8px] font-bold text-white', STATUS_CLASS[status])}
            >
              {STATUS_MARKS[status]}
            </span>
            {t(`sessionMap.status.${status}`)}
            <span className="tabular-nums text-muted-foreground">{statusCounts[status]}</span>
          </button>
        ))}
      </div>

      <button
        type="button"
        aria-expanded={isTuning}
        aria-label={t('sessionMap.pulls.title')}
        title={t('sessionMap.pulls.title')}
        onClick={() => setIsTuning(!isTuning)}
        className={cn(
          'ml-auto flex h-8 w-8 items-center justify-center rounded-md border border-border text-muted-foreground hover:text-foreground',
          isTuning && 'bg-accent text-foreground',
        )}
      >
        <SlidersHorizontal className="h-3.5 w-3.5" />
      </button>

      {isTuning && (
        <div className="absolute right-3 top-full mt-2 w-64 space-y-3 rounded-lg border border-border bg-popover p-3 text-xs text-popover-foreground shadow-lg">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">{t('sessionMap.pulls.title')}</span>
            <button type="button" onClick={onResetPulls} className="text-primary hover:underline">
              {t('sessionMap.pulls.reset')}
            </button>
          </div>
          {PULL_KINDS.map((kind) => (
            <label key={kind} className="block">
              <span className="flex items-center gap-2">
                {t(`sessionMap.pulls.${kind}`)}
                <span className="ml-auto tabular-nums text-muted-foreground">{Math.round(pulls[kind] * 100)}%</span>
              </span>
              <input
                type="range"
                min={0}
                max={2}
                step={0.1}
                value={pulls[kind]}
                onChange={(event) => onPullsChange({ ...pulls, [kind]: Number(event.target.value) })}
                className="mt-1 w-full accent-primary"
              />
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
