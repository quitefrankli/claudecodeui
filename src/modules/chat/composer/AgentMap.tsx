import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Bot, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';
import { formatTaskDuration } from '@/modules/chat/utils/backgroundTasks';
import { api, readApiJson } from '@/shared/api';
import { cn } from '@/shared/utils';

type WorkStatus = 'running' | 'completed' | 'failed' | 'stopped';
type Agent = {
  id: string; parentId: string | null; name: string; type: string; model: string | null; contextTokens: number | null;
  status: WorkStatus; taskId: string | null; startedAt: number | null; endedAt: number | null; toolCalls: number;
};
type Job = {
  id: string; name: string; type: string; status: WorkStatus; summary: string | null; startedAt: number | null;
  endedAt: number | null; expiresAt: number | null; hasOutput: boolean; stoppable: boolean;
};
type AgentMapData = { now: number; agents: Agent[]; jobs: Job[] };
type AgentDetail = {
  activity: Array<{ kind: 'tool' | 'text'; name?: string; text: string; failed?: boolean }>;
  result: string | null;
};
type JobDetail = { text: string; truncated: boolean; missing: boolean };
type Selection = { kind: 'agent' | 'job'; id: string };

type AgentMapProps = {
  sessionId: string;
  /** Something runs in the session, so the map can change without this component doing anything. */
  isBusy: boolean;
  onStopTask?: (taskId: string) => void;
};

const POLL_MS = 3_000;
const RECENT_JOB_MS = 15 * 60_000;
const DOT_CLASS: Record<WorkStatus, string> = {
  running: 'bg-green-500 animate-pulse',
  completed: 'bg-muted-foreground/40',
  failed: 'bg-destructive',
  stopped: 'bg-amber-500',
};
const STATUS_ORDER: Record<WorkStatus, number> = { running: 0, failed: 1, stopped: 2, completed: 3 };

/** The agents in the order the tree draws them, each with how deep it sits. */
function flattenAgents(agents: Agent[]): Array<{ agent: Agent; depth: number }> {
  const known = new Set(agents.map((agent) => agent.id));
  const rows: Array<{ agent: Agent; depth: number }> = [];
  const visit = (parentId: string | null, depth: number) => {
    agents
      .filter((agent) => (agent.parentId && known.has(agent.parentId) ? agent.parentId : null) === parentId)
      .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (b.startedAt ?? 0) - (a.startedAt ?? 0))
      .forEach((agent) => {
        rows.push({ agent, depth });
        visit(agent.id, depth + 1);
      });
  };
  visit(null, 0);
  return rows;
}

const shortModel = (model: string) => model.replace(/^claude-/, '').replace(/-\d{8}$/, '');
const elapsed = (item: { startedAt: number | null; endedAt: number | null }, now: number) =>
  (item.startedAt ? formatTaskDuration(Math.max(0, (item.endedAt ?? now) - item.startedAt)) : '');

/**
 * Rendered by chat's ChatComposer beside the token count: a pill counting the
 * session's running agents and background jobs, opening a panel with who
 * launched whom, what each one did, and what each job has printed. Renders
 * nothing in a session that never had any.
 */
export default function AgentMap({ sessionId, isBusy, onStopTask }: AgentMapProps) {
  const { t } = useTranslation('chat');
  const [data, setData] = useState<AgentMapData | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const close = useCallback(() => setIsOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(isOpen, close);

  const runningAgents = data?.agents.filter((agent) => agent.status === 'running').length ?? 0;
  const runningJobs = data?.jobs.filter((job) => job.status === 'running').length ?? 0;
  const isLive = isBusy || isOpen || runningAgents + runningJobs > 0;

  // One read when the session opens or falls quiet, then a poll while it can change.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (!document.hidden) {
        try {
          const { data: next } = await readApiJson<{ data: AgentMapData }>(await api.providers.sessionAgentMap(sessionId));
          if (!cancelled && Array.isArray(next?.agents) && Array.isArray(next.jobs)) {
            setData(next);
          }
        } catch {
          // The last map stands; the next poll tries again.
        }
      }
      if (!cancelled && isLive) {
        timer = setTimeout(() => { void poll(); }, POLL_MS);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sessionId, isLive]);

  if (!data || data.agents.length + data.jobs.length === 0) {
    return null;
  }

  const running = [
    runningAgents > 0 && t('agentMap.agents', { count: runningAgents, defaultValue_one: '{{count}} agent', defaultValue_other: '{{count}} agents' }),
    runningJobs > 0 && t('agentMap.jobs', { count: runningJobs, defaultValue_one: '{{count}} job', defaultValue_other: '{{count}} jobs' }),
  ].filter(Boolean).join(' · ');
  const title = t('agentMap.title', { defaultValue: 'Agents and background jobs' });
  const width = Math.min(480, window.innerWidth - 16);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          updateAnchor();
          setSelection(null);
          setIsOpen((current) => !current);
        }}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={running ? `${title}: ${running}` : title}
        title={title}
        className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-border/70 bg-background/70 px-2 text-xs text-muted-foreground shadow-sm transition-colors hover:border-primary/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {running ? <span className={cn('h-1.5 w-1.5 rounded-full', DOT_CLASS.running)} /> : <Bot className="h-3.5 w-3.5" />}
        {running || data.agents.length + data.jobs.length}
      </button>

      {isOpen && anchor && createPortal(
        <div
          ref={menuRef}
          role="dialog"
          aria-label={title}
          className="fixed z-[100] flex flex-col overflow-hidden rounded-xl border border-border bg-popover text-sm text-popover-foreground shadow-xl"
          style={{
            width,
            // Left-aligned with the pill, near enough, and kept on screen.
            left: Math.max(8, Math.min(window.innerWidth - anchor.right - 80, window.innerWidth - width - 8)),
            bottom: anchor.bottom,
            maxHeight: Math.min(520, anchor.maxHeight),
          }}
        >
          {selection
            ? <Detail key={`${selection.kind}-${selection.id}`} sessionId={sessionId} data={data} selection={selection} onBack={() => setSelection(null)} onStopTask={onStopTask} />
            : <Overview data={data} onSelect={setSelection} onStopTask={onStopTask} />}
        </div>,
        document.body,
      )}
    </>
  );
}

function StopButton({ taskId, name, onStopTask }: { taskId: string; name: string; onStopTask?: (taskId: string) => void }) {
  const { t } = useTranslation('chat');
  const label = t('agentMap.stop', { name, defaultValue: 'Stop {{name}}' });
  return onStopTask ? (
    <button
      type="button"
      onClick={() => onStopTask(taskId)}
      aria-label={label}
      title={label}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-destructive"
    >
      <X className="h-3.5 w-3.5" />
    </button>
  ) : null;
}

function Row({ status, name, meta, depth = 0, onClick, stop }: {
  status: WorkStatus; name: string; meta: string; depth?: number; onClick: () => void; stop?: React.ReactNode;
}) {
  const { t } = useTranslation('chat');
  return (
    <li className="flex items-center" style={{ paddingLeft: Math.min(depth, 6) * 16 }}>
      <button type="button" onClick={onClick} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent">
        <span
          role="img"
          aria-label={t(`agentMap.status.${status}`, { defaultValue: status })}
          title={t(`agentMap.status.${status}`, { defaultValue: status })}
          className={cn('h-2 w-2 shrink-0 rounded-full', DOT_CLASS[status])}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{name}</span>
          <span className="block truncate text-xs text-muted-foreground">{meta}</span>
        </span>
      </button>
      {stop}
    </li>
  );
}

function Overview({ data, onSelect, onStopTask }: {
  data: AgentMapData; onSelect: (selection: Selection) => void; onStopTask?: (taskId: string) => void;
}) {
  const { t } = useTranslation('chat');
  const jobs = [...data.jobs].reverse();
  const active = jobs.filter((job) => job.status === 'running');
  const recent = jobs.filter((job) => job.status !== 'running' && data.now - (job.endedAt ?? 0) < RECENT_JOB_MS);
  const heading = (text: string) => <h3 className="px-2 pb-1 pt-2 text-[11px] font-medium text-muted-foreground">{text}</h3>;
  const jobRows = (list: Job[]) => (
    <ul>
      {list.map((job) => (
        <Row
          key={job.id}
          status={job.status}
          name={job.name}
          meta={[
            job.type,
            elapsed(job, data.now),
            job.expiresAt && t('agentMap.endsIn', { duration: formatTaskDuration(Math.max(0, job.expiresAt - data.now)), defaultValue: 'ends in {{duration}}' }),
          ].filter(Boolean).join(' · ')}
          onClick={() => onSelect({ kind: 'job', id: job.id })}
          stop={job.stoppable && <StopButton taskId={job.id} name={job.name} onStopTask={onStopTask} />}
        />
      ))}
    </ul>
  );

  return (
    <div className="overflow-y-auto overscroll-contain p-1.5">
      {data.agents.length > 0 && (
        <>
          {heading(t('agentMap.agentsHeading', { defaultValue: 'Agents' }))}
          <ul>
            {flattenAgents(data.agents).map(({ agent, depth }) => (
              <Row
                key={agent.id}
                depth={depth}
                status={agent.status}
                name={agent.name}
                meta={[
                  agent.model ? shortModel(agent.model) : agent.type,
                  elapsed(agent, data.now),
                  agent.contextTokens && t('agentMap.tokens', { count: Math.round(agent.contextTokens / 1_000), defaultValue: '{{count}}K tokens' }),
                  t('agentMap.toolCalls', { count: agent.toolCalls, defaultValue_one: '{{count}} tool call', defaultValue_other: '{{count}} tool calls' }),
                ].filter(Boolean).join(' · ')}
                onClick={() => onSelect({ kind: 'agent', id: agent.id })}
                stop={agent.taskId && <StopButton taskId={agent.taskId} name={agent.name} onStopTask={onStopTask} />}
              />
            ))}
          </ul>
        </>
      )}
      {active.length > 0 && <>{heading(t('agentMap.activeJobs', { defaultValue: 'Active jobs' }))}{jobRows(active)}</>}
      {recent.length > 0 && <>{heading(t('agentMap.recentJobs', { defaultValue: 'Recently finished' }))}{jobRows(recent)}</>}
      {data.agents.length + active.length + recent.length === 0 && (
        <p className="px-2 py-3 text-muted-foreground">{t('agentMap.quiet', { defaultValue: 'Nothing running, and nothing finished in the last 15 minutes.' })}</p>
      )}
    </div>
  );
}

function Detail({ sessionId, data, selection, onBack, onStopTask }: {
  sessionId: string; data: AgentMapData; selection: Selection; onBack: () => void; onStopTask?: (taskId: string) => void;
}) {
  const { t } = useTranslation('chat');
  const [agentDetail, setAgentDetail] = useState<AgentDetail | null>(null);
  const [jobDetail, setJobDetail] = useState<JobDetail | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [failed, setFailed] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const agent = selection.kind === 'agent' ? data.agents.find((item) => item.id === selection.id) : undefined;
  const job = selection.kind === 'job' ? data.jobs.find((item) => item.id === selection.id) : undefined;
  const name = agent?.name ?? job?.name ?? '';
  const taskId = agent?.taskId ?? (job?.stoppable ? job.id : null);

  // `data.now` moves with every poll of the map, which keeps an open view of
  // running work current; finished work is read once.
  const isRunning = (agent ?? job)?.status === 'running';
  const refreshKey = isRunning ? data.now : 0;
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        if (selection.kind === 'agent') {
          const response = await readApiJson<{ data: AgentDetail }>(await api.providers.sessionAgentActivity(sessionId, selection.id));
          if (!cancelled) setAgentDetail(response.data);
        } else {
          const response = await readApiJson<{ data: JobDetail }>(await api.providers.sessionJobOutput(sessionId, selection.id, showAll));
          if (!cancelled) setJobDetail(response.data);
        }
        if (!cancelled) setFailed(false);
      } catch {
        if (!cancelled) setFailed(true);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [sessionId, selection.kind, selection.id, showAll, refreshKey]);

  // New output is at the end; stay there unless the reader scrolled up.
  const pinnedRef = useRef(true);
  useEffect(() => {
    const element = scrollRef.current;
    if (element && pinnedRef.current && isRunning) {
      element.scrollTop = element.scrollHeight;
    }
  }, [agentDetail, jobDetail, isRunning]);

  return (
    <>
      <div className="flex items-center gap-1 border-b border-border p-1.5">
        <button type="button" onClick={onBack} aria-label={t('agentMap.back', { defaultValue: 'Back' })} className="flex h-7 w-7 shrink-0 items-center justify-center rounded hover:bg-accent">
          <ArrowLeft className="h-4 w-4" />
        </button>
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
        {taskId && <StopButton taskId={taskId} name={name} onStopTask={onStopTask} />}
      </div>
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          pinnedRef.current = scrollHeight - scrollTop - clientHeight < 24;
        }}
        className="min-h-0 overflow-y-auto overscroll-contain p-3 text-xs"
      >
        {job?.summary && <p className="mb-2 text-muted-foreground">{job.summary}</p>}
        {failed && !agentDetail && !jobDetail && (
          <p className="text-muted-foreground">{t('agentMap.unavailable', { defaultValue: 'No output has been recorded for this yet.' })}</p>
        )}
        {jobDetail && (
          <>
            {jobDetail.truncated && !showAll && (
              <button type="button" onClick={() => setShowAll(true)} className="mb-2 text-primary hover:underline">
                {t('agentMap.showAll', { defaultValue: 'Show all output' })}
              </button>
            )}
            <pre className="whitespace-pre-wrap break-words font-mono">
              {jobDetail.missing
                ? t('agentMap.outputGone', { defaultValue: 'The output file is gone.' })
                : jobDetail.text || t('agentMap.noOutput', { defaultValue: 'Nothing printed yet.' })}
            </pre>
          </>
        )}
        {agentDetail && (
          <>
            <ol className="space-y-1.5">
              {agentDetail.activity.map((item, index) => (
                <li key={index} className={cn('break-words', item.failed && 'text-destructive')}>
                  {item.kind === 'tool' && <span className="mr-1.5 font-medium">{item.name}</span>}
                  <span className={item.kind === 'tool' ? 'font-mono text-muted-foreground' : ''}>{item.text}</span>
                </li>
              ))}
            </ol>
            {!isRunning && agentDetail.result && (
              <div className="mt-3 border-t border-border pt-3">
                <h3 className="mb-1 font-medium">{t('agentMap.answer', { defaultValue: 'Answer' })}</h3>
                <p className="whitespace-pre-wrap break-words">{agentDetail.result}</p>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
