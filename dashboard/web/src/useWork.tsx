import { useState } from 'react';
import { affected } from '../../batch';
import { hasWork } from '../../waits';
import type { BatchResolution } from '../../types';
import { Confirm } from './Confirm';
import { boxes, boxOf } from './files';
import { MockupDialog, type MockupActions } from './Mockups';
import { chooseHost, hostNames, saveAuto, savedAuto, saveHost, savedHost } from './host';
import { autoTitle } from './Limits';
import { endsText, stopText } from './sessions';
import { useMerge, type Merge } from './Merge';
import { conflictContext, useStart, workWarning, type Fix, type Launch } from './Start';
import type { ReviewActions } from './Review';
import { issueKey } from './work';
import type { AgentAsk, AskAnswer, Repo, Session, SessionAction, SessionHost, StartAction, UsageState, WorkIssue } from './state';

export type Act = (session: Session, action: SessionAction) => Promise<string>;
/** What the owner tells an agent. Each answers with what was done. */
export type TalkActions = MockupActions & {
  answer: (session: Session, ask: AgentAsk, answer: AskAnswer) => Promise<string>;
  /** `ends`: the owner knows that this ends what the agent still runs. `share`: files that go along. */
  reply: (session: Session, text: string, ends?: true, share?: string) => Promise<string>;
};
export type WorkActions = { start: Launch; merge: Merge; act: Act; talk: TalkActions; reviews: ReviewActions;
  resolveBatch: (folder: string, request: BatchResolution) => Promise<string>;
  /** Hides an Inbox item by its ID. */
  dismiss: (id: string) => Promise<string>;
  /** Hides ended sessions. */
  clear: (sessions: Session[]) => Promise<string> };

/** Everything a row can do: start, resume, merge, fix a conflict, and reach or answer an agent. Reports through one note and failure. */
export function useWork(repos: Repo[], hosts: SessionHost[], actions: WorkActions, sessions: Session[] = [], usage?: UsageState, now = Date.now()) {
  const [note, setNote] = useState('');
  const [failure, setFailure] = useState('');
  const [preferred, setPreferred] = useState(savedHost);
  const [auto, setAuto] = useState(savedAuto);
  const [acting, setActing] = useState(false);
  const [stopping, setStopping] = useState<Session>();
  const [resolution, setResolution] = useState<{ folder: string; request: BatchResolution; question: string }>();
  const [ending, setEnding] = useState<{ session: Session; decide: (confirmed: boolean) => void }>();
  const [reviewing, setReviewing] = useState<{ folder: string; number: number; session: Session }>();
  const { host, manual, pick } = chooseHost({ auto, preferred, hosts, usage, now });
  // What the row of the issue holds goes with a start. A conflict's fix names its files itself.
  const launch = useStart(request => request.context !== undefined ? actions.start(request)
    : boxes.send([boxOf(issueKey(request.folder, request.number), sessions.filter(({ repo, issue }) => repo === request.folder && issue === request.number))], ([share]) => actions.start(share ? { ...request, share } : request)), setNote, setFailure);
  const merger = useMerge(repos, actions.merge, setNote, setFailure);

  function start(repo: Repo, issue: WorkIssue, action: StartAction, agent = host) {
    const current = repo.issues?.find(item => item.number === issue.number) ?? issue;
    launch.start({ folder: repo.folder, number: issue.number, action, host: agent }, action === 'work' ? workWarning(current, repo) : undefined);
  }

  const fix: Fix = (action, number) => {
    if (!hosts.length) { setFailure('Enable Claude or Codex under Update first.'); return; }
    const context = conflictContext(action);
    launch.start({ action: 'resume', folder: action.folder, host, number, context },
      `Resume #${number} in ${action.folder} with ${hostNames[host]}? This uses tokens.${autoTitle(pick, now)} ${context}`, 'Fix conflict');
  };

  function resolveBatch({ folder, batch }: Repo, defer?: number) {
    if (!batch || batch.stopped || batch.finished) return;
    const numbers = affected(batch.issues, defer);
    const list = new Intl.ListFormat('en').format(numbers.map(n => `#${n}`));
    const preview = { id: batch.id, affected: numbers };
    setResolution(defer === undefined
      ? { folder, request: { ...preview, stop: true },
        question: `Stop the batch in ${folder} for ${list}? No more jobs will start. Running agents continue and open issues stay open.` }
      : { folder, request: { ...preview, defer },
        question: `Defer ${list} in ${folder} for this batch? ${numbers.length > 1 ? 'This includes jobs waiting on #' + defer + '. ' : ''}Other jobs continue. These issues stay open for later.` });
  }

  /** Says whether it worked, so that a form can keep what was typed. */
  async function run(action: () => Promise<string>) {
    setActing(true);
    setNote('');
    setFailure('');
    try { setNote(await action()); return true; }
    catch (problem) { setFailure((problem as Error).message); return false; }
    finally { setActing(false); }
  }

  /**
   * Claude's next turn begins with a new process, so what the old one still runs ends. Codex goes on beside it.
   * `files` names the box whose files go along.
   */
  function reply(session: Session, text: string, files?: string): Promise<boolean> {
    const send = (ends?: true) => run(() => boxes.send(files ? [files] : [], ([share]) => actions.talk.reply(session, text, ends, share)));
    if (session.host !== 'claude' || !hasWork(session)) return send();
    return new Promise(done => setEnding({ session, decide: confirmed => {
      setEnding(undefined);
      done(confirmed ? send(true) : false);
    } }));
  }

  const where = stopping && [stopping.repo ?? stopping.folder ?? 'an unknown folder', stopping.issue && `#${stopping.issue}`].filter(Boolean).join(' ');
  const dialog = launch.dialog ?? merger.dialog ?? (resolution && <Confirm question={resolution.question}
    answer={'defer' in resolution.request ? 'Defer' : 'Stop batch'}
    onAnswer={confirmed => {
      setResolution(undefined);
      if (confirmed) void run(() => actions.resolveBatch(resolution.folder, resolution.request));
    }} />) ?? (stopping && <Confirm answer="Stop"
    question={`Stop ${hostNames[stopping.host]} on ${where}? This interrupts its work.${stopText(stopping)}`}
    onAnswer={confirmed => { setStopping(undefined); if (confirmed) void run(() => actions.act(stopping, 'stop')); }} />) ?? (ending && <Confirm answer="Go on"
    question={endsText(ending.session)} onAnswer={ending.decide} />) ?? (reviewing && <MockupDialog
    folder={reviewing.folder} number={reviewing.number} url={reviewing.session.mockupsUrl} actions={actions.talk}
    // The agent can move on, or its idle process end, while the dialog is open.
    agent={sessions.find(({ host: tool, id }) => tool === reviewing.session.host && id === reviewing.session.id) ?? reviewing.session}
    onCancel={() => setReviewing(undefined)} onDone={message => { setReviewing(undefined); setFailure(''); setNote(message); }} />);
  return {
    /** `pick` is there while Auto chooses `host`; `manual` is the owner's last choice. */
    host, manual, pick, hosts, usage,
    setHost: (id: SessionHost) => { setPreferred(id); saveHost(id); setAuto(false); saveAuto(false); },
    pickAuto: () => { setAuto(true); saveAuto(true); },
    start, fix, ask: merger.ask, resolveBatch,
    act: (session: Session, action: SessionAction) => { if (action === 'stop') setStopping(session); else void run(() => actions.act(session, action)); },
    /** `files` names the box of each question that has one. */
    answer: (session: Session, ask: AgentAsk, answer: AskAnswer, files: Record<string, string> = {}) =>
      run(() => boxes.send(Object.values(files), found => {
        const shares = Object.fromEntries(Object.keys(files).flatMap((id, index) => found[index] ? [[id, found[index]]] : []));
        return actions.talk.answer(session, ask, 'answers' in answer && Object.keys(shares).length ? { ...answer, shares } : answer);
      })),
    reply,
    /** Points the agent at the reviews of a pull request that wait for it. */
    resumeReview: (folder: string, pr: number) => void run(() => actions.reviews.resume(folder, pr, host)),
    dismissReview: (folder: string, pr: number, reviews: number[]) =>
      void run(() => actions.reviews.change(folder, pr, { type: 'dismiss', reviews }).then(() => `The review on PR #${pr} no longer waits for the agent`)),
    /** Hides these cache warnings of one row. */
    dismissWarnings: (ids: string[]) => void run(() => Promise.all(ids.map(actions.dismiss)).then(([said]) => said)),
    clear: (ended: Session[]) => void run(() => actions.clear(ended)),
    review: (folder: string, number: number, session: Session) => setReviewing({ folder, number, session }),
    merging: merger.merging || launch.busy, busy: merger.merging || launch.busy || acting,
    note, setNote, failure, setFailure, dialog,
  };
}
export type Work = ReturnType<typeof useWork>;

/** The same choice as entries of a menu. */
export function AgentChoice({ work }: { work: Work }) {
  if (work.hosts.length < 2) return null;
  const chosen = (id: SessionHost) => !work.pick && work.host === id;
  return <>{work.hosts.map(id => <button key={id} type="button" aria-pressed={chosen(id)} onClick={() => work.setHost(id)}>
    Start with {hostNames[id]}{chosen(id) && ' ✓'}</button>)}
    <button type="button" aria-pressed={Boolean(work.pick)} onClick={work.pickAuto}>Start with Auto{work.pick && ' ✓'}</button></>;
}

/** Which CLI Start and Resume use. Hidden when there is no choice. */
export function AgentSwitch({ work }: { work: Work }) {
  if (work.hosts.length < 2) return null;
  return <div className="labeled"><span className="muted" aria-hidden="true">Start with</span>
    <fieldset className="switch" aria-label="Agent for Start and Resume">{work.hosts.map(id => <label key={id}>
      <input type="radio" name="agent" checked={!work.pick && work.host === id} onChange={() => work.setHost(id)} />{hostNames[id]}</label>)}
      <label title="Starts the one with the most room left"><input type="radio" name="agent" checked={Boolean(work.pick)} onChange={work.pickAuto} />Auto</label>
    </fieldset></div>;
}
