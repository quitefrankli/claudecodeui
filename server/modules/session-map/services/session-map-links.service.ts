import type { SessionMapIndexEntry, SessionMapLink, SessionMapProjectLink } from '@/shared/types.js';

type Candidate = SessionMapLink & { score: number };
type ProjectSession = { id: string; projectKey: string; projectPath: string };
type TimedSession = { id: string; lastActivity: string | null };

// Every session keeps only its closest matches; all pairs would be a hairball.
const MAX_LINKS_PER_SESSION = 3;
const MIN_TOPIC_SCORE = 0.35;
const MIN_FILE_SCORE = 0.08;
const MAX_LISTED_FILES = 6;
// This many sessions reaching into the other project make the tie as strong as it gets.
const FULL_REACH_SESSIONS = 5;
const MIN_REACH_WEIGHT = 0.6;
const MIN_PROJECT_TOPIC_SCORE = 0.05;
const TIME_WINDOW_MS = 24 * 60 * 60 * 1000;

/** A link survives when either end counts it among its closest. */
function keepClosest(candidates: Candidate[]): SessionMapLink[] {
  const counts = new Map<string, number>();
  const kept: SessionMapLink[] = [];
  for (const { score: _score, ...link } of candidates.sort((a, b) => b.score - a.score)) {
    const sourceCount = counts.get(link.source) ?? 0;
    const targetCount = counts.get(link.target) ?? 0;
    if (sourceCount >= MAX_LINKS_PER_SESSION && targetCount >= MAX_LINKS_PER_SESSION) {
      continue;
    }
    counts.set(link.source, sourceCount + 1);
    counts.set(link.target, targetCount + 1);
    kept.push(link);
  }
  return kept;
}

/**
 * Subtracts what all sessions have in common before comparing. Every one of
 * them is a person asking for code changes, so raw similarity is high
 * everywhere and says little.
 */
function centerVectors(entries: SessionMapIndexEntry[]): Array<{ id: string; vector: Float32Array }> {
  const withVectors = entries.filter((entry) => entry.embedding !== null);
  if (withVectors.length === 0) {
    return [];
  }
  const size = withVectors[0].embedding!.length;
  const mean = new Float32Array(size);
  // With only a few sessions the mean is mostly those sessions themselves.
  if (withVectors.length >= 8) {
    for (const { embedding } of withVectors) {
      for (let index = 0; index < size; index += 1) {
        mean[index] += embedding![index] / withVectors.length;
      }
    }
  }
  return withVectors.map(({ sessionId, embedding }) => {
    const vector = embedding!.map((value, index) => value - mean[index]);
    const length = Math.hypot(...vector) || 1;
    return { id: sessionId, vector: vector.map((value) => value / length) };
  });
}

function findTopicLinks(entries: SessionMapIndexEntry[]): SessionMapLink[] {
  const vectors = centerVectors(entries);
  const candidates: Candidate[] = [];
  for (let a = 0; a < vectors.length; a += 1) {
    for (let b = a + 1; b < vectors.length; b += 1) {
      let score = 0;
      for (let index = 0; index < vectors[a].vector.length; index += 1) {
        score += vectors[a].vector[index] * vectors[b].vector[index];
      }
      if (score >= MIN_TOPIC_SCORE) {
        candidates.push({
          source: vectors[a].id, target: vectors[b].id, kind: 'topic', weight: Math.min(1, score), score,
        });
      }
    }
  }
  return keepClosest(candidates);
}

/** Cosine similarity over touched files, where a file few sessions touch counts for more. */
function findFileLinks(entries: SessionMapIndexEntry[]): SessionMapLink[] {
  const sessionsByFile = new Map<string, Array<{ id: string; weight: number }>>();
  for (const entry of entries) {
    for (const [filePath, weight] of Object.entries(entry.files)) {
      const sessions = sessionsByFile.get(filePath) ?? [];
      sessions.push({ id: entry.sessionId, weight });
      sessionsByFile.set(filePath, sessions);
    }
  }

  const squaredLengths = new Map<string, number>();
  const pairs = new Map<string, { source: string; target: string; dot: number; files: Array<[string, number]> }>();
  for (const [filePath, sessions] of sessionsByFile) {
    const rarity = Math.log(1 + entries.length / sessions.length);
    for (let a = 0; a < sessions.length; a += 1) {
      const first = sessions[a];
      squaredLengths.set(first.id, (squaredLengths.get(first.id) ?? 0) + (first.weight * rarity) ** 2);
      for (let b = a + 1; b < sessions.length; b += 1) {
        const second = sessions[b];
        const key = `${first.id}\u0000${second.id}`;
        const pair = pairs.get(key) ?? { source: first.id, target: second.id, dot: 0, files: [] };
        const contribution = first.weight * second.weight * rarity ** 2;
        pair.dot += contribution;
        pair.files.push([filePath, contribution]);
        pairs.set(key, pair);
      }
    }
  }

  const candidates: Candidate[] = [];
  for (const { source, target, dot, files } of pairs.values()) {
    const score = dot / Math.sqrt(squaredLengths.get(source)! * squaredLengths.get(target)!);
    if (score >= MIN_FILE_SCORE) {
      candidates.push({
        source,
        target,
        kind: 'files',
        // The square root spreads out scores that are mostly small.
        weight: Math.min(1, Math.sqrt(score)),
        score,
        files: files.sort((a, b) => b[1] - a[1]).slice(0, MAX_LISTED_FILES).map(([filePath]) => filePath),
        sharedFileCount: files.length,
      });
    }
  }
  return keepClosest(candidates);
}

/** Used by the Session Map service for the links that only change when the index does. */
export function findContentLinks(entries: SessionMapIndexEntry[]): SessionMapLink[] {
  return [...findTopicLinks(entries), ...findFileLinks(entries)];
}

/**
 * Used by the Session Map service to place projects that belong together side
 * by side. Work reaching from one project into the other's folder is what shows
 * that they are connected. Similar topics are a weak hint, and always rank below it.
 */
export function findProjectLinks(sessions: ProjectSession[], entries: SessionMapIndexEntry[]): SessionMapProjectLink[] {
  const entriesById = new Map(entries.map((entry) => [entry.sessionId, entry]));
  const projects = new Map<string, { path: string; entries: SessionMapIndexEntry[] }>();
  for (const { id, projectKey, projectPath } of sessions) {
    const entry = entriesById.get(id);
    if (entry) {
      const project = projects.get(projectKey) ?? { path: projectPath, entries: [] };
      project.entries.push(entry);
      projects.set(projectKey, project);
    }
  }

  // One averaged vector per project, compared like sessions are: without what all have in common.
  const averages = [...projects].flatMap(([key, project]): SessionMapIndexEntry[] => {
    const vectors = project.entries.flatMap(({ embedding }) => (embedding ? [embedding] : []));
    return vectors.length === 0 ? [] : [{
      ...project.entries[0],
      sessionId: key,
      embedding: vectors[0].map((_, index) => vectors.reduce((sum, vector) => sum + vector[index], 0) / vectors.length),
    }];
  });
  const topics = new Map(centerVectors(averages).map(({ id, vector }) => [id, vector]));

  const countReaching = (from: SessionMapIndexEntry[], folder: string) =>
    from.filter(({ files }) => Object.keys(files).some((filePath) => filePath.startsWith(`${folder}/`))).length;

  const links: SessionMapProjectLink[] = [];
  const all = [...projects];
  for (let a = 0; a < all.length; a += 1) {
    for (let b = a + 1; b < all.length; b += 1) {
      const [source, first] = all[a];
      const [target, second] = all[b];
      // A folder holding the other reaches into it by nature.
      const isNested = !first.path || !second.path
        || `${first.path}/`.startsWith(`${second.path}/`) || `${second.path}/`.startsWith(`${first.path}/`);
      const reaching = isNested ? 0
        : countReaching(first.entries, second.path) + countReaching(second.entries, first.path);
      const firstTopic = topics.get(source);
      const secondTopic = topics.get(target);
      const topicScore = firstTopic && secondTopic
        ? firstTopic.reduce((sum, value, index) => sum + value * secondTopic[index], 0) : 0;
      if (reaching > 0) {
        const strength = Math.min(1, reaching / FULL_REACH_SESSIONS);
        links.push({ source, target, weight: MIN_REACH_WEIGHT + (1 - MIN_REACH_WEIGHT) * strength });
      } else if (topicScore >= MIN_PROJECT_TOPIC_SCORE) {
        links.push({ source, target, weight: Math.min(MIN_REACH_WEIGHT, topicScore) / 2 });
      }
    }
  }
  return links;
}

/** Used by the Session Map service; chains each session to the next one worked on within a day. */
export function findTimeLinks(sessions: TimedSession[]): SessionMapLink[] {
  const timed = sessions
    .map(({ id, lastActivity }) => ({ id, at: lastActivity ? Date.parse(lastActivity) : NaN }))
    .filter(({ at }) => Number.isFinite(at))
    .sort((a, b) => a.at - b.at);
  return timed.slice(1).flatMap((session, index) => {
    const gap = session.at - timed[index].at;
    return gap < TIME_WINDOW_MS
      ? [{ source: timed[index].id, target: session.id, kind: 'time' as const, weight: 1 - gap / TIME_WINDOW_MS }]
      : [];
  });
}
