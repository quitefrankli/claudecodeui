import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import type { NormalizedMessage, SessionMapSubagent } from '@/shared/types.js';

type SessionFeatures = {
  messageCount: number;
  files: Record<string, number>;
  subagents: SessionMapSubagent[];
  topicChunks: string[];
  topicHash: string;
};

const EDIT_WEIGHT = 1;
const READ_WEIGHT = 0.4;
// A path in a command may only have been listed, so it counts for less.
const COMMAND_WEIGHT = 0.3;
const MAX_FILES = 300;
const MAX_COMMAND_LENGTH = 4_000;

// Roughly the model's 256-token window; longer chunks would be cut off unseen.
const CHUNK_LENGTH = 900;
const MAX_CHUNKS = 8;
// Bump when the text selection or model changes, so stored embeddings are remade.
const TOPIC_VERSION = 'minilm-l6-q8:1';

const EDIT_TOOL = /edit|write|patch/i;
const IGNORED_PATH = /(^|\/)(node_modules|\.git|dist|build|\.venv|__pycache__)(\/|$)|^\/(tmp|dev|proc|sys|usr|bin|etc)\//;
// The agents' own instructions: opening the same skill says nothing about the work.
const AGENT_INTERNAL_PATH = /\/\.(codex|claude|agents|config\/opencode)\/(skills|plugins|projects|sessions|memories)\//;
// Titles given before anyone said anything; they would make strangers look identical.
const PLACEHOLDER_TITLE = /^(untitled\b.*|new (session|chat|conversation)\b.*|\/[\w:-]+)$/i;
const COMMAND_PATH = /(?:^|[\s"'=(])((?:~|\.{1,2})?\/?(?:[\w@.+-]+\/)*[\w@+-][\w@.+-]*\.[a-zA-Z][a-zA-Z0-9]{0,5})(?=$|[\s"'):;,|&>])/g;

function parseInput(input: unknown): Record<string, unknown> {
  if (typeof input === 'string') {
    try {
      return parseInput(JSON.parse(input));
    } catch {
      return {};
    }
  }
  return input && typeof input === 'object' ? input as Record<string, unknown> : {};
}

function resolvePath(rawPath: string, cwd: string): string | null {
  const expanded = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
  if (!path.isAbsolute(expanded) && !cwd) {
    return null;
  }
  const resolved = path.resolve(cwd || '/', expanded);
  return IGNORED_PATH.test(resolved) || AGENT_INTERNAL_PATH.test(resolved) ? null : resolved;
}

/** Agents read most files with `cat` or `sed`, so paths in shell commands are part of the picture. */
function readCommandPaths(command: string, projectPath: string): string[] {
  const text = command.slice(0, MAX_COMMAND_LENGTH);
  const cd = /^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/.exec(text);
  const cdTarget = cd?.[1] ?? cd?.[2] ?? cd?.[3];
  const cwd = cdTarget ? path.resolve(projectPath || '/', cdTarget.replace(/^~(?=\/|$)/, os.homedir())) : projectPath;
  return [...text.matchAll(COMMAND_PATH)]
    // A bare `name.ext` is as likely a method call or a domain as a file.
    .filter((match) => match[1].includes('/'))
    .map((match) => resolvePath(match[1], cwd))
    .filter((filePath): filePath is string => filePath !== null);
}

/**
 * Files in a session's worktree count as the project's own, so that sessions
 * working on the same file are linked although each has its own copy.
 */
function collectFiles(
  messages: NormalizedMessage[],
  projectPath: string,
  worktreePath: string | null,
): Record<string, number> {
  const workingDirectory = worktreePath ?? projectPath;
  const weights = new Map<string, number>();
  const add = (touchedPath: string | null, weight: number) => {
    if (touchedPath) {
      const filePath = worktreePath && touchedPath.startsWith(worktreePath + path.sep)
        ? path.join(projectPath, touchedPath.slice(worktreePath.length))
        : touchedPath;
      weights.set(filePath, Math.max(weights.get(filePath) ?? 0, weight));
    }
  };
  const addTool = (toolName: string, rawInput: unknown) => {
    const input = parseInput(rawInput);
    const weight = EDIT_TOOL.test(toolName) ? EDIT_WEIGHT : READ_WEIGHT;
    // The names the providers use: Claude and Codex, OpenCode, notebooks, OpenCode's patches.
    const named = [input.file_path, input.filePath, input.notebook_path];
    if (/patch/i.test(toolName) && Array.isArray(input.files)) {
      named.push(...input.files);
    }
    for (const value of named) {
      if (typeof value === 'string') {
        add(resolvePath(value, workingDirectory), weight);
      }
    }
    if (typeof input.command === 'string') {
      for (const filePath of readCommandPaths(input.command, workingDirectory)) {
        add(filePath, COMMAND_WEIGHT);
      }
    }
  };

  for (const message of messages) {
    if (message.kind !== 'tool_use') {
      continue;
    }
    addTool(message.toolName ?? '', message.toolInput);
    for (const activity of message.subagentTools ?? []) {
      if (activity.kind === 'tool') {
        addTool(activity.toolName ?? '', activity.toolInput);
      }
    }
  }

  return Object.fromEntries([...weights].sort((a, b) => b[1] - a[1]).slice(0, MAX_FILES));
}

function collectSubagents(messages: NormalizedMessage[]): SessionMapSubagent[] {
  const agents = new Map<string, SessionMapSubagent>();
  for (const { subagent } of messages) {
    if (subagent?.id) {
      agents.set(subagent.id, {
        id: subagent.id,
        name: subagent.description || subagent.name || subagent.type || 'Subagent',
        status: subagent.status,
      });
    }
  }
  return [...agents.values()];
}

/** Drops what is pasted or injected rather than said: code, tags, links. */
function cleanTopicText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<([\w-]+)[^>]*>[\s\S]*?<\/\1>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectTopicChunks(messages: NormalizedMessage[], title: string): string[] {
  const chunks: string[] = [];
  let current = PLACEHOLDER_TITLE.test(title.trim()) ? '' : title.trim();
  for (const message of messages) {
    if (
      message.kind !== 'text' || message.role !== 'user' || typeof message.content !== 'string'
      || message.isLocalCommand || message.isLocalCommandStdout || message.isCompactSummary
    ) {
      continue;
    }
    // One huge paste must not outvote everything else that was said.
    const text = cleanTopicText(message.content).slice(0, CHUNK_LENGTH);
    if (!text) {
      continue;
    }
    if (current && current.length + text.length > CHUNK_LENGTH) {
      chunks.push(current);
      current = '';
    }
    current = current ? `${current}\n${text}` : text;
  }
  if (current) {
    chunks.push(current);
  }
  if (chunks.length <= MAX_CHUNKS) {
    return chunks;
  }
  // Spread over the whole conversation, first and last included.
  return Array.from({ length: MAX_CHUNKS }, (_, index) =>
    chunks[Math.round((index * (chunks.length - 1)) / (MAX_CHUNKS - 1))]);
}

/** Used by the Session Map index service to reduce a transcript to what the map compares. */
export function extractSessionFeatures(input: {
  title: string;
  projectPath: string;
  worktreePath: string | null;
  messages: NormalizedMessage[];
}): SessionFeatures {
  const topicChunks = collectTopicChunks(input.messages, input.title);
  return {
    messageCount: input.messages.filter((message) => message.kind === 'text').length,
    files: collectFiles(input.messages, input.projectPath, input.worktreePath),
    subagents: collectSubagents(input.messages),
    topicChunks,
    topicHash: topicChunks.length > 0
      ? createHash('sha256').update(JSON.stringify([TOPIC_VERSION, topicChunks])).digest('hex')
      : '',
  };
}
