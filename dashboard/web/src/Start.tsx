import { useState } from 'react';
import { Choose } from './Choose';
import { Confirm } from './Confirm';
import { hostNames } from './host';
import type { InboxItem, Repo, StartChoice, StartRequest, StartResult, WorkIssue } from './state';

export type Launch = (request: StartRequest) => Promise<StartResult>;
export type ConflictAction = Extract<InboxItem['action'], { type: 'conflict' }>;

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

export function modelChoice(request: StartRequest, key: string, choice: number) {
  return { ...request, key, choice };
}

export function useStart(launch: Launch, note: (text: string) => void, fail: (text: string) => void) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<{ request: StartRequest; question: string; answer: string }>();
  const [choosing, setChoosing] = useState<{ request: StartRequest; question: string } & StartChoice>();

  async function run(request: StartRequest) {
    setBusy(true);
    note(`Starting ${hostNames[request.host]} on #${request.number}…`);
    fail('');
    try {
      const { message, key, choices } = await launch(request);
      note(choices ? '' : message);
      if (choices && key) setChoosing({ request, question: message, key, choices });
    } catch (problem) {
      note('');
      fail((problem as Error).message);
    } finally { setBusy(false); }
  }

  function start(request: StartRequest, question?: string, answer = 'Start work') {
    if (question) setAsking({ request, question, answer });
    else void run(request);
  }

  const dialog = asking ? <Confirm question={asking.question} answer={asking.answer} onAnswer={confirmed => {
    setAsking(undefined);
    if (confirmed) void run(asking.request);
  }} /> : choosing && <Choose question={choosing.question} choices={choosing.choices} onAnswer={choice => {
    setChoosing(undefined);
    if (choice !== undefined) void run(modelChoice(choosing.request, choosing.key, choice));
  }} />;
  return { start, busy, dialog };
}
