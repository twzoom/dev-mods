import { isFor } from '../../ci';
import { liveAgent } from './sessions';
import type { Repo, Session, WorkIssue } from './state';

/** Labels that say an issue is nothing to start. */
const PARKED = ['wontfix', 'duplicate', 'invalid', 'question'];
/** How many issues are named when none is ready. */
const NAMED = 3;
/** The one to start, if any is ready, and why it or none is suggested. */
export type NextUp = { issue?: WorkIssue; why: string };

const has = (issue: WorkIssue, label: string) => issue.labels.some(item => item.toLowerCase() === label);
const issues = (count: number) => `${count} ${count === 1 ? 'issue waits' : 'issues wait'} for it`;

/** Why an issue should not be started now, as the end of a sentence that begins with its number. */
export function held(repo: Repo, sessions: Session[], issue: WorkIssue): string | undefined {
  if (issue.inWork || repo.prs?.some(pr => isFor(pr, issue)) || liveAgent(sessions, repo.folder, issue.number)) return 'is in work';
  const { batch, viewer } = repo;
  if (batch && !batch.stopped && !batch.finished && batch.issues.some(({ number }) => number === issue.number)) return 'is in the batch';
  if (issue.blockers?.length) {
    return `waits for ${new Intl.ListFormat('en').format(issue.blockers.map(({ repo: other, number }) => `${other ?? ''}#${number}`))}`;
  }
  const parked = PARKED.find(label => has(issue, label));
  if (parked) return `is labeled ${parked}`;
  if (issue.assignees.length && !viewer) return 'is assigned, and your GitHub account could not be read';
  if (issue.assignees.length && !issue.assignees.some(name => name.toLowerCase() === viewer!.toLowerCase())) return 'is assigned to someone else';
  if (issue.unsure) return 'may wait for something that could not be read';
}

/** The issue to do next: nothing holds it up, and of those the one that disturbs least and frees most. */
export function nextUp(repo: Repo, sessions: Session[] = []): NextUp | undefined {
  if (!repo.issues) return;
  if (!repo.issues.length) return { why: 'No open issues' };
  const waiting = (number: number) => repo.issues!.filter(({ blockers }) => blockers?.some(item => !item.repo && item.number === number)).length;
  const reasons = repo.issues.map(issue => ({ issue, reason: held(repo, sessions, issue), frees: waiting(issue.number) }));
  const [best] = reasons.filter(({ reason }) => !reason).sort((a, b) => Number(Boolean(a.issue.overlaps?.length)) - Number(Boolean(b.issue.overlaps?.length))
    || b.frees - a.frees || Number(has(b.issue, 'bug')) - Number(has(a.issue, 'bug')) || a.issue.number - b.issue.number);
  if (best) {
    return { issue: best.issue, why: ['Nothing blocks it', best.frees > 0 && issues(best.frees),
      best.issue.overlaps?.length && 'it names files that another branch changes'].filter(Boolean).join(' · ') };
  }
  const named = reasons.sort((a, b) => a.issue.number - b.issue.number).slice(0, NAMED).map(({ issue, reason }) => `#${issue.number} ${reason}`);
  const more = reasons.length - named.length;
  return { why: `Nothing ready: ${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}` };
}
