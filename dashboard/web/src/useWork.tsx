import { useState } from 'react';
import { affected } from '../../batch';
import type { BatchResolution } from '../../types';
import { Confirm } from './Confirm';
import { hostNames, saveHost, savedHost } from './host';
import { useMerge, type Merge } from './Merge';
import { conflictContext, useStart, workWarning, type Fix, type Launch } from './Start';
import type { Repo, Session, SessionAction, SessionHost, StartAction, WorkIssue } from './state';

export type Act = (session: Session, action: SessionAction) => Promise<string>;
export type WorkActions = { start: Launch; merge: Merge; act: Act;
  resolveBatch: (folder: string, request: BatchResolution) => Promise<string> };

/** Everything a row can do: start, resume, merge, fix a conflict and reach an agent. Reports through one note and failure. */
export function useWork(repos: Repo[], hosts: SessionHost[], actions: WorkActions) {
  const [note, setNote] = useState('');
  const [failure, setFailure] = useState('');
  const [preferred, setPreferred] = useState(savedHost);
  const [acting, setActing] = useState(false);
  const [stopping, setStopping] = useState<Session>();
  const [resolution, setResolution] = useState<{ folder: string; request: BatchResolution; question: string }>();
  const host = hosts.includes(preferred) ? preferred : hosts[0] ?? 'claude';
  const launch = useStart(actions.start, setNote, setFailure);
  const merger = useMerge(repos, actions.merge, setNote, setFailure);

  function start(repo: Repo, issue: WorkIssue, action: StartAction, agent = host) {
    const current = repo.issues?.find(item => item.number === issue.number) ?? issue;
    launch.start({ folder: repo.folder, number: issue.number, action, host: agent }, action === 'work' ? workWarning(current, repo) : undefined);
  }

  const fix: Fix = (action, number) => {
    if (!hosts.length) { setFailure('Enable Claude or Codex in Tools first.'); return; }
    const context = conflictContext(action);
    launch.start({ action: 'resume', folder: action.folder, host, number, context },
      `Resume #${number} in ${action.folder} with ${hostNames[host]}? This uses tokens. ${context}`, 'Fix conflict');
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

  async function run(action: () => Promise<string>) {
    setActing(true);
    setNote('');
    setFailure('');
    try { setNote(await action()); }
    catch (problem) { setFailure((problem as Error).message); }
    finally { setActing(false); }
  }

  const where = stopping && [stopping.repo ?? stopping.folder ?? 'an unknown folder', stopping.issue && `#${stopping.issue}`].filter(Boolean).join(' ');
  const dialog = launch.dialog ?? merger.dialog ?? (resolution && <Confirm question={resolution.question}
    answer={'defer' in resolution.request ? 'Defer' : 'Stop batch'}
    onAnswer={confirmed => {
      setResolution(undefined);
      if (confirmed) void run(() => actions.resolveBatch(resolution.folder, resolution.request));
    }} />) ?? (stopping && <Confirm answer="Stop"
    question={`Stop ${hostNames[stopping.host]} on ${where}? This interrupts its work.`}
    onAnswer={confirmed => { setStopping(undefined); if (confirmed) void run(() => actions.act(stopping, 'stop')); }} />);
  return {
    host, hosts, setHost: (id: SessionHost) => { setPreferred(id); saveHost(id); },
    start, fix, ask: merger.ask, resolveBatch,
    act: (session: Session, action: SessionAction) => { if (action === 'stop') setStopping(session); else void run(() => actions.act(session, action)); },
    merging: merger.merging || launch.busy, busy: merger.merging || launch.busy || acting,
    note, setNote, failure, setFailure, dialog,
  };
}
export type Work = ReturnType<typeof useWork>;

/** Which CLI Start and Resume use. Hidden when there is no choice. */
export function AgentSwitch({ work }: { work: Work }) {
  if (work.hosts.length < 2) return null;
  return <div className="labeled"><span className="muted" aria-hidden="true">Start with</span>
    <fieldset className="switch" aria-label="Agent for Start and Resume">{work.hosts.map(id => <label key={id}>
      <input type="radio" name="agent" checked={work.host === id} onChange={() => work.setHost(id)} />{hostNames[id]}</label>)}
    </fieldset></div>;
}
