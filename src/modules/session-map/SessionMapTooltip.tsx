import { useTranslation } from 'react-i18next';

import type { SessionMapLink, SessionMapSession, SessionMapStatus, SessionMapSubagent } from '@/shared/types';

type SessionMapTooltipProps =
  | {
    session: SessionMapSession;
    status: SessionMapStatus;
    /** Set when the pointer is on one of the session's subagents instead. */
    agent?: SessionMapSubagent;
    subagentCount: number;
    /** The sessions it sits close to, and why. */
    related: Array<{ id: string; title: string; reasons: SessionMapLink[] }>;
    parentLink?: undefined;
  }
  | { parentLink: SessionMapLink['kind']; sourceName: string; targetName: string };

const getFileName = (filePath: string): string => filePath.slice(filePath.lastIndexOf('/') + 1);

/** Rendered by SessionMapGraph beside the pointer: what a node is, or why a line exists. */
export function SessionMapTooltip(props: SessionMapTooltipProps) {
  const { t, i18n } = useTranslation();

  if (props.parentLink) {
    return (
      <div className="space-y-0.5">
        <div className="font-medium">{props.sourceName} → {props.targetName}</div>
        <div className="text-muted-foreground">
          {t(props.parentLink === 'fork' ? 'sessionMap.link.fork' : 'sessionMap.link.subagent')}
        </div>
      </div>
    );
  }

  const { session, status, agent, subagentCount, related } = props;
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
      {!agent && related.length > 0 && (
        <div className="space-y-1 pt-1.5">
          <div className="font-medium">{t('sessionMap.related')}</div>
          {related.map(({ id, title, reasons }) => (
            <div key={id}>
              <div className="truncate">{title}</div>
              {reasons.map(({ kind, weight, files = [], sharedFileCount = files.length }) => (
                <div key={kind} className="truncate text-muted-foreground">
                  {kind === 'topic'
                    ? t('sessionMap.link.topic', { percent: Math.round(weight * 100) })
                    : `${t('sessionMap.link.files', { count: sharedFileCount })}: ${files.slice(0, 2).map(getFileName).join(', ')}`}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
