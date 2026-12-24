import { useSyncExternalStore } from 'react';

import { DEFAULT_OLD_SESSION_DAYS } from '@/shared/constants';
import { readUserPreference, subscribeToUserPreferences } from '@/shared/userSettings';

const readOldSessionDays = (): number => {
  const days = readUserPreference<unknown>('oldSessionDays', DEFAULT_OLD_SESSION_DAYS);
  return typeof days === 'number' && Number.isInteger(days) && days >= 0 ? days : DEFAULT_OLD_SESSION_DAYS;
};

/**
 * After how many quiet days a session counts as old, or 0 for never.
 *
 * Used by the sidebar and the session map, which leave old sessions out, and by
 * the settings dialog, which edits the number.
 */
export function useOldSessionDays(): number {
  return useSyncExternalStore(subscribeToUserPreferences, readOldSessionDays);
}
