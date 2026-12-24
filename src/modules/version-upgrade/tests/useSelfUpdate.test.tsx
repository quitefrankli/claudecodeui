import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSelfUpdate, VersionUpgradeModal } from '@/modules/version-upgrade';
import { usePageReloadHold } from '@/shared/hooks/usePageReloadHold';
import type { SelfUpdateStatus } from '@/shared/types';

const mocks = vi.hoisted(() => ({ listeners: new Set<(event: { kind: string }) => void>() }));

vi.mock('@/shared/constants', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  APP_VERSION: '1.0.0-fork.1',
}));
vi.mock('@/shared/context/WebSocketContext', () => {
  const subscribe = (listener: (event: { kind: string }) => void) => {
    mocks.listeners.add(listener);
    return () => mocks.listeners.delete(listener);
  };
  return { useWebSocket: () => ({ subscribe }) };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: { count?: number }) => (values?.count ? `${key}:${values.count}` : key) }),
}));

const idle: SelfUpdateStatus = {
  supported: true, phase: 'idle', version: null, output: '', error: null, live: { sessions: 0, terminals: 0 },
};
let server: SelfUpdateStatus;
let runningVersion: string;
let requests: string[];
const reload = vi.fn();

function Harness({ held = false }: { held?: boolean }) {
  usePageReloadHold(held);
  return (
    <VersionUpgradeModal
      isOpen onClose={() => undefined} releaseInfo={null} currentVersion="1.0.0-fork.1"
      latestVersion="1.0.0-fork.2" installMode="npm" selfUpdate={useSelfUpdate()}
    />
  );
}

const pass = (milliseconds: number) => act(() => vi.advanceTimersByTimeAsync(milliseconds));
const reconnect = () => act(async () => {
  mocks.listeners.forEach((listener) => listener({ kind: 'websocket_reconnected' }));
  await vi.advanceTimersByTimeAsync(0);
});

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  reload.mockClear();
  server = { ...idle };
  runningVersion = '1.0.0-fork.1';
  requests = [];
  vi.stubGlobal('location', { ...window.location, reload });
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/health') {
      return new Response(JSON.stringify({ version: runningVersion }));
    }
    if (options?.method === 'POST') {
      requests.push(url);
      server = { ...server, phase: url.endsWith('/restart') ? 'restarting' : 'installing' };
    }
    return new Response(JSON.stringify({ success: true, data: server }), { headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('updating the server from the page', () => {
  it('follows the update and reloads once the new version answers', async () => {
    render(<Harness />);
    await pass(0);
    fireEvent.click(screen.getByText('versionUpdate.buttons.updateNow'));
    await pass(0);
    expect(screen.getByText('versionUpdate.auto.installing')).toBeTruthy();

    server = { ...server, phase: 'waiting', live: { sessions: 2, terminals: 0 } };
    await pass(3000);
    expect(screen.getByText('versionUpdate.auto.sessions:2')).toBeTruthy();
    fireEvent.click(screen.getByText('versionUpdate.auto.restartNow'));
    await pass(0);
    expect(requests).toEqual(['/api/system/self-update', '/api/system/self-update/restart']);
    expect(reload).not.toHaveBeenCalled();

    server = { ...idle };
    runningVersion = '1.0.0-fork.2';
    await pass(3000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads other tabs on reconnect, once per version, and never onto an older server', async () => {
    render(<Harness />);
    await pass(0);
    runningVersion = '1.0.0-fork.0';
    await reconnect();
    expect(reload).not.toHaveBeenCalled();

    runningVersion = '1.0.0-fork.2';
    await reconnect();
    await reconnect();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('puts the reload off while something unsaved would be lost', async () => {
    const view = render(<Harness held />);
    await pass(0);
    runningVersion = '1.0.0-fork.2';
    await reconnect();
    await pass(5000);
    expect(reload).not.toHaveBeenCalled();
    view.rerender(<Harness />);
    await pass(1000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('says so when the server comes back on the old version', async () => {
    server = { ...idle, phase: 'restarting' };
    render(<Harness />);
    await pass(0);
    server = { ...idle };
    await pass(3000);
    expect(screen.getByText('versionUpdate.auto.cameBackUnchanged')).toBeTruthy();
    expect(reload).not.toHaveBeenCalled();
  });
});
