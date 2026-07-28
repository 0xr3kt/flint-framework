import { z } from 'zod';

export type OutputFormat = 'text' | 'json';

export const briefParam = z.boolean().optional().default(true).describe('Compact output');
export const formatParam = z.enum(['text', 'json']).optional().default('text').describe('text or json');
export const maxItemsParam = z.number().int().positive().optional().describe('Max items');
export const budgetParam = z.number().int().positive().optional().describe('Max response tokens');

const KIND_ABBR: Record<string, string> = {
  function: 'fn',
  method: 'meth',
  class: 'cls',
  interface: 'iface',
  type_alias: 'type',
  variable: 'var',
  component: 'cmp',
};

function baseName(filePath: string): string {
  const parts = filePath.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

export function shortKind(kind: string): string {
  return KIND_ABBR[kind] ?? kind;
}

export function shortPath(filePath: string): string {
  const parts = filePath.split('/').filter(Boolean);
  if (parts.length <= 2) return parts.join('/');
  return parts[parts.length - 1] ?? filePath;
}

export function makePathShortener(paths: string[]): (filePath: string) => string {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const name = baseName(path);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  return (filePath: string) => {
    const parts = filePath.split('/').filter(Boolean);
    if (parts.length <= 2) return parts.join('/');
    const name = parts[parts.length - 1] ?? filePath;
    return (counts.get(name) ?? 0) > 1 ? parts.slice(-2).join('/') : name;
  };
}

export function fmtSym(
  name: string,
  kind: string,
  file: string,
  line: number,
  extra?: string,
  shorten: (filePath: string) => string = shortPath,
): string {
  const suffix = extra ? ` | ${extra}` : '';
  return `${name} (${shortKind(kind)}) ${shorten(file)}:${line}${suffix}`;
}

export function truncList<T>(
  items: T[],
  max: number,
  fmt: (item: T, index: number) => string,
): string[] {
  const shown = items.slice(0, max).map(fmt);
  if (items.length > max) shown.push(`+${items.length - max} more`);
  return shown;
}

export function compact(...parts: Array<string | number | false | null | undefined>): string {
  return parts
    .filter((part): part is string | number => part !== false && part !== null && part !== undefined && part !== '')
    .map((part) => String(part))
    .join(' | ');
}

export function changeDelta(additions: number, deletions: number): string {
  return `+${additions}/-${deletions}`;
}

export function isoDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

export function safeStringArray(raw: string | string[] | null | undefined): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === 'string');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export function resolveMaxItems(
  maxItems: number | undefined,
  brief: boolean,
  briefDefault = 10,
  normalDefault = 20,
): number {
  return Math.max(1, Math.floor(maxItems ?? (brief ? briefDefault : normalDefault)));
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

export function toolResult<T extends Record<string, unknown>>(
  _format: OutputFormat,
  data: T,
  text: string,
) {
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: data,
  };
}
