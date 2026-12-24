import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  readClaudeAgentActivity,
  readClaudeAgentMap,
  readClaudeJobOutput,
  type AgentMapFiles,
} from '@/modules/providers/list/claude/claude-agent-map.js';

const IDLE = { turnRunning: false, tasks: [], untracked: false };
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const call = (id: string, name: string, input: unknown, second: number) => line({
  type: 'assistant', timestamp: at(second),
  message: { model: 'claude-test', usage: { input_tokens: 5, cache_read_input_tokens: 995 }, content: [{ type: 'tool_use', id, name, input }] },
});
const answer = (id: string, text: string, second: number, toolUseResult: unknown = {}) => line({
  type: 'user', timestamp: at(second), toolUseResult,
  message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
});
const task = (taskId: string, toolUseId: string, taskType: string) => ({ taskId, toolUseId, taskType, description: 'x', startedAt: 1 });

async function withSession(run: (files: AgentMapFiles, directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agent-map-'));
  const files = { transcript: path.join(directory, 's.jsonl'), subagentDirectory: path.join(directory, 's', 'subagents') };
  await mkdir(files.subagentDirectory, { recursive: true });
  const agent = async (id: string, toolUseId: string, content: string) => {
    await writeFile(path.join(files.subagentDirectory, `agent-${id}.jsonl`), content);
    await writeFile(path.join(files.subagentDirectory, `agent-${id}.meta.json`), JSON.stringify({ toolUseId, agentType: 'general-purpose', description: id }));
  };
  try {
    await writeFile(files.transcript,
      call('t1', 'Agent', { description: 'outer', prompt: 'p' }, 1)
      + answer('t1', 'launched', 1, { isAsync: true, agentId: 'outer' })
      + call('t2', 'Bash', { command: 'npm test', run_in_background: true }, 2)
      + answer('t2', `Output is being written to: ${directory}/job1.output. You will be notified`, 2, { backgroundTaskId: 'job1' }));
    await agent('outer', 't1', call('t3', 'Agent', { description: 'inner', run_in_background: false }, 3));
    await agent('inner', 't3', call('t4', 'Read', { file_path: '/a' }, 4));
    await run(files, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('lists agents as a tree and jobs, running only while something says so', async () => {
  await withSession(async (files) => {
    const map = await readClaudeAgentMap(files, {
      turnRunning: true, untracked: false, tasks: [task('outer', 't1', 'local_agent'), task('job1', 't2', 'local_bash')],
    });
    assert.deepEqual(map.agents.map(({ id, parentId, status, taskId }) => ({ id, parentId, status, taskId })), [
      { id: 'outer', parentId: null, status: 'running', taskId: 'outer' },
      { id: 'inner', parentId: 'outer', status: 'running', taskId: null },
    ]);
    assert.equal(map.agents[0].contextTokens, 1_000);
    assert.equal(map.jobs.length, 1);
    assert.deepEqual([map.jobs[0].id, map.jobs[0].name, map.jobs[0].status, map.jobs[0].stoppable], ['job1', 'npm test', 'running', true]);

    const dead = await readClaudeAgentMap(files, IDLE);
    assert.ok([...dead.agents, ...dead.jobs].every((item) => item.status === 'stopped'), 'work nobody tracks is not running');
    const elsewhere = await readClaudeAgentMap(files, { ...IDLE, untracked: true });
    assert.ok([...elsewhere.agents, ...elsewhere.jobs].every((item) => item.status === 'running'));
    assert.equal(elsewhere.jobs[0].stoppable, false, 'and this server cannot stop it');
  });
});

test('forked agents, whose transcripts repeat the launches before them, hang from their launcher', async () => {
  await withSession(async (files) => {
    const write = async (id: string, toolUseId: string, content: string) => {
      await writeFile(path.join(files.subagentDirectory, `agent-${id}.jsonl`), content);
      await writeFile(path.join(files.subagentDirectory, `agent-${id}.meta.json`), JSON.stringify({ toolUseId, agentType: 'fork', description: id }));
    };
    const own = call('t1', 'Agent', { description: 'outer', prompt: 'p' }, 1);
    // Launched in one go, so each copy holds both launches. The ids sort before the launcher's.
    const pair = call('f1', 'Agent', { description: 'a-fork' }, 5) + call('f2', 'Agent', { description: 'b-fork' }, 5);
    await write('outer', 't1', own + pair);
    await write('a-fork', 'f1', own + pair);
    await write('b-fork', 'f2', own + pair);
    await rm(path.join(files.subagentDirectory, 'agent-inner.jsonl'));
    const { agents } = await readClaudeAgentMap(files, IDLE);
    assert.deepEqual(agents.map(({ id, parentId }) => [id, parentId]).sort(), [['a-fork', 'outer'], ['b-fork', 'outer'], ['outer', null]]);
  });
});

test('picks up what is appended, also when a line arrives in two parts', async () => {
  await withSession(async (files) => {
    await readClaudeAgentMap(files, IDLE);
    const notice = line({
      type: 'user', timestamp: at(9),
      message: { content: '<task-notification><task-id>job1</task-id><tool-use-id>t2</tool-use-id><status>failed</status><summary>exit 1 — é</summary></task-notification>' },
    });
    const bytes = Buffer.from(notice);
    const split = bytes.indexOf(Buffer.from('é')) + 1;
    await appendFile(files.transcript, bytes.subarray(0, split));
    assert.equal((await readClaudeAgentMap(files, IDLE)).jobs[0].status, 'stopped');
    await appendFile(files.transcript, bytes.subarray(split));
    const [job] = (await readClaudeAgentMap(files, IDLE)).jobs;
    assert.deepEqual([job.status, job.summary, job.endedAt], ['failed', 'exit 1 — é', Date.parse(at(9))]);
  });
});

test('reads a job\'s own output file and an agent\'s activity, and nothing else', async () => {
  await withSession(async (files, directory) => {
    await writeFile(path.join(directory, 'job1.output'), 'hello');
    assert.equal((await readClaudeJobOutput(files, 'job1', false))?.text, 'hello');
    assert.equal(await readClaudeJobOutput(files, 'unknown', false), null);

    await appendFile(files.transcript, line({
      type: 'user', timestamp: at(9),
      message: { content: '<task-notification><task-id>job1</task-id><output-file>/etc/passwd</output-file></task-notification>' },
    }));
    assert.equal(await readClaudeJobOutput(files, 'job1', false), null, 'a transcript cannot point it at another file');

    assert.deepEqual((await readClaudeAgentActivity(files, 'inner'))?.activity.map((item) => [item.name, item.text]), [['Read', '/a']]);
    assert.equal(await readClaudeAgentActivity(files, '../s'), null);
  });
});
