import { useState } from 'react';
import { DEFAULTS, mergeQuestion } from '../../../plugins/gh-status/hooks/gh';
import { Confirm } from './Confirm';
import type { MergeResult, Pr, Repo } from './state';

export type Merge = (folder: string, number: number, head: string) => Promise<MergeResult>;
export type MergeTarget = { folder: string; number: number; head?: string };

/** Asks before merging, runs it and reports through the current screen's note and failure. */
export function useMerge(repos: Repo[], merge: Merge, onNote: (note: string) => void, onFailure: (failure: string) => void) {
  const [asking, setAsking] = useState<{ target: MergeTarget; question: string; answer: string }>();
  const [merging, setMerging] = useState(false);

  function ask(target: MergeTarget) {
    const pr = repos.find(repo => repo.folder === target.folder)?.prs?.find(item => item.number === target.number);
    if (!pr) { onFailure(`#${target.number} is no longer open`); return; }
    const asked = mergeQuestion(pr, DEFAULTS.mergeMethod, DEFAULTS.deleteBranch);
    onFailure('blocked' in asked ? asked.blocked : '');
    if (!('blocked' in asked)) setAsking({ target: { ...target, head: target.head ?? pr.head ?? '' }, ...asked });
  }

  async function run({ folder, number, head }: MergeTarget) {
    setMerging(true);
    onNote(`Merging #${number}…`);
    onFailure('');
    try {
      const result = await merge(folder, number, head ?? '');
      onNote(result.merged ? result.message : '');
      if (!result.merged) onFailure(result.message);
    } catch (problem) {
      onNote('');
      onFailure((problem as Error).message);
    } finally {
      setMerging(false);
    }
  }

  const dialog = asking && <Confirm question={asking.question} answer={asking.answer} onAnswer={confirmed => {
    setAsking(undefined);
    if (confirmed) void run(asking.target);
  }} />;
  return { ask, merging, dialog };
}

/** What keeps a pull request from merging yet, or nothing when it is ready. */
export const notReady = (pr: Pr) => pr.merge.state === 'ready' ? '' : pr.merge.reasons.join(', ') || pr.merge.state;

/** Merge for one pull request: live when it is ready, else disabled with the reasons in its title. */
export function MergeButton({ pr, busy, onMerge, primary, text = 'Merge' }: { pr: Pr; busy: boolean; onMerge: () => void; primary?: boolean; text?: string }) {
  const reasons = notReady(pr);
  return <button type="button" className={primary ? 'primary small' : 'small'} disabled={busy || reasons !== ''} onClick={onMerge}
    title={reasons ? `Can't merge yet: ${reasons}` : undefined}>{text}</button>;
}
