import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { extractSessionFeatures } from '@/modules/session-map/services/session-map-features.service.js';
import type { NormalizedMessage } from '@/shared/types.js';

const PROJECT = '/work/app';

const message = (fields: Partial<NormalizedMessage>) =>
  ({ id: '1', sessionId: 's', provider: 'claude', timestamp: '', ...fields }) as NormalizedMessage;
const tool = (toolName: string, toolInput: unknown, extra: Partial<NormalizedMessage> = {}) =>
  message({ kind: 'tool_use', toolName, toolInput, ...extra });
const said = (content: string, extra: Partial<NormalizedMessage> = {}) =>
  message({ kind: 'text', role: 'user', content, ...extra });
const extract = (messages: NormalizedMessage[], title = 'A title') =>
  extractSessionFeatures({ title, projectPath: PROJECT, worktreePath: null, messages });

test('an edited file outweighs a read one, and the strongest use of a file counts', () => {
  const { files } = extract([
    tool('Read', { file_path: '/work/app/a.ts' }),
    tool('Edit', JSON.stringify({ file_path: '/work/app/a.ts' })),
    tool('Read', { filePath: 'b.ts' }),
  ]);
  assert.deepEqual(files, { '/work/app/a.ts': 1, '/work/app/b.ts': 0.4 });
});

test('paths in shell commands are resolved against the folder the command changes to', () => {
  const { files } = extract([
    tool('Bash', { command: 'cat src/a.ts "docs/guide.md" && node app.js' }),
    tool('Bash', { command: 'cd /work/other && sed -n 1,5p lib/b.py; cat ~/notes/c.md' }),
  ]);
  assert.deepEqual(Object.keys(files).sort(), [
    '/work/app/docs/guide.md', '/work/app/src/a.ts', '/work/other/lib/b.py', path.join(os.homedir(), 'notes/c.md'),
  ].sort());
});

test('dependencies, system files and the agents\' own skills are left out', () => {
  const { files } = extract([
    tool('Read', { file_path: '/work/app/node_modules/x/index.js' }),
    tool('Read', { file_path: '/tmp/out.log' }),
    tool('Read', { file_path: '/home/me/.codex/skills/.system/docs/SKILL.md' }),
    tool('Read', { file_path: '/home/me/.claude/settings.json' }),
  ]);
  assert.deepEqual(Object.keys(files), ['/home/me/.claude/settings.json']);
});

test('files a subagent touched count, and each subagent is listed once with its latest state', () => {
  const features = extract([
    tool('Task', {}, {
      subagent: { id: 'a1', type: 'Explore', status: 'running' },
      subagentTools: [{ kind: 'tool', toolName: 'Edit', toolInput: { file_path: '/work/app/c.ts' } }],
    } as Partial<NormalizedMessage>),
    message({ kind: 'text', subagent: { id: 'a1', description: 'Find it', status: 'completed' } } as Partial<NormalizedMessage>),
  ]);
  assert.deepEqual(features.files, { '/work/app/c.ts': 1 });
  assert.deepEqual(features.subagents, [{ id: 'a1', name: 'Find it', status: 'completed' }]);
});

test('the topic is what the user said, without code, tags, links or injected text', () => {
  const { topicChunks } = extract([
    said('Fix the login page ```const x = 1``` see https://example.com/a <note>hidden</note>'),
    said('summary of before', { isCompactSummary: true }),
    message({ kind: 'text', role: 'assistant', content: 'I will' }),
  ]);
  assert.deepEqual(topicChunks, ['A title\nFix the login page see']);
});

test('a placeholder title is no topic, so empty sessions do not look alike', () => {
  for (const title of ['Untitled Codex Session', '/resume', 'New session - 2026-10-24T08:06:07.634Z', '']) {
    assert.equal(extract([], title).topicHash, '', title);
  }
  assert.notEqual(extract([], '/openspec-explore the login bug').topicHash, '');
});

test('a long conversation is sampled from its first to its last words', () => {
  const { topicChunks } = extract(Array.from({ length: 40 }, (_, index) => said(`${index} ${'word '.repeat(170)}`)));
  assert.equal(topicChunks.length, 8);
  assert.match(topicChunks[0], /^A title/);
  assert.match(topicChunks[7], /^39 /);
});

test('files in a worktree count as the files of the project it belongs to', () => {
  const worktreePath = `${PROJECT}-worktrees/session-a`;
  const { files } = extractSessionFeatures({
    title: 'A',
    projectPath: PROJECT,
    worktreePath,
    messages: [
      { kind: 'tool_use', toolName: 'Edit', toolInput: { file_path: `${worktreePath}/src/a.ts` } },
      { kind: 'tool_use', toolName: 'Edit', toolInput: { file_path: 'src/b.ts' } },
      { kind: 'tool_use', toolName: 'Edit', toolInput: { file_path: `${worktreePath}-other/src/c.ts` } },
    ] as never,
  });

  assert.deepEqual(Object.keys(files).sort(), [
    `${worktreePath}-other/src/c.ts`, `${PROJECT}/src/a.ts`, `${PROJECT}/src/b.ts`,
  ].sort());
});
