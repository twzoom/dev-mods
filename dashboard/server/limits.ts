/** Turns each CLI's report of its usage limits into windows of percent left. */
import { readFile } from 'node:fs/promises';
import type { LimitWindow } from '../types.ts';

const left = (remaining: number) => Math.min(100, Math.max(0, Math.round(remaining * 10) / 10));
const isNumber = (value: unknown): value is number => Number.isFinite(value);

function window(id: string, label: string, remaining: number, resetsAt: number | undefined,
  readAt: number): LimitWindow {
  return { id, label, remaining: left(remaining), ...isNumber(resetsAt) && { resetsAt }, readAt };
}

/** Names a window from its length in minutes. */
export function windowLabel(minutes: number) {
  if (minutes === 300) return '5-hour';
  if (minutes === 10080) return 'Weekly';
  return minutes % 1440 ? `${Math.round(minutes / 6) / 10}-hour` : `${minutes / 1440}-day`;
}

const CLAUDE = { five_hour: '5-hour', seven_day: 'Weekly' };

/** What the status line last saved; nothing before its first reading. */
export async function claudeLimits(file: string): Promise<LimitWindow[]> {
  let text: string;
  try { text = await readFile(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const data = JSON.parse(text);
  if (data?.v !== 1 || !isNumber(data.at)) throw new Error('Unexpected limits.json');
  return Object.entries(CLAUDE).flatMap(([key, label]) => {
    const item = data[key];
    if (!isNumber(item?.used_percentage)) return [];
    const resets = isNumber(item.resets_at) ? item.resets_at * 1000 : undefined;
    return [window(key, label, 100 - item.used_percentage, resets, data.at * 1000)];
  });
}

type CodexWindow = { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null } | null;
type Snapshot = { limitId?: string | null; limitName?: string | null; primary?: CodexWindow; secondary?: CodexWindow };

/** The result of `account/rateLimits/read`. */
export function codexLimits(result: unknown, now: number): LimitWindow[] {
  const data = result as { rateLimits?: Snapshot; rateLimitsByLimitId?: Record<string, Snapshot> | null } | null;
  const buckets = Object.entries(data?.rateLimitsByLimitId
    ?? (data?.rateLimits ? { [data.rateLimits.limitId ?? 'codex']: data.rateLimits } : {}));
  return buckets.flatMap(([id, bucket]) => (['primary', 'secondary'] as const).flatMap(key => {
    const item = bucket?.[key];
    if (!isNumber(item?.usedPercent)) return [];
    const minutes = item.windowDurationMins;
    const length = isNumber(minutes) ? windowLabel(minutes) : key === 'primary' ? 'Primary' : 'Secondary';
    const label = buckets.length > 1 ? `${bucket.limitName ?? id} ${length}` : length;
    const resets = isNumber(item.resetsAt) ? item.resetsAt * 1000 : undefined;
    return [window(`${id}-${key}`, label, 100 - item.usedPercent, resets, now)];
  }));
}

type AgyBucket = { id?: string; name?: string; window?: string; remaining_fraction?: number; reset_time?: string };
type AgyGroup = { name?: string; buckets?: AgyBucket[] };

const AGY: Record<string, string> = { weekly: 'Weekly', five_hour: '5-hour', '5h': '5-hour' };

/** The output of `agy usage --json`. */
export function agyLimits(output: string, now: number): LimitWindow[] {
  const groups = JSON.parse(output)?.command?.data?.groups as AgyGroup[] | undefined;
  if (!Array.isArray(groups)) throw new Error('Unexpected `agy usage` output');
  return groups.flatMap(group => (group.buckets ?? []).flatMap(bucket => {
    if (!isNumber(bucket.remaining_fraction)) return [];
    const length = AGY[bucket.window ?? ''] ?? bucket.name ?? bucket.window ?? 'Limit';
    const label = groups.length > 1 ? `${group.name} ${length}` : length;
    return [window(bucket.id ?? label, label, bucket.remaining_fraction * 100,
      Date.parse(bucket.reset_time ?? ''), now)];
  }));
}
