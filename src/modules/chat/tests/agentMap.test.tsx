import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import AgentMap from '@/modules/chat/composer/AgentMap';
import { i18n } from '@/modules/i18n';

const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { headers: { 'Content-Type': 'application/json' } });
const agent = { id: 'a1', parentId: null, name: 'Survey the repo', type: 'Explore', model: 'claude-test', contextTokens: 12_000, status: 'running', taskId: 'a1', startedAt: 1_000, endedAt: null, toolCalls: 3 };
const job = { id: 'j1', name: 'npm test', type: 'shell', status: 'running', summary: null, startedAt: 1_000, endedAt: null, expiresAt: null, hasOutput: true, stoppable: true };
let map: unknown;

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    if (String(url).includes('/output')) return json({ text: '12 passed', truncated: false, missing: false });
    return json(map);
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('counts what runs, stops it, and opens a job\'s output', async () => {
  map = { now: 61_000, agents: [agent], jobs: [job] };
  const stopped: string[] = [];
  render(<AgentMap sessionId="s1" isBusy onStopTask={(taskId) => { stopped.push(taskId); }} />);

  fireEvent.click(await screen.findByText('1 agent · 1 job'));
  assert.ok(screen.getByText('Survey the repo'));
  fireEvent.click(screen.getByLabelText('Stop Survey the repo'));
  assert.deepEqual(stopped, ['a1']);

  fireEvent.click(screen.getByText('npm test'));
  assert.ok(await screen.findByText('12 passed'));
});

test('shows nothing in a session that never had agents or jobs', async () => {
  map = { now: 1, agents: [], jobs: [] };
  const { container } = render(<AgentMap sessionId="s1" isBusy={false} />);
  await vi.waitFor(() => assert.equal(vi.mocked(fetch).mock.calls.length, 1));
  assert.equal(container.innerHTML, '');
});
