import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findExternalClaudeCli } from '@/modules/providers/services/claude-cli-liveness.service.js';

test('finds a session open in a CLI this server did not start', { skip: process.platform !== 'linux' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'external-cli-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const registry = path.join(home, '.claude', 'sessions');
    fs.mkdirSync(registry, { recursive: true });
    const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
    const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const register = (record: Record<string, unknown>) =>
      fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify(record));
    const unrelatedServer = 2 ** 30;

    // An idle CLI holds the session as much as a busy one.
    register({ pid: process.pid, sessionId: 'open', procStart, status: 'idle' });
    assert.equal(findExternalClaudeCli('open', unrelatedServer), process.pid);
    assert.equal(findExternalClaudeCli('other', unrelatedServer), null);
    assert.equal(findExternalClaudeCli('open', process.ppid), null, 'a CLI started by the server is its own');

    register({ pid: process.pid, sessionId: 'open', procStart: '1', status: 'idle' });
    assert.equal(findExternalClaudeCli('open', unrelatedServer), null, 'a reused pid is not the recorded CLI');
  } finally {
    process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
