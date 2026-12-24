import { useTranslation } from 'react-i18next';

import type { SessionMapLink, SessionMapSession, SessionMapStatus, SessionMapSubagent } from '@/shared/types';

type SessionMapTooltipProps =
  | {
    session: SessionMapSession;
    status: SessionMapStatus;
    /** Set when the pointer is on one of the session's subagents instead. */
    agent?: SessionMapSubagent;
    subagentCount: number;
    reasons?: undefined;
  }
  | {
    reasons: Array<Pick<SessionMapLink, 'kind' | 'weight' | 'files' | 'sharedFileCount'>>;
    sourceName: string;
    targetName: string;
  };

/** The end of a path is what tells files apart. */
const shortenPath = (filePath: string): string => {
  const parts = filePath.split('/').filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : filePath;
};

/** Rendered by SessionMapGraph beside the pointer: what a node is, or why a line exists. */
export function SessionMapTooltip(props: SessionMapTooltipProps) {
  const { t, i18n } = useTranslation();

  if (props.reasons) {
    return (
      <div className="space-y-1.5">
        <div className="font-medium">{props.sourceName} ↔ {props.targetName}</div>
        {props.reasons.map(({ kind, weight, files = [], sharedFileCount = files.length }) => (
          <div key={kind} className="text-muted-foreground">
            {kind === 'files' ? t('sessionMap.link.files', { count: sharedFileCount })
              : kind === 'topic' ? t('sessionMap.link.topic', { percent: Math.round(weight * 100) })
                : kind === 'fork' ? t('sessionMap.link.fork') : t('sessionMap.link.subagent')}
            {files.length > 0 && (
              <ul className="mt-0.5 font-mono text-[11px]">
                {files.map((file) => <li key={file} className="truncate">{shortenPath(file)}</li>)}
                {sharedFileCount > files.length && (
                  <li>{t('sessionMap.link.moreFiles', { count: sharedFileCount - files.length })}</li>
                )}
              </ul>
            )}
          </div>
        ))}
      </div>
    );
  }

  const { session, status, agent, subagentCount } = props;
  return (
    <div className="space-y-0.5">
      <div className="font-medium">{agent?.name ?? session.title}</div>
      <div className="text-muted-foreground">
        {agent ? session.title : session.projectName}
        {' · '}
        {agent ? t(`sessionMap.agentStatus.${agent.status}`) : t(`sessionMap.status.${status}`)}
      </div>
      {!agent && (
        <div className="text-muted-foreground">
          {t('sessionMap.node.messages', { count: session.messageCount })}
          {subagentCount > 0 && ` · ${t('sessionMap.node.subagents', { count: subagentCount })}`}
          {session.lastActivity && ` · ${new Date(session.lastActivity).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })}`}
        </div>
      )}
    </div>
  );
}
