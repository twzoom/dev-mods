import { useState } from 'react';
import { ago } from '../../../plugins/gh-status/hooks/gh';
import { labels as actionLabels, type Act } from './Agents';
import { Confirm } from './Confirm';
import { follow } from './follow';
import { Header, type Status } from './Header';
import { repoPath } from './routes';
import { hostNames, savedHost } from './host';
import { conflictContext, useStart, type ConflictAction, type Launch } from './Start';
import { useMerge, type Merge } from './Merge';
import type { InboxItem, Repo, SessionHost } from './state';

export type { Merge };
type MergeAction = Extract<InboxItem['action'], { type: 'merge' }>;

const labels: Record<string, [string, string]> = {
  'agent-waiting': ['ASKING', 'asking'], 'agent-resume': ['RESUME', 'asking'], mockups: ['MOCKUPS', 'asking'],
  'pr-ready': ['READY', 'passing'], 'ci-failing': ['FAILING', 'failing'],
  conflict: ['CONFLICT', 'failing'], 'update-failed': ['FAILED', 'failing'],
  'merge-stopped': ['STOPPED', 'failing'], batch: ['BATCH', 'asking'], 'agent-cache': ['CACHE', 'asking'],
};

export type Starts = { start: Launch; hosts: SessionHost[] };
export type Fix = (action: ConflictAction, number: number) => void;
type SessionItem = Extract<InboxItem['action'], { type: 'session' }>;
export type OnSession = (item: InboxItem, action: SessionItem['actions'][number]) => void;

export function SessionButtons({ item, onSession, busy, primary }: {
  item: InboxItem; onSession: OnSession; busy: boolean; primary?: boolean;
}) {
  return item.action.type === 'session' && item.action.actions.map((action, index) => <button type="button" key={action}
    disabled={busy} className={primary && !index ? 'primary' : undefined} onClick={() => onSession(item, action)}>
    {actionLabels[action]}</button>);
}

export function FixButtons({ action, fix, busy, primary }: {
  action: ConflictAction; fix: Fix; busy: boolean; primary?: boolean;
}) {
  return action.issues.map(number => <button type="button" key={number} disabled={busy}
    className={primary ? 'primary' : undefined} onClick={() => fix(action, number)}
    title={`Resume #${number} to fix this conflict. This uses tokens.`}>
    Fix conflict{action.issues.length > 1 && ` #${number}`}</button>);
}

/** Confirm writes and report the result in the current screen's header. */
export function useInboxMerge(repos: Repo[], merge: Merge, starts: Starts, act: Act) {
  const [note, setNote] = useState('');
  const [failure, setFailure] = useState('');

  const launch = useStart(starts.start, setNote, setFailure);
  function fix(action: ConflictAction, number: number) {
    const preferred = savedHost();
    const host = starts.hosts.includes(preferred) ? preferred : starts.hosts[0];
    if (!host) { setFailure('Enable Claude or Codex in Tools first.'); return; }
    const context = conflictContext(action);
    launch.start({ action: 'resume', folder: action.folder, host, number, context },
      `Resume #${number} in ${action.folder} with ${hostNames[host]}? This uses tokens. ${context}`, 'Fix conflict');
  }

  const [acting, setActing] = useState(false);
  const [stopping, setStopping] = useState<InboxItem>();
  async function run(item: InboxItem, action: SessionItem['actions'][number]) {
    if (item.action.type !== 'session') return;
    setActing(true);
    setNote('');
    setFailure('');
    try { setNote(await act(item.action, action)); }
    catch (problem) { setFailure((problem as Error).message); }
    finally { setActing(false); }
  }
  const onSession: OnSession = (item, action) => action === 'stop' ? setStopping(item) : void run(item, action);
  const stop = stopping?.action.type === 'session' && <Confirm answer="Stop"
    question={`Stop ${hostNames[stopping.action.host]} on ${[stopping.repo ?? stopping.place, stopping.number && `#${stopping.number}`].filter(Boolean).join(' ')}? This interrupts its work.`}
    onAnswer={confirmed => { setStopping(undefined); if (confirmed) void run(stopping, 'stop'); }} />;

  const merger = useMerge(repos, merge, setNote, setFailure);
  const dialog = launch.dialog ?? merger.dialog ?? (stop || undefined);
  return {
    ask: (action: MergeAction) => merger.ask(action), fix, onSession, merging: merger.merging || launch.busy || acting,
    note, failure, dialog,
  };
}

type Rows = { items: InboxItem[]; now: number; hash: string; onGo: (path: string) => void };

export function InboxList({ items, now, hash, onGo, merging, onMerge, fix, onSession }: Rows & {
  fix: Fix; onSession: OnSession;
  merging: boolean; onMerge: (action: MergeAction) => void;
}) {
  const link = (address: string, text: string, className?: string) =>
    <a className={className} href={address + hash} onClick={event => follow(event, address + hash, onGo)}>{text}</a>;
  function action(item: InboxItem) {
    const { action, kind } = item;
    if (action.type === 'session') {
      // A session that offers neither, such as one in a terminal of its own, is found on the Agents screen.
      // Kept together, so a narrow row never wraps between the two.
      return action.actions.length
        ? <span className="session-actions"><SessionButtons item={item} onSession={onSession} busy={merging} /></span>
        : link('/agents', 'Open agent', 'button');
    }
    if (action.type === 'conflict') return <FixButtons action={action} fix={fix} busy={merging} />;
    if (action.type === 'agents') return link('/agents', kind === 'agent-resume' ? 'Resume agent' : 'Open agent', 'button');
    if (action.type === 'repo') return link(repoPath(action.folder), 'Open repo', 'button');
    if (action.type === 'tools') return link('/tools', 'Open Tools', 'button');
    if (action.type === 'link') return <a className="button" href={action.url} target="_blank" rel="noreferrer">{kind === 'mockups' ? 'Open mockups' : action.url.includes('/pull/') ? 'Open PR' : 'Open run'}</a>;
    if (action.type === 'merge') return <button type="button" disabled={merging} onClick={() => onMerge(action)}>Merge</button>;
    return null;
  }
  return <ul className="rows inbox">{items.map(item => {
    const [label, color] = labels[item.kind] ?? [item.kind.toUpperCase(), 'muted'];
    const where = [item.repo ?? item.place, item.number && `#${item.number}`].filter(Boolean).join(' ');
    return <li key={item.id}>
      <span className={`chip ${color}`}>{label}</span>
      <span className="what">{item.repo ? link(repoPath(item.repo), where) : <span className="secondary">{where}</span>}{' '}
        <span>{item.title}</span></span>
      {item.since > 0 && <span className="muted">{ago(new Date(item.since).toISOString(), now)} ago</span>}
      {action(item)}
    </li>;
  })}</ul>;
}

export type Notifications = { on: boolean; problem: string; onToggle: () => void };

export function Inbox({ items, repos, status, hash, onGo, merge, starts, act, notifications }: {
  starts: Starts; act: Act;
  items?: InboxItem[]; repos: Repo[]; status: Status; hash: string; onGo: (path: string) => void;
  merge: Merge; notifications: Notifications;
}) {
  const merger = useInboxMerge(repos, merge, starts, act);
  const totals = items?.length ? `${items.length} ${items.length === 1 ? 'item' : 'items'}, newest first` : undefined;
  const error = [status.error, merger.failure, notifications.problem].filter(Boolean).join(' · ');
  return <>
    <Header title="Inbox" totals={totals} note={merger.note} status={{ ...status, error }}>
      <button type="button" aria-pressed={notifications.on} onClick={notifications.onToggle}>
        Notifications: {notifications.on ? 'on' : 'off'}</button>
    </Header>
    {items && (items.length
      ? <InboxList items={items} now={status.now} hash={hash} onGo={onGo} merging={merger.merging} onMerge={merger.ask} fix={merger.fix} onSession={merger.onSession} />
      : <p className="empty">Nothing needs you right now.</p>)}
    {merger.dialog}
  </>;
}
