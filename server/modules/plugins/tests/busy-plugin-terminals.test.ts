import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { countBusyPluginTerminals, startPluginServer, stopPluginServer } from '../plugin-process.service.js';

test('a plugin terminal counts while it runs something, not at its prompt', { skip: process.platform === 'win32' }, async (context) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'busy-plugin-'));
  context.after(async () => {
    await stopPluginServer('busy-test');
    fs.rmSync(directory, { recursive: true, force: true });
  });
  // One idle shell, and one that starts a program when the file appears.
  fs.writeFileSync(path.join(directory, 'server.js'), `
    const { spawn } = require('child_process');
    const options = { stdio: ['pipe', 'ignore', 'ignore'], cwd: __dirname };
    spawn('sh', [], options);
    const busy = spawn('sh', [], options);
    const timer = setInterval(() => {
      if (require('fs').existsSync(__dirname + '/go')) { clearInterval(timer); busy.stdin.write('sleep 5; true\\n'); }
    }, 20);
    console.log(JSON.stringify({ ready: true, port: 1 }));
  `);

  assert.equal(countBusyPluginTerminals(), 0);
  await startPluginServer('busy-test', directory, 'server.js');
  assert.equal(countBusyPluginTerminals(), 0);

  fs.writeFileSync(path.join(directory, 'go'), '');
  for (let attempt = 0; attempt < 100 && countBusyPluginTerminals() === 0; attempt += 1) {
    await delay(30);
  }
  assert.equal(countBusyPluginTerminals(), 1);
});
