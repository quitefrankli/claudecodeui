import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import SettingsRow from '@/modules/settings/SettingsRow';
import { useOldSessionDays } from '@/shared/hooks/useOldSessionDays';
import { writeUserPreference } from '@/shared/userSettings';

const MAX_DAYS = 9999;

/** Rendered by AppearanceSettingsTab: after how many quiet days a session is hidden. */
export default function OldSessionsSettingsRow() {
  const { t } = useTranslation('settings');
  const days = useOldSessionDays();
  // Whether the field was emptied to type another number; the stored one stays in force meanwhile.
  const [isEmpty, setIsEmpty] = useState(false);

  const label = t('appearanceSettings.oldSessions.label', { defaultValue: 'Hide sessions after (days)' });

  return (
    <SettingsRow
      label={label}
      description={t('appearanceSettings.oldSessions.description', {
        defaultValue: 'Sessions without activity for this long leave the session map, and the sidebar shows them only when you ask for older ones. 0 never hides any.',
      })}
    >
      <input
        type="number"
        inputMode="numeric"
        min={0}
        max={MAX_DAYS}
        step={1}
        value={isEmpty ? '' : String(days)}
        onChange={({ target }) => {
          setIsEmpty(target.value === '');
          const typed = Number(target.value);
          if (target.value !== '' && Number.isInteger(typed) && typed >= 0 && typed <= MAX_DAYS) {
            writeUserPreference('oldSessionDays', typed);
          }
        }}
        onBlur={() => setIsEmpty(false)}
        aria-label={label}
        className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-28"
      />
    </SettingsRow>
  );
}
