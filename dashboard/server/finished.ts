// The tasks a repository finished last, from GitHub's list of closed issues and pull requests. No I/O.
import type { FinishedTask } from '../types.ts';

const SHOWN = 3;
/** The words GitHub closes an issue by, and the issue. */
const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:([\w.-]+\/[\w.-]+)?#|https?:\/\/[\w.:-]+\/([\w.-]+\/[\w.-]+)\/issues\/)(\d{1,9})\b/gi;

type Row = { number: number; title: string; html_url: string; body?: string | null; closed_at?: string | null; state_reason?: string | null;
  pull_request?: { merged_at?: string | null } };

/** The issues of `own` (`owner/name`) that a pull request names as its own: by a closing word, or first in its title. */
function issuesOf({ title, body }: Row, own: string) {
  const named = /^#(\d{1,9})\b/.exec(title);
  return [...named ? [Number(named[1])] : [], ...[...(body ?? '').matchAll(CLOSES)]
    .filter(match => (match[1] ?? match[2] ?? own).toLowerCase() === own.toLowerCase()).map(match => Number(match[3]))];
}

/**
 * Issues closed as completed and merged pull requests, by when that happened, newest first. An issue and its pull request
 * are one task, which is the issue.
 */
export function finishedTasks(rows: Row[], own: string): FinishedTask[] {
  const issues = new Set(rows.filter(row => !row.pull_request && !['not_planned', 'duplicate'].includes(row.state_reason ?? '')).map(row => row.number));
  return rows.flatMap(row => {
    const pr = row.pull_request;
    if (pr ? issuesOf(row, own).some(number => issues.has(number)) : !issues.has(row.number)) return [];
    const at = Date.parse((pr ? pr.merged_at : row.closed_at) ?? '');
    return Number.isFinite(at) ? [{ number: row.number, title: row.title, url: row.html_url, at, ...pr && { pr: true as const } }] : [];
  }).sort((a, b) => b.at - a.at || b.number - a.number).slice(0, SHOWN);
}
