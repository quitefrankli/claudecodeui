import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import '@/modules/i18n';
import OldSessionsSettingsRow from '@/modules/settings/tabs/OldSessionsSettingsRow';
import { readUserPreference, resetUserPreferences } from '@/shared/userSettings';

const field = () => screen.getByRole<HTMLInputElement>('spinbutton');
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const stored = () => readUserPreference<number | null>('oldSessionDays', null);

afterEach(() => resetUserPreferences());

it('starts at two weeks and stores the number typed', () => {
  render(<OldSessionsSettingsRow />);
  expect(field().value).toBe('14');
  type('30');
  expect(stored()).toBe(30);
  type('0');
  expect(stored()).toBe(0);
});

it('keeps the stored number while the field is empty or holds no usable one', () => {
  render(<OldSessionsSettingsRow />);
  type('21');
  type('');
  expect(field().value).toBe('');
  expect(stored()).toBe(21);
  fireEvent.blur(field());
  expect(field().value).toBe('21');
  type('-3');
  type('2.5');
  expect(stored()).toBe(21);
});
