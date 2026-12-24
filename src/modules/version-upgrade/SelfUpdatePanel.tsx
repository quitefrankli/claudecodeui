import { useTranslation } from 'react-i18next';

import type { SelfUpdateControls } from '@/shared/types';

type SelfUpdatePanelProps = {
    selfUpdate: SelfUpdateControls;
    onClose: () => void;
};

/** Rendered by VersionUpgradeModal where the server can install a release and restart into it by itself. */
export function SelfUpdatePanel({ selfUpdate, onClose }: SelfUpdatePanelProps) {
    const { t } = useTranslation('common');
    const { status, isActive, requestError, cameBackUnchanged, start, restartNow } = selfUpdate;
    const phase = status?.phase ?? 'idle';
    const live = status?.live ?? { sessions: 0, terminals: 0 };
    const error = requestError
        ?? (phase === 'failed' ? status?.error : null)
        ?? (cameBackUnchanged ? t('versionUpdate.auto.cameBackUnchanged') : null);

    return (
        <div className="space-y-4">
            <div role="status" className="space-y-1 text-sm text-gray-700 dark:text-gray-300">
                {(phase === 'idle' || phase === 'failed') && <p>{t('versionUpdate.auto.explain')}</p>}
                {phase === 'installing' && (
                    <p className="flex items-center gap-2">
                        <span className="h-4 w-4 animate-spin rounded-full border-2 border-blue-500 border-t-transparent" />
                        {t('versionUpdate.auto.installing')}
                    </p>
                )}
                {phase === 'waiting' && (
                    <>
                        <p className="font-medium">{t('versionUpdate.auto.installed', { version: status?.version })}</p>
                        {live.sessions + live.terminals > 0 ? (
                            <>
                                <p>{t('versionUpdate.auto.waitingFor')}</p>
                                <ul className="list-disc pl-5">
                                    {live.sessions > 0 && <li>{t('versionUpdate.auto.sessions', { count: live.sessions })}</li>}
                                    {live.terminals > 0 && <li>{t('versionUpdate.auto.terminals', { count: live.terminals })}</li>}
                                </ul>
                                <p className="text-xs text-gray-500 dark:text-gray-400">{t('versionUpdate.auto.restartNowHint')}</p>
                            </>
                        ) : (
                            <p>{t('versionUpdate.auto.aboutToRestart')}</p>
                        )}
                    </>
                )}
                {phase === 'restarting' && <p>{t('versionUpdate.auto.restarting')}</p>}
            </div>

            {error && (
                <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-200">
                    {error}
                </pre>
            )}

            <div className="flex gap-2">
                <button
                    onClick={onClose}
                    className="flex-1 rounded-md bg-gray-100 px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-200 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
                >
                    {isActive ? t('versionUpdate.buttons.close') : t('versionUpdate.buttons.later')}
                </button>
                {phase === 'waiting' && (
                    <button
                        onClick={() => void restartNow()}
                        className="flex-1 rounded-md bg-amber-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-amber-700"
                    >
                        {t('versionUpdate.auto.restartNow')}
                    </button>
                )}
                {!isActive && (
                    <button
                        onClick={() => void start()}
                        className="flex-1 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700"
                    >
                        {t('versionUpdate.buttons.updateNow')}
                    </button>
                )}
            </div>
        </div>
    );
}
