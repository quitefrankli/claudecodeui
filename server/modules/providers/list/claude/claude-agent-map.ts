/*
 * What a Claude session's agents and background jobs are doing, read from the
 * transcripts Claude Code writes.
 *
 * Ported from cloudcli-kit's agents/kit-agents.js
 * (https://github.com/liran-funaro/cloudcli-kit), used under the MIT License:
 *
 * Copyright (c) 2026 Liran Funaro
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';

import type { AnyRecord, BackgroundTaskSummary } from '@/shared/types.js';

type WorkStatus = 'running' | 'completed' | 'failed' | 'stopped';

export type AgentMapAgent = {
  id: string;
  /** The agent that launched this one, or null for the session itself. */
  parentId: string | null;
  name: string;
  type: string;
  model: string | null;
  contextTokens: number | null;
  status: WorkStatus;
  /** What `chat.stop-task` addresses it by, while it can be stopped. */
  taskId: string | null;
  startedAt: number | null;
  endedAt: number | null;
  toolCalls: number;
};

export type AgentMapJob = {
  id: string;
  name: string;
  type: string;
  status: WorkStatus;
  summary: string | null;
  startedAt: number | null;
  endedAt: number | null;
  /** When a Monitor gives up by itself. */
  expiresAt: number | null;
  hasOutput: boolean;
  stoppable: boolean;
};

type AgentMap = { now: number; agents: AgentMapAgent[]; jobs: AgentMapJob[] };
type AgentActivity = { kind: 'tool' | 'text'; id?: string; name?: string; text: string; at: number | null; failed?: boolean };

/** Where a session's transcripts are. */
export type AgentMapFiles = { transcript: string; subagentDirectory: string };

/** What is known to be running, besides what the transcripts say. */
export type AgentMapLiveness = {
  /** The session's turn is running, and with it its foreground agents. */
  turnRunning: boolean;
  /** Background work this server's runtime still tracks. */
  tasks: BackgroundTaskSummary[];
  /** The session runs in a CLI this server does not track, so unfinished work is taken to be running. */
  untracked: boolean;
};

type ToolCall = { name: string; label: string; at: number | null };
type AgentCall = { description: string; type: string; background: boolean; startedAt: number | null; endedAt: number | null; failed: boolean; result: string | null };
type Job = {
  taskId: string; toolUseId: string; type: string; name: string; startedAt: number | null; endedAt: number | null;
  status: WorkStatus | null; outputFile: string | null; summary: string | null; timeoutMs: number | null;
};

const MAX_ACTIVITY = 500;
const TAIL_BYTES = 64 * 1024;
const FULL_BYTES = 4 * 1024 * 1024;
const MAX_READERS = 64;
const CHUNK_BYTES = 8 * 1024 * 1024;
const AGENT_FILE = /^agent-([\w-]+)\.jsonl$/;
const TYPE_BY_TOOL: Record<string, string> = { Bash: 'shell', Monitor: 'monitor', Agent: 'agent', Task: 'agent', Workflow: 'workflow' };
const TYPE_BY_TASK: Record<string, string> = { local_bash: 'shell', monitor: 'monitor', local_monitor: 'monitor', local_workflow: 'workflow' };

const clip = (value: unknown, length = 160): string => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
};
const toMs = (timestamp: unknown): number | null =>
  (typeof timestamp === 'string' ? Date.parse(timestamp) || null : null);

/** What a tool call is about, in one line: the command, the file, the pattern. */
function summarizeInput(input: AnyRecord | undefined): string {
  if (!input || typeof input !== 'object') {
    return '';
  }
  return clip(input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url
    ?? input.description ?? input.prompt ?? input.query
    ?? Object.values(input).find((value) => typeof value === 'string'));
}

function readText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  return Array.isArray(content)
    ? content.map((block) => (typeof block === 'string' ? block : block?.type === 'text' ? block.text : '')).join('\n')
    : '';
}

/** The state one transcript has built up, fed one line at a time. */
class TranscriptState {
  model: string | null = null;
  contextTokens: number | null = null;
  firstAt: number | null = null;
  lastAt: number | null = null;
  // A name and a line per call: a Write's input is the whole file it wrote.
  readonly tools = new Map<string, ToolCall>();
  readonly agentCalls = new Map<string, AgentCall>();
  readonly jobs = new Map<string, Job>();
  /** The latest entries; an agent can make thousands of calls. */
  readonly activity: AgentActivity[] = [];
  lastText: string | null = null;

  apply(entry: AnyRecord): void {
    const at = toMs(entry.timestamp);
    if (at) {
      this.firstAt ??= at;
      this.lastAt = at;
    }
    if (entry.type === 'queue-operation') {
      this.applyNotification(readText(entry.content), at);
      return;
    }
    const message = entry.message;
    if (!message || typeof message !== 'object') {
      return;
    }
    if (entry.type === 'assistant') {
      this.applyAssistant(message, at);
    } else if (entry.type === 'user') {
      this.applyNotification(readText(message.content), at);
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'tool_result') {
          this.applyToolResult(block, entry.toolUseResult, at);
        }
      }
    }
  }

  private note(activity: AgentActivity): void {
    this.activity.push(activity);
    if (this.activity.length > MAX_ACTIVITY) {
      this.activity.shift();
    }
  }

  private applyAssistant(message: AnyRecord, at: number | null): void {
    if (message.model && message.model !== '<synthetic>') {
      this.model = message.model;
      const usage = message.usage ?? {};
      const context = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
      this.contextTokens = context || this.contextTokens;
    }
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === 'text' && block.text?.trim()) {
        this.note({ kind: 'text', text: clip(block.text, 600), at });
        this.lastText = String(block.text).trim().slice(0, 4_000);
      } else if (block?.type === 'tool_use') {
        const summary = summarizeInput(block.input);
        this.tools.set(block.id, { name: block.name, label: clip(block.input?.description) || summary, at });
        this.note({ kind: 'tool', id: block.id, name: block.name, text: summary, at });
        if (TYPE_BY_TOOL[block.name] === 'agent') {
          this.agentCalls.set(block.id, {
            description: clip(block.input?.description),
            type: clip(block.input?.subagent_type),
            // The runtime reads the call the same way (`startsBackgroundWork`).
            // Its tool result is then only the launch acknowledgement.
            background: block.input?.run_in_background !== false,
            startedAt: at, endedAt: null, failed: false, result: null,
          });
        }
      }
    }
  }

  private applyToolResult(block: AnyRecord, structured: unknown, at: number | null): void {
    const id = block.tool_use_id;
    const text = readText(block.content);
    const activity = block.is_error ? this.activity.find((item) => item.id === id) : undefined;
    if (activity) {
      activity.failed = true;
    }
    // A backgrounded command names its task `backgroundTaskId`, a Monitor `taskId`.
    const launched = structured && typeof structured === 'object' ? structured as AnyRecord : {};
    const taskId = launched.backgroundTaskId ?? launched.taskId;
    const tool = this.tools.get(id);
    if (typeof taskId === 'string' && tool) {
      const job = this.jobs.get(taskId) ?? this.addJob(taskId, id, tool, at);
      job.outputFile ??= text.match(/Output is being written to:\s*(\S+)/)?.[1]?.replace(/\.$/, '') ?? null;
      if (Number(launched.timeoutMs) > 0 && launched.persistent !== true) {
        job.timeoutMs = Number(launched.timeoutMs);
      }
    }
    const call = this.agentCalls.get(id);
    // A foreground agent the user moved to the background answers with a
    // launch acknowledgement too, and ends with a notification.
    if (call && (launched.isAsync === true || launched.status === 'async_launched')) {
      call.background = true;
    } else if (call && !call.background) {
      call.endedAt ??= at;
      call.failed = Boolean(block.is_error);
      call.result ??= text.trim().slice(0, 4_000);
    }
  }

  private addJob(taskId: string, toolUseId: string, tool: ToolCall | undefined, at: number | null): Job {
    const job: Job = {
      taskId, toolUseId, type: TYPE_BY_TOOL[tool?.name ?? ''] ?? 'task', name: tool?.label ?? '', startedAt: tool?.at ?? at,
      endedAt: null, status: null, outputFile: null, summary: null, timeoutMs: null,
    };
    this.jobs.set(taskId, job);
    return job;
  }

  private applyNotification(body: string, at: number | null): void {
    if (!body.includes('<task-notification>')) {
      return;
    }
    const tag = (name: string) => body.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim();
    const taskId = tag('task-id');
    const toolUseId = tag('tool-use-id');
    if (!taskId) {
      return;
    }
    const job = this.jobs.get(taskId) ?? (toolUseId ? this.addJob(taskId, toolUseId, this.tools.get(toolUseId), at) : null);
    if (!job) {
      return;
    }
    const summary = clip(tag('summary'), 300);
    job.outputFile = tag('output-file') ?? job.outputFile;
    job.summary = summary || job.summary;
    job.name ||= summary;
    const status = tag('status');
    if (status) {
      job.status = status === 'completed' || status === 'failed' ? status : 'stopped';
      job.endedAt = at;
      const call = this.agentCalls.get(job.toolUseId);
      if (call) {
        call.endedAt ??= at;
        call.failed = status === 'failed';
      }
    }
  }
}

/** Reads a transcript from where it left off, so a poll costs only what was appended. */
class TranscriptReader {
  private offset = 0;
  private carry: Buffer = Buffer.alloc(0);
  private state = new TranscriptState();
  private reading: Promise<TranscriptState> | null = null;

  constructor(private readonly file: string) {}

  read(): Promise<TranscriptState> {
    // Two polls at once must not both consume the same lines.
    this.reading ??= this.readAppended().finally(() => { this.reading = null; });
    return this.reading;
  }

  private async readAppended(): Promise<TranscriptState> {
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(this.file, 'r');
    } catch {
      return this.state;
    }
    try {
      const { size } = await handle.stat();
      if (size < this.offset) {
        this.offset = 0;
        this.carry = Buffer.alloc(0);
        this.state = new TranscriptState();
      }
      // In chunks, so the first read of a very large transcript never holds it whole.
      while (this.offset < size) {
        const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - this.offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, this.offset);
        if (bytesRead <= 0) {
          break;
        }
        this.offset += bytesRead;
        const pending = Buffer.concat([this.carry, chunk.subarray(0, bytesRead)]);
        const end = pending.lastIndexOf(10) + 1;
        this.carry = pending.subarray(end);
        for (const line of pending.toString('utf8', 0, end).split('\n')) {
          if (line.trim()) {
            try {
              this.state.apply(JSON.parse(line) as AnyRecord);
            } catch {
              // One malformed line says nothing about the others.
            }
          }
        }
      }
    } finally {
      await handle.close();
    }
    return this.state;
  }
}

const readers = new Map<string, TranscriptReader>();

function readTranscript(file: string): Promise<TranscriptState> {
  const reader = readers.get(file) ?? new TranscriptReader(file);
  // Re-inserted on every use, so the least recently used one is dropped first.
  readers.delete(file);
  readers.set(file, reader);
  if (readers.size > MAX_READERS) {
    readers.delete(readers.keys().next().value as string);
  }
  return reader.read();
}

async function readSubagents({ subagentDirectory }: AgentMapFiles) {
  let names: string[] = [];
  try {
    names = await fsp.readdir(subagentDirectory);
  } catch {
    // A session that launched no agents has no such directory.
  }
  const ids = names.flatMap((name) => name.match(AGENT_FILE)?.[1] ?? []);
  return Promise.all(ids.map(async (id) => {
    let meta: AnyRecord = {};
    try {
      meta = JSON.parse(await fsp.readFile(path.join(subagentDirectory, `agent-${id}.meta.json`), 'utf8')) as AnyRecord;
    } catch {
      // Older CLIs wrote none, and a new agent's may not be there yet.
    }
    return { id, meta, state: await readTranscript(path.join(subagentDirectory, `agent-${id}.jsonl`)) };
  }));
}

/** Used by the sessions service for the composer's agent map: the session's agents and background jobs. */
export async function readClaudeAgentMap(files: AgentMapFiles, live: AgentMapLiveness): Promise<AgentMap> {
  const main = await readTranscript(files.transcript);
  const subagents = await readSubagents(files);
  const states = [main, ...subagents.map((subagent) => subagent.state)];
  const taskByToolUse = new Map(live.tasks.map((task) => [task.toolUseId, task.taskId]));
  const liveTaskIds = new Set(live.tasks.map((task) => task.taskId));

  const findCall = (toolUseId: string) => states.map((candidate) => candidate.agentCalls.get(toolUseId)).find(Boolean);
  // A forked agent starts with a copy of its launcher's transcript, so its own
  // launch and its siblings' are in there too. The launcher itself is the one
  // that was launched first.
  const findParentId = (id: string, toolUseId: string): string | null => {
    if (main.tools.has(toolUseId)) {
      return null;
    }
    const launchedAt = (other: typeof subagents[number]) => findCall(other.meta.toolUseId)?.startedAt ?? other.state.firstAt ?? 0;
    const [launcher] = subagents
      .filter((other) => other.id !== id && other.state.tools.has(toolUseId))
      .sort((a, b) => launchedAt(a) - launchedAt(b));
    return launcher?.id ?? null;
  };

  const agents = subagents.map(({ id, meta, state }): AgentMapAgent => {
    const call = findCall(meta.toolUseId);
    const taskId = taskByToolUse.get(meta.toolUseId) ?? (liveTaskIds.has(id) ? id : null);
    // A finish that never reached the transcript (the CLI was killed) must not
    // read as running forever, so only what is known to be alive does.
    const running = !call?.endedAt && meta.finished !== true
      && (taskId !== null || live.untracked || (live.turnRunning && call?.background === false));
    const status: WorkStatus = running ? 'running' : call?.failed ? 'failed' : call?.endedAt || meta.finished ? 'completed' : 'stopped';
    return {
      id,
      parentId: findParentId(id, meta.toolUseId),
      name: clip(meta.description) || call?.description || clip(meta.agentType) || id,
      type: clip(meta.agentType) || call?.type || 'agent',
      model: state.model ?? meta.model ?? null,
      contextTokens: state.contextTokens,
      status,
      taskId: running ? taskId : null,
      startedAt: call?.startedAt ?? state.firstAt,
      endedAt: running ? null : call?.endedAt ?? state.lastAt,
      toolCalls: state.tools.size,
    };
  });

  const jobs = states.flatMap((state) => [...state.jobs.values()])
    .filter((job) => job.type !== 'agent')
    .map((job): AgentMapJob => {
      const tracked = liveTaskIds.has(job.taskId);
      const status = job.status ?? (tracked || live.untracked ? 'running' : 'stopped');
      const running = status === 'running';
      return {
        id: job.taskId, name: job.name || job.taskId, type: job.type, status, summary: job.summary,
        startedAt: job.startedAt, endedAt: running ? null : job.endedAt ?? job.startedAt,
        expiresAt: running && job.timeoutMs && job.startedAt ? job.startedAt + job.timeoutMs : null,
        hasOutput: Boolean(job.outputFile), stoppable: running && tracked,
      };
    });
  // Work the runtime tracks but no transcript line explains yet still runs.
  const agentTaskIds = new Set(agents.map((agent) => agent.taskId));
  const jobIds = new Set(jobs.map((job) => job.id));
  for (const task of live.tasks) {
    if (!jobIds.has(task.taskId) && !agentTaskIds.has(task.taskId)) {
      jobs.push({
        id: task.taskId, name: clip(task.workflowName ?? task.description) || task.taskId,
        type: TYPE_BY_TASK[task.taskType] ?? 'agent', status: 'running', summary: null,
        startedAt: task.startedAt, endedAt: null, expiresAt: null, hasOutput: false, stoppable: true,
      });
    }
  }

  const byStart = (a: { startedAt: number | null }, b: { startedAt: number | null }) => (a.startedAt ?? 0) - (b.startedAt ?? 0);
  return { now: Date.now(), agents: agents.sort(byStart), jobs: jobs.sort(byStart) };
}

/** Used by the sessions service for the agent map: a job's output, its last part unless all of it is asked for. */
export async function readClaudeJobOutput(files: AgentMapFiles, taskId: string, full: boolean) {
  const states = [await readTranscript(files.transcript), ...(await readSubagents(files)).map((subagent) => subagent.state)];
  const outputFile = states.map((state) => state.jobs.get(taskId)?.outputFile).find(Boolean);
  // The path comes out of a transcript, so only the CLI's own output file for
  // this very task is read, whatever else a line might name.
  if (!outputFile || path.basename(outputFile) !== `${taskId}.output`) {
    return null;
  }
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(outputFile, 'r');
  } catch {
    return { text: '', size: 0, truncated: false, missing: true };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return null;
    }
    const start = Math.max(0, stat.size - (full ? FULL_BYTES : TAIL_BYTES));
    const buffer = Buffer.alloc(stat.size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return { text: buffer.toString('utf8', 0, bytesRead), size: stat.size, truncated: start > 0, missing: false };
  } finally {
    await handle.close();
  }
}

/** Used by the sessions service for the agent map: what one agent did, and its answer. */
export async function readClaudeAgentActivity(files: AgentMapFiles, agentId: string) {
  const subagents = await readSubagents(files);
  const agent = subagents.find((candidate) => candidate.id === agentId);
  if (!agent) {
    return null;
  }
  const states = [await readTranscript(files.transcript), ...subagents.map((subagent) => subagent.state)];
  const result = states.map((state) => state.agentCalls.get(agent.meta.toolUseId)?.result).find(Boolean);
  return { activity: agent.state.activity, result: result ?? agent.state.lastText };
}
