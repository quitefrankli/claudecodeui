import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import SessionWorktreeChip from '@/modules/chat/composer/SessionWorktreeChip';
import type { SessionWorktree } from '@/shared/types';

const SETTINGS = {
  canIsolate: true,
  enabled: true,
  copyFiles: ['.env'],
  setupCommand: '',
  suggestedSetupCommand: 'npm ci' as string | null,
  baseBranch: 'main' as string | null,
  uncommittedFileCount: 0,
};
const WORKTREE: SessionWorktree = {
  workspaceId: 'session:s1', path: '/worktrees/s1', branch: 'session/fix-login', baseBranch: 'main', isSettingUp: false,
};

let stored = SETTINGS;
/** When set, the next saves are refused with this message. */
let refusal: string | null = null;
let saves: Array<Record<string, unknown>> = [];

beforeEach(() => {
  stored = SETTINGS;
  refusal = null;
  saves = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      saves.push(body);
      if (refusal) {
        return new Response(JSON.stringify({ success: false, error: { code: 'X', message: refusal } }), { status: 400 });
      }
      stored = { ...stored, enabled: body.enabled, copyFiles: body.copyFiles, setupCommand: body.setupCommand };
    }
    return new Response(JSON.stringify({ success: true, data: stored }));
  }));
});
afterEach(() => vi.unstubAllGlobals());

const renderNew = () => render(<SessionWorktreeChip newSessionProjectId="p1" worktree={null} />);
const openNew = async (name = 'This session will get its own branch and folder.') => {
  const view = renderNew();
  fireEvent.click(await screen.findByRole('button', { name }));
  await act(async () => undefined);
  return view;
};
const filesField = () => screen.getByLabelText<HTMLTextAreaElement>('Files to copy from the project');
const commandField = () => screen.getByLabelText<HTMLInputElement>('Setup command');

describe('a new chat', () => {
  test('shows nothing where a session cannot be isolated', async () => {
    stored = { ...SETTINGS, canIsolate: false };
    const { container } = renderNew();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/worktrees/sessions/settings?project=p1', expect.anything()));
    await act(async () => undefined);
    expect(container.innerHTML).toBe('');
  });

  test('says where it will run, what it starts from and what will be missing', async () => {
    stored = { ...SETTINGS, uncommittedFileCount: 3 };
    await openNew();
    expect(screen.getByText('Own branch')).toBeTruthy();
    expect(screen.getByText('Starts from main.')).toBeTruthy();
    expect(screen.getByText('3 files have uncommitted changes. They will not be in the new worktree.')).toBeTruthy();
    expect(screen.getByText('These settings apply to the whole project.')).toBeTruthy();
  });

  test('the switch saves at once and the chip follows', async () => {
    await openNew();
    fireEvent.click(screen.getByRole('switch'));
    expect(screen.getByText('Project folder')).toBeTruthy();
    await waitFor(() => expect(saves).toEqual([{ project: 'p1', enabled: false, copyFiles: ['.env'], setupCommand: '' }]));
  });

  test('a refused switch goes back and says why', async () => {
    await openNew();
    refusal = 'Disk is full';
    fireEvent.click(screen.getByRole('switch'));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not save: Disk is full');
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });

  test('text is saved on leaving the field, not while typing', async () => {
    await openNew();
    fireEvent.change(filesField(), { target: { value: '.env\n\n  .env.local  ' } });
    await act(async () => undefined);
    expect(saves).toEqual([]);
    fireEvent.blur(filesField());
    await waitFor(() => expect(saves).toEqual([
      { project: 'p1', enabled: true, copyFiles: ['.env', '.env.local'], setupCommand: '' },
    ]));
    await waitFor(() => expect(filesField().value).toBe('.env\n.env.local'));
  });

  test('refused text stays as typed, also after closing, and does not block the switch', async () => {
    await openNew();
    refusal = 'Paths must be inside the project';
    fireEvent.change(filesField(), { target: { value: '../secret' } });
    fireEvent.blur(filesField());
    expect((await screen.findByRole('alert')).textContent).toContain('Paths must be inside the project');
    expect(filesField().value).toBe('../secret');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    await act(async () => undefined);
    expect(filesField().value).toBe('../secret');

    refusal = null;
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(saves.at(-1)).toMatchObject({ enabled: false, copyFiles: ['.env'] }));
  });

  test('leaving a field by clicking the switch keeps both changes', async () => {
    await openNew();
    fireEvent.change(commandField(), { target: { value: 'make' } });
    fireEvent.blur(commandField());
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(saves).toHaveLength(2));
    expect(stored).toMatchObject({ enabled: false, setupCommand: 'make' });
  });

  test('Escape saves what was typed and gives the focus back', async () => {
    await openNew();
    fireEvent.change(commandField(), { target: { value: 'make' } });
    fireEvent.keyDown(commandField(), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(document.activeElement).toBe(screen.getByRole('button'));
  });

  test('the suggested command is a placeholder and one click away', async () => {
    await openNew();
    expect(commandField().placeholder).toBe('npm ci');
    fireEvent.click(screen.getByRole('button', { name: 'Use npm ci' }));
    await waitFor(() => expect(saves.at(-1)).toMatchObject({ setupCommand: 'npm ci' }));
    expect(commandField().value).toBe('npm ci');
  });
});

describe('an open session', () => {
  test('without a worktree shows nothing', () => {
    const { container } = render(<SessionWorktreeChip newSessionProjectId={null} worktree={null} />);
    expect(container.innerHTML).toBe('');
    expect(fetch).not.toHaveBeenCalled();
  });

  test('names its branch, and its folder in the popover', () => {
    render(<SessionWorktreeChip newSessionProjectId={null} worktree={WORKTREE} />);
    const chip = screen.getByRole('button', { name: 'This session works on branch session/fix-login' });
    expect(chip.textContent).toBe('session/fix-login');
    fireEvent.click(chip);
    expect(screen.getByText('/worktrees/s1')).toBeTruthy();
    expect(screen.getByText('main')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy folder path' })).toBeTruthy();
  });

  test('says while it is being set up', () => {
    render(<SessionWorktreeChip newSessionProjectId={null} worktree={{ ...WORKTREE, isSettingUp: true }} />);
    expect(screen.getByRole('button', { name: 'Setting up branch session/fix-login' }).textContent).toBe('Setting up…');
  });
});
