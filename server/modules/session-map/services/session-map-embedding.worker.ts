/*
 * Child process that turns text into vectors with a small local model.
 *
 * It runs outside the server because one chunk keeps a CPU core busy for a
 * fifth of a second, and because ending the process is the only way to give
 * the model's memory back. Text never leaves the machine: the only network
 * access is downloading the model, once.
 *
 * Imports packages only, so it starts the same from source and from the build.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Tokenizer } from '@huggingface/tokenizers';
import * as ort from 'onnxruntime-web/wasm';

type EmbedRequest = { id: number; chunks: string[] };

const MODEL_URL = 'https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/751bff37182d3f1213fa05d7196b954e230abad9';
// Pinned by hash as well as revision: a truncated download must not be cached.
const MODEL_FILES = {
  model: { file: 'onnx/model_quantized.onnx', sha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1' },
  tokenizer: { file: 'tokenizer.json', sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0' },
  tokenizerConfig: { file: 'tokenizer_config.json', sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3' },
};
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_TOKENS = 256;

const modelDirectory = process.argv[2];

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function loadModelFile({ file, sha256: expected }: { file: string; sha256: string }): Promise<Buffer> {
  const target = path.join(modelDirectory, path.basename(file));
  const cached = await readFile(target).catch(() => null);
  if (cached && sha256(cached) === expected) {
    return cached;
  }
  const response = await fetch(`${MODEL_URL}/${file}`, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Downloading ${file} failed with HTTP ${response.status}`);
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (sha256(data) !== expected) {
    throw new Error(`Downloaded ${file} does not match its expected checksum`);
  }
  await mkdir(modelDirectory, { recursive: true });
  const partial = `${target}.${randomUUID()}.partial`;
  await writeFile(partial, data);
  await rename(partial, target);
  return data;
}

async function loadModel() {
  const [model, tokenizerJson, tokenizerConfig] = await Promise.all([
    loadModelFile(MODEL_FILES.model),
    loadModelFile(MODEL_FILES.tokenizer),
    loadModelFile(MODEL_FILES.tokenizerConfig),
  ]);
  ort.env.wasm.numThreads = 1;
  const tokenizer = new Tokenizer(JSON.parse(tokenizerJson.toString()), JSON.parse(tokenizerConfig.toString()));
  return { tokenizer, session: await ort.InferenceSession.create(model) };
}

function normalize(vector: Float32Array): Float32Array {
  const length = Math.hypot(...vector) || 1;
  return vector.map((value) => value / length);
}

async function embedChunk({ tokenizer, session }: Awaited<ReturnType<typeof loadModel>>, text: string): Promise<Float32Array> {
  const ids = Array.from(tokenizer.encode(text).ids).slice(0, MAX_TOKENS);
  const tensor = (values: number[]) =>
    new ort.Tensor('int64', BigInt64Array.from(values.map(BigInt)), [1, values.length]);
  const output = await session.run({
    input_ids: tensor(ids),
    attention_mask: tensor(ids.map(() => 1)),
    token_type_ids: tensor(ids.map(() => 0)),
  });
  const { data, dims } = output.last_hidden_state;
  const size = dims[2];
  const sum = new Float32Array(size);
  for (let token = 0; token < ids.length; token += 1) {
    for (let index = 0; index < size; index += 1) {
      sum[index] += (data as Float32Array)[token * size + index];
    }
  }
  return normalize(sum);
}

async function embed(chunks: string[]): Promise<number[]> {
  modelPromise ??= loadModel();
  const model = await modelPromise;
  let sum: Float32Array | null = null;
  for (const chunk of chunks) {
    const vector = await embedChunk(model, chunk);
    sum = sum ? sum.map((value, index) => value + vector[index]) : vector;
  }
  return sum ? Array.from(normalize(sum)) : [];
}

let modelPromise: ReturnType<typeof loadModel> | null = null;

os.setPriority(os.constants.priority.PRIORITY_LOW);

process.on('message', ({ id, chunks }: EmbedRequest) => {
  embed(chunks).then(
    (vector) => process.send?.({ id, vector }),
    (error: unknown) => process.send?.({ id, error: error instanceof Error ? error.message : String(error) }),
  );
});

// The server went away without stopping this process.
process.on('disconnect', () => process.exit(0));
