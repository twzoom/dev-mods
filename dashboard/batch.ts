import type { BatchIssue } from './types.ts';

/** The saved order puts every job after its prerequisites. Never follow a dependency through a job already under way. */
export function affected(issues: BatchIssue[], defer?: number): number[] {
  if (defer === undefined) return issues.filter(issue => !issue.deferred && issue.state !== 'merged').map(issue => issue.number);
  const held = new Set([defer]);
  for (const issue of issues) {
    if (!issue.deferred && issue.state === 'waiting' && issue.after.some(item => held.has(item.number))) held.add(issue.number);
  }
  return [...held];
}
