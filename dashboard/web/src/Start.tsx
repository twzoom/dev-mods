import { useState } from 'react';
import { Confirm } from './Confirm';
import { hostNames } from './host';
import { DismissedError, type InboxItem, type Repo, type StartRequest, type StartResult, type WorkIssue } from './state';

export type Launch = (request: StartRequest) => Promise<StartResult>;
export type ConflictAction = Extract<InboxItem['action'], { type: 'conflict' }>;

/** Without an open issue there is no agent to resume. Inspect the same commits Git tested. */
export function InspectConflict({ repo, conflict }: { repo: Repo; conflict: ConflictAction['conflict'] }) {
  const { tips, published } = conflict;
  if (!tips || published) {
    const path = tips ? 'compare/' + tips.join('...') : 'branches';
    return <a className="button small" target="_blank" rel="noreferrer" href={`https://${repo.host}/${repo.owner}/${repo.name}/${path}`}>
      {tips ? 'Compare on GitHub' : 'Review branches'}</a>;
  }
  return <details><summary>Inspect locally</summary>
    <div>Run in {repo.folder} to compare the two commits.</div><code>git diff {tips.join(' ')} --</code>
  </details>;
}

export function workWarning(issue: WorkIssue, repo: Repo) {
  const incomplete = repo.flightPending ? 'Branch checks are still running.' : repo.flightError;
  const files = issue.overlaps?.map(({ path, branches }) => `${path} (${branches.join(', ')})`);
  const warning = files?.length && `#${issue.number} names files already being changed on other branches. ${files.join(' · ')}.`;
  if (incomplete || warning) return [incomplete, warning, 'Start work anyway?'].filter(Boolean).join(' ');
}

/** Branch and path names are data. Quote them, keeping the launcher's single-line limit. */
export function conflictContext({ conflict }: ConflictAction) {
  const quote = (value: string, limit: number) => {
    const safe = value.replace(/[\p{Cc}\u2028\u2029]/gu, ' ');
    const text = JSON.stringify(safe);
    return text.length <= limit ? text : JSON.stringify(safe.slice(0, Math.floor((limit - 3) / 2)) + '…');
  };
  const branches = conflict.branches.map(name => quote(name, 90)).join(' and ');
  const prefix = `Resolve the merge conflict between ${branches} in `;
  return prefix + quote(conflict.files.join(', '), 300 - prefix.length);
}

export function useStart(launch: Launch, note: (text: string) => void, fail: (text: string) => void) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<{ request: StartRequest; question: string; answer: string }>();

  async function run(request: StartRequest) {
    setBusy(true);
    note(`Starting ${hostNames[request.host]} on #${request.number}…`);
    fail('');
    try {
      note((await launch(request)).message);
    } catch (problem) {
      note('');
      if (problem instanceof DismissedError) {
        setAsking({ request: { ...request, dismissed: true }, question: `${problem.message}. Start another one anyway? This uses tokens.`, answer: 'Start anyway' });
      } else fail((problem as Error).message);
    } finally { setBusy(false); }
  }

  function start(request: StartRequest, question?: string, answer = 'Start work') {
    if (question) setAsking({ request, question, answer });
    else void run(request);
  }

  const dialog = asking ? <Confirm question={asking.question} answer={asking.answer} onAnswer={confirmed => {
    setAsking(undefined);
    if (confirmed) void run(asking.request);
  }} /> : undefined;
  return { start, busy, dialog };
}

export type Fix = (action: ConflictAction, number: number) => void;

export function FixButtons({ action, fix, busy, primary, small }: {
  action: ConflictAction; fix: Fix; busy: boolean; primary?: boolean; small?: boolean;
}) {
  return action.issues.map(number => <button type="button" key={number} disabled={busy}
    className={[primary && 'primary', small && 'small'].filter(Boolean).join(' ') || undefined} onClick={() => fix(action, number)}
    title={`Resume #${number} to fix this conflict. This uses tokens.`}>
    Fix conflict{action.issues.length > 1 && ` #${number}`}</button>);
}
