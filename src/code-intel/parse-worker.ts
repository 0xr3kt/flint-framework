import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import {
  isMainThread,
  parentPort,
  Worker,
} from 'node:worker_threads';
import type { ExtractionResult } from './types.js';
import { parseSource, getLanguageName } from './parser.js';
import { typescriptExtractor } from './extractors/typescript.js';
import { pythonExtractor } from './extractors/python.js';
import { vueSfcExtractor } from './extractors/vue-sfc.js';
import { getMultiLangExtractor } from './extractors/multi-lang.js';
import type { Extractor } from './extractors/base.js';

export interface ParseTask {
  filePath: string;
  relativePath: string;
}

export interface ParseResult {
  relativePath: string;
  content: string;
  result: ExtractionResult | null;
  error?: string;
}

interface IndexedParseTask extends ParseTask {
  index: number;
}

interface WorkerPayload {
  requestId: number;
  tasks: IndexedParseTask[];
}

interface IndexedParseResult extends ParseResult {
  index: number;
}

interface WorkerResponse {
  requestId: number;
  results?: IndexedParseResult[];
  error?: string;
}

function getExtractor(lang: string | null): Extractor {
  if (lang === 'python') return pythonExtractor;
  if (lang === 'vue') return vueSfcExtractor;
  if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript') return typescriptExtractor;
  if (lang) return getMultiLangExtractor(lang) ?? typescriptExtractor;
  return typescriptExtractor;
}

async function parseTasks(tasks: IndexedParseTask[]): Promise<IndexedParseResult[]> {
  const results: IndexedParseResult[] = [];

  for (const task of tasks) {
    try {
      const content = readFileSync(task.filePath, 'utf-8');
      const tree = await parseSource(task.filePath, content);
      if (!tree) {
        results.push({
          index: task.index,
          relativePath: task.relativePath,
          content,
          result: null,
        });
        continue;
      }

      const extractor = getExtractor(getLanguageName(task.filePath));
      const result = extractor.extract(tree, task.relativePath, content);
      tree.delete();
      results.push({
        index: task.index,
        relativePath: task.relativePath,
        content,
        result,
      });
    } catch (error) {
      results.push({
        index: task.index,
        relativePath: task.relativePath,
        content: '',
        result: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return results;
}

if (!isMainThread) {
  parentPort?.on('message', (payload: WorkerPayload) => {
    void parseTasks(payload.tasks)
      .then((results) => parentPort?.postMessage({
        requestId: payload.requestId,
        results,
      } satisfies WorkerResponse))
      .catch((error) => {
        parentPort?.postMessage({
          requestId: payload.requestId,
          error: error instanceof Error ? error.message : String(error),
        } satisfies WorkerResponse);
      });
  });
}

function workerCount(requested?: number): number {
  const configured = Number.parseInt(
    process.env.DEVSYNC_PARSE_WORKERS ?? '',
    10,
  );
  const desired = Number.isFinite(configured)
    ? configured
    : requested ?? Math.min(cpus().length, 12);
  return Math.max(1, Math.min(desired, cpus().length, 16));
}

function languageKey(filePath: string): string {
  return getLanguageName(filePath) ?? 'unknown';
}

function partitionTasks(
  files: ParseTask[],
  count: number,
): IndexedParseTask[][] {
  const byLanguage = new Map<string, IndexedParseTask[]>();
  files.forEach((file, index) => {
    appendTask(byLanguage, languageKey(file.filePath), { ...file, index });
  });

  const partitions = Array.from({ length: count }, () => [] as IndexedParseTask[]);
  const loads = new Array<number>(count).fill(0);
  const buckets = [...byLanguage.values()].sort(
    (left, right) => right.length - left.length,
  );

  for (const bucket of buckets) {
    if (bucket.length >= Math.ceil(files.length / count)) {
      for (const task of bucket) {
        const target = loads.indexOf(Math.min(...loads));
        partitions[target].push(task);
        loads[target]++;
      }
      continue;
    }

    const target = loads.indexOf(Math.min(...loads));
    partitions[target].push(...bucket);
    loads[target] += bucket.length;
  }

  return partitions.filter((partition) => partition.length > 0);
}

function appendTask(
  buckets: Map<string, IndexedParseTask[]>,
  key: string,
  task: IndexedParseTask,
): void {
  const bucket = buckets.get(key);
  if (bucket) bucket.push(task);
  else buckets.set(key, [task]);
}

interface PendingWorkerRequest {
  resolve: (results: IndexedParseResult[]) => void;
  reject: (error: Error) => void;
}

class PersistentParsePool {
  private readonly workers: Array<{
    worker: Worker;
    pending: Map<number, PendingWorkerRequest>;
  }>;
  private nextRequestId = 1;

  constructor(count: number) {
    this.workers = Array.from({ length: count }, () => {
      const pending = new Map<number, PendingWorkerRequest>();
      const worker = new Worker(new URL(import.meta.url), {
        execArgv: process.execArgv.filter(
          (argument) => !argument.startsWith('--input-type'),
        ),
      });
      worker.on('message', (message: WorkerResponse) => {
        const request = pending.get(message.requestId);
        if (!request) return;
        pending.delete(message.requestId);
        if (pending.size === 0) worker.unref();
        if (message.error) request.reject(new Error(message.error));
        else request.resolve(message.results ?? []);
      });
      worker.on('error', (error) => {
        for (const request of pending.values()) request.reject(error);
        pending.clear();
      });
      worker.unref();
      return { worker, pending };
    });
  }

  run(partitions: IndexedParseTask[][]): Promise<IndexedParseResult[][]> {
    return Promise.all(partitions.map((tasks, index) => {
      const slot = this.workers[index % this.workers.length];
      const requestId = this.nextRequestId++;
      slot.worker.ref();
      return new Promise<IndexedParseResult[]>((resolve, reject) => {
        slot.pending.set(requestId, { resolve, reject });
        slot.worker.postMessage({ requestId, tasks } satisfies WorkerPayload);
      });
    }));
  }
}

let persistentPool: PersistentParsePool | null = null;
let persistentPoolSize = 0;

function getPersistentPool(count: number): PersistentParsePool {
  if (!persistentPool || persistentPoolSize !== count) {
    persistentPool = new PersistentParsePool(count);
    persistentPoolSize = count;
  }
  return persistentPool;
}

export async function parseParallel(
  files: ParseTask[],
  concurrency?: number,
): Promise<ParseResult[]> {
  if (files.length === 0) return [];
  const workers = Math.min(workerCount(concurrency), files.length);
  const results: ParseResult[] = new Array(files.length);

  if (workers === 1 || files.length < 64) {
    for (const parsed of await parseTasks(
      files.map((file, index) => ({ ...file, index })),
    )) {
      results[parsed.index] = parsed;
    }
    return results;
  }

  const partitions = partitionTasks(files, workers);
  const batches = await getPersistentPool(workers).run(partitions);
  for (const batch of batches) {
    for (const parsed of batch) results[parsed.index] = parsed;
  }

  return results;
}

export function getOptimalWorkerCount(): number {
  return workerCount();
}
