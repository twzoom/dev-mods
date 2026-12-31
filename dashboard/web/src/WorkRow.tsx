import { Fragment, useContext, type ReactNode } from 'react';
import { conflictFixOf, isResolving } from '../../conflict';
import { nextFor, type Next } from '../../review';
import { ago, mergeFirst, tierText } from '../../../plugins/gh-status/hooks/gh';
import { AgentWork } from './AgentWork';
import { Answer } from './Answer';
import { DropBox, dropsInto } from './DropBox';
import { useFiles, useRowBox } from './files';
import { follow } from './follow';
import { hostNames } from './host';
import { autoLabel, autoTitle, StartUsage } from './Limits';
import { Menu } from './Menu';
import { MergeButton } from './Merge';
import { ViewContext } from './phone';
import { repoPath, reviewPath, transcriptPath } from './routes';
import { sessionColor, stateName, waitText } from './sessions';
import { FixButtons, InspectConflict } from './Start';
import type { InboxItem, InboxKind, Pr, Repo, ReviewMark, Session, SessionAction, WorkIssue } from './state';
import type { Work } from './useWork';
import { answerable, endedSessions, hasAgent, holdsForAgent, shownSessions, type WorkItem } from './work';

const askStatus: Record<string, [string, string]> = {
  'batch-limit': ['Batch waiting', 'muted'],
  'agent-blocked': ['Waiting for you', 'asking'], 'agent-resume': ['Waiting to resume', 'asking'], 'agent-stalled': ['Stalled', 'asking'], mockups: ['Mockups to review', 'asking'], 'review-sent': ['Review sent', 'asking'], 'pr-ready': ['Ready to merge', 'passing'],
  'ci-failing': ['CI failing', 'failing'], conflict: ['Conflict', 'failing'], 'update-failed': ['Update failed', 'failing'],
  'merge-stopped': ['Merge stopped', 'failing'], batch: ['Batch needs you', 'asking'], 'agent-cache': ['Cache running out', 'asking'],
};
/** What a message to the agent settles. */
const waits: InboxKind[] = ['agent-waiting', 'agent-blocked', 'agent-resume', 'agent-stalled', 'agent-cache'];
/** Items whose status already says all that their title does. */
const plain: InboxKind[] = ['agent-waiting', 'agent-blocked', 'agent-resume', 'agent-stalled', 'mockups', 'review-sent', 'pr-ready'];
const prStatus = { ready: ['Ready to merge', 'passing'], waiting: ['Not ready yet', 'running'], blocked: ['Blocked', 'failing'] } as const;
const mergeText = { ready: ['passing', '✓ ready to merge'], waiting: ['running', '● waiting'], blocked: ['failing', '✗ blocked'] } as const;

/** The row's one status, in words and its color. */
export function statusOf(item: WorkItem): [string, string] {
  const [ask] = item.asks, [session] = item.sessions;
  if (item.stage === 'needs') {
    if (ask && !ask.fixing && ask.kind !== 'agent-waiting') return askStatus[ask.kind] ?? [ask.kind, 'muted'];
    return session ? [stateName(session), 'asking'] : ['Needs you', 'asking'];
  }
  if (item.stage === 'working') return [session?.group === 'working' ? stateName(session) : ask?.kind === 'conflict' ? 'Conflict waiting' : 'CI failing', 'running'];
  if (item.stage === 'pr') {
    const [text, color] = prStatus[(item.prs.find(pr => pr.merge.state === 'ready') ?? item.prs[0]).merge.state];
    return [text, color];
  }
  if (item.stage === 'todo') return ['Not started', 'muted'];
  return [shownSessions(item)[0] ? stateName(shownSessions(item)[0]) : 'No agent', 'muted'];
}

const labels: Record<SessionAction, string> = { terminal: 'Open terminal', stop: 'Stop…', transcript: 'Open transcript folder', dismiss: 'Dismiss', hide: 'Dismiss' };
const hints = (session: Session, action: SessionAction) =>
  action === 'terminal' && session.host === 'codex' && session.actions?.includes('stop') ? 'Joins the same Codex session without interrupting its work'
    : action === 'hide' ? 'Takes it off the page until something happens in it. Nothing is sent to the agent or deleted'
    : action !== 'dismiss' ? undefined : session.host === 'claude' ? 'Marks its request as dealt with. Nothing is sent to the agent, and a new request shows again'
    : 'Moves it to Finished. This does not stop Codex, and new activity brings it back';
/** Where an agent needs the owner, its Dismiss is a button on the row, not an entry of its ⋯ menu. */
const onRow = (session: Session): SessionAction | undefined =>
  session.phase === 'blocked' && session.actions?.includes('dismiss') ? 'dismiss'
    : session.group === 'needs-input' && session.actions?.includes('hide') && !session.actions.includes('stop') ? 'hide' : undefined;

function PrLine({ pr, resolving }: { pr: Pr; resolving: boolean }) {
  // What its agent takes care of is not a failure.
  const [color, text] = mergeText[resolving && pr.merge.reasons.every(reason => ['conflicts', 'behind base branch'].includes(reason)) ? 'waiting' : pr.merge.state];
  return <span><a href={pr.url} target="_blank" rel="noreferrer">PR #{pr.number}</a>{' '}
    <span className={color}>{text}{pr.merge.reasons.length > 0 && `: ${pr.merge.reasons.join(', ')}`}</span>
    {!!pr.failures?.length && <span className="failing"> · failing: {pr.failures.join(', ')}</span>}</span>;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What a row says of a draft. Nothing for a pull request that has none. */
export function markText({ comments, locked, problem }: ReviewMark): string | undefined {
  return problem ?? (locked ? 'Review sent; GitHub has not confirmed it yet' : comments ? `Review draft with ${plural(comments, 'comment')}` : undefined);
}

/** Opens the diff of a pull request. `several` names it, for a row with more than one. */
export function reviewLink(folder: string, pr: number, mark: ReviewMark | undefined, hash: string, onGo: (path: string) => void, several = false) {
  const address = reviewPath(folder, pr) + hash;
  return <a key={`review-${pr}`} className="button small" href={address} onClick={event => follow(event, address, onGo)}>
    {mark?.comments ? `Continue review${several ? ` of #${pr}` : ''} · ${mark.comments}` : `Review${several ? ` #${pr}` : ''}`}</a>;
}

/** A review that its agent was not told of yet, and what has to happen first. */
function WaitingReview({ waiting, next }: { waiting: NonNullable<ReviewMark['waiting']>; next: Next }) {
  const [one, many] = [waiting.reviews.length === 1, waiting.reviews.length];
  return <span className="secondary">Your {!one && `${many} `}<a href={waiting.url} target="_blank" rel="noreferrer">{one ? 'review' : 'reviews'}</a> with {plural(waiting.comments, 'comment')} {one ? 'waits' : 'wait'}
    {next.kind === 'wait' ? ` until ${hostNames[next.session.host]}'s turn ends`
      : next.kind === 'away' ? `. Tell ${hostNames[next.session.host]} in its terminal` : ' for the agent'}</span>;
}

/** The checkbox of a row while issues are picked for a batch. */
export type Pick = { checked: boolean; onToggle: () => void };

/** Starts an agent on an issue, or resumes it. `box` holds the files that go along. */
export function StartButton({ repo, issue, work, now, box, resume = false, primary = false }: {
  repo: Repo; issue: WorkIssue; work: Work; now: number; box: string; resume?: boolean; primary?: boolean;
}) {
  const files = useFiles(box);
  return <button type="button" className={primary ? 'primary small' : 'small'} disabled={work.busy || files.copying}
    onClick={() => work.start(repo, issue, resume ? 'resume' : 'work')}
    title={files.copying ? 'Your files are still being copied' : `${resume ? 'Resume' : 'Start work on'} #${issue.number} with a background ${hostNames[work.host]} agent. This uses tokens.${files.items.length ? ' Your files go along.' : ''}${autoTitle(work.pick, now)}`}>{resume ? 'Resume' : 'Start'}{autoLabel(work.pick)}</button>;
}

/** Hides the ended sessions of a list of finished rows at once. Nothing when there are none. */
export function ClearEnded({ items, work }: { items: WorkItem[]; work: Work }) {
  const ended = endedSessions(items);
  if (!ended.length) return null;
  return <button type="button" className="small" disabled={work.busy} title="Deletes nothing. New activity brings a session back"
    onClick={() => work.clear(ended)}>Clear {plural(ended.length, 'ended session')}</button>;
}

/** One piece of work: where it stands, what it is, and what can be done with it next. */
export function WorkRow({ item, now, work, pick, onHome = false, suggested = false, hint, named = false, hash, onGo }: {
  item: WorkItem; now: number; work: Work; pick?: Pick;
  /** The row is on Home, where a card names the repo. Without one the row says where it belongs. */
  onHome?: boolean;
  /** The issue to do next, and why it or another one can start or not. */
  suggested?: boolean; hint?: string;
  /** The address leads to this row. */
  named?: boolean; hash: string; onGo: (path: string) => void;
}) {
  const { repo, issue, prs, asks, number } = item;
  const { away } = useContext(ViewContext);
  const [status, color] = suggested ? ['Next up', 'passing'] : statusOf(item);
  const sessions = shownSessions(item);
  const row = useRowBox(item.key, item.sessions);
  const needs = item.stage === 'needs';
  // The status column already says where the first agent stands.
  const told = needs && asks[0] && ['agent-waiting', 'agent-blocked', 'agent-resume', 'agent-stalled', 'mockups'].includes(asks[0].kind);
  const link = (address: string, text: string, className?: string) =>
    <a className={className} href={address + hash} onClick={event => follow(event, address + hash, onGo)}>{text}</a>;

  const reasons = asks.filter(ask => !plain.includes(ask.kind) && ask.title !== item.title);
  const tags = [...new Set([...prs.flatMap(pr => pr.labels), ...issue?.labels ?? []])].filter(label => !label.toLowerCase().startsWith('model:'));

  // The next step comes first; the main one of a row that needs the owner is filled.
  const buttons: ReactNode[] = [];
  const main = () => needs && !buttons.length;
  const ask = asks.find(entry => !entry.fixing);
  const answers = pick ? [] : answerable(item);
  /** Its form is what the row waits for, so it is open and has the row's main button. */
  const opened = (session: Session) => Boolean(session.asks?.length) || session.blank === true
    || needs && session.phase !== 'mockups' && (ask ? waits.includes(ask.kind) : session.group === 'needs-input');
  // The decision goes on the issue even if no session can take a message.
  const mockups = item.sessions.find(session => session.phase === 'mockups');
  if (mockups && repo && number !== undefined) {
    buttons.push(<button key="mockups" type="button" className={main() ? 'primary small' : 'small'} disabled={work.busy}
      onClick={() => work.review(repo.folder, number, mockups)}>Review mockups</button>);
  }
  const act = (session: Session, action: SessionAction) => () => work.act(session, action);
  const marks = repo?.reviews?.filter(mark => prs.some(pr => pr.number === mark.pr)) ?? [];
  const waiting = pick || !issue ? [] : marks.flatMap(({ pr, waiting }) => waiting ? [{ pr, waiting }] : []);
  // The agent learns of the review instead of an ordinary Resume.
  const next = waiting.length && repo && issue ? nextFor(item.sessions, repo.folder, issue.number) : undefined;
  // An agent that worked on it before goes on, so Auto picks only without one.
  const own = !next ? undefined : 'session' in next ? next.session.host : next.kind === 'start' && next.host && work.hosts.includes(next.host) ? next.host : undefined;
  if (next?.kind === 'reply' || next?.kind === 'start') {
    const name = hostNames[own ?? work.host];
    const pick = own ? undefined : work.pick;
    for (const { pr } of waiting) buttons.push(<button key={`resume-${pr}`} type="button" className={main() ? 'primary small' : 'small'} disabled={work.busy}
      title={`${next.kind === 'reply' ? `Points ${name} at your review in the same session` : `Resumes #${issue!.number} with a background ${name} agent and points it at your review`}. This uses tokens.${autoTitle(pick, now)}`}
      onClick={() => work.resumeReview(repo!.folder, pr)}>{waiting.length > 1 ? `Resume for #${pr}` : 'Resume'}{autoLabel(pick)}</button>);
  }
  // Away from the computer the transcript stands where the terminal does.
  const reachable = sessions.find(session => session.actions?.includes(away ? 'transcript' : 'terminal'));
  // The terminal is the way to an agent that the row can't answer.
  const asking = reachable !== undefined && !answers.some(opened)
    && (reachable.group === 'needs-input' || asks[0]?.kind === 'agent-cache')
    // Something more pressing, such as a pull request that can merge, has the main button.
    && !(reachable.phase === 'blocked' && ask && !waits.includes(ask.kind));
  const terminal = reachable && (away ? <span key="transcript">{link(transcriptPath(reachable), 'Transcript', asking && main() ? 'button primary small' : 'button small')}</span> : <button key="terminal" type="button" className={asking && main() ? 'primary small' : 'small'} disabled={work.busy}
    title={hints(reachable, 'terminal')} onClick={act(reachable, 'terminal')}>{labels.terminal}</button>);
  if (asking) buttons.push(terminal);
  // Following the work is what is left to do while an agent is at it.
  const watched = !away && item.stage === 'working' ? sessions.find(session => session.group === 'working' && session.actions?.includes('transcript')) : undefined;
  if (watched) buttons.push(<span key="watch">{link(transcriptPath(watched), 'Transcript', 'button small')}</span>);
  for (const pr of prs) {
    buttons.push(<MergeButton key={`merge-${pr.number}`} pr={pr} busy={work.busy} primary={pr.merge.state === 'ready' && main()}
      text={prs.length > 1 ? `Merge #${pr.number}` : 'Merge'} onMerge={() => work.ask({ folder: item.place, number: pr.number })} />);
    if (repo) buttons.push(reviewLink(repo.folder, pr.number, marks.find(mark => mark.pr === pr.number), hash, onGo, prs.length > 1));
  }
  if (ask) buttons.push(...askButtons(ask));
  if (terminal && !asking) buttons.push(terminal);
  for (const session of item.sessions) {
    const action = onRow(session);
    if (action) buttons.push(<button key={`${action}-${session.id}`} type="button" className="small" disabled={work.busy}
      title={hints(session, action)} onClick={act(session, action)}>{labels[action]}</button>);
  }
  // Not every agent can be reached from here, and its owner may be done with it.
  const warnings = asks.filter(entry => entry.kind === 'agent-cache').map(entry => entry.id);
  if (warnings.length) buttons.push(<button key="dismiss-cache" type="button" className="small" disabled={work.busy}
    title="Changes nothing about the agent. It warns again after another turn" onClick={() => work.dismissWarnings(warnings)}>Dismiss warning</button>);
  const startable = issue && repo && !pick && !hasAgent(item) && !next;
  if (startable) {
    buttons.push(<StartButton key="start" repo={repo} issue={issue} work={work} now={now} box={row} resume={issue.inWork || prs.length > 0} primary={main()} />);
  }
  // An open form brings a box of its own, and a question that takes only its options has none.
  const formed = answers.some(session => opened(session) && (session.asks?.length ? session.asks[0].kind === 'question' : session.replies));
  const box = formed || pick ? undefined : startable ? `For the agent on #${issue.number}`
    : holdsForAgent(item) ? `For the agent${number === undefined ? '' : ` on #${number}`}` : undefined;

  // An agent that waits for its own work takes a reply already.
  const held = answers.some(session => session.replies) ? 'Goes along with your next reply.' : 'Held until the agent asks something or ends its turn.';

  const job = repo?.batch?.issues.find(entry => entry.number === number);
  if (repo && job?.ask && !pick && (issue || asks.some(entry => entry.kind === 'batch'))) {
    const stopped = job.ask.kind === 'stopped' || job.ask.kind === 'failed';
    if (stopped) buttons.push(<button key="defer" type="button" className="small" disabled={work.busy}
      title="Set this job and its waiting dependents aside for this batch" onClick={() => work.resolveBatch(repo, job.number)}>Defer…</button>);
    if (stopped || asks.some(entry => entry.kind === 'batch')) buttons.push(<button key="stop-batch" type="button" className="small"
      disabled={work.busy} onClick={() => work.resolveBatch(repo)}>Stop batch…</button>);
  }

  // Nothing else to do here, so the repo's screen is the next step.
  if (needs && repo && onHome && !buttons.length && !answers.some(opened)) buttons.push(<span key="repo">{link(repoPath(repo.folder), 'Open repo', 'button primary small')}</span>);

  function askButtons({ kind, action }: InboxItem): ReactNode[] {
    if (action.type === 'conflict' && action.issues.length) return [<FixButtons key="fix" small primary={main()} action={action} fix={work.fix} busy={work.busy} />];
    if (action.type === 'conflict' && repo) return [<InspectConflict key="inspect" repo={repo} conflict={action.conflict} />];
    if (action.type === 'tools') return [<span key="tools">{link('/tools', 'Open Update', main() ? 'button primary small' : 'button small')}</span>];
    if (action.type === 'link' && kind !== 'mockups') {
      return [<a key="link" className={main() ? 'button primary small' : 'button small'} href={action.url} target="_blank" rel="noreferrer">{action.url.includes('/pull/') ? 'Open PR' : 'Open run'}</a>];
    }
    return [];
  }

  const extra = item.sessions.flatMap(session => (session.actions ?? []).filter(action => away ? action !== 'terminal' && !(action === 'transcript' && session === reachable)
    : !(action === 'terminal' && session === reachable))
    .filter(action => action !== onRow(session)).map(action => ({ session, action })));
  const several = new Set(extra.map(({ session }) => session)).size > 1;
  const whose = (session: Session) => several && <span className="muted"> {hostNames[session.host]} · {stateName(session)}</span>;
  const place = onHome && !repo && item.place;

  return <li className={['work', needs && 'needs', named && 'named'].filter(Boolean).join(' ')} data-row={item.key} {...box && dropsInto(row)}>
    <span className={`status ${color}`}>{status}</span>
    <div className="what">
      <div className="title">{pick && issue && <label className="tap"><input type="checkbox" checked={pick.checked} onChange={pick.onToggle} aria-label={`Pick #${issue.number}`} /></label>}
        {(place || number !== undefined) && <span className="where">{place}
          {number !== undefined && <span className="muted">{place && ' '}#{number}</span>}</span>}
        {item.url ? <a className="name" href={item.url} target="_blank" rel="noreferrer">{item.title}</a> : <span className="name">{item.title}</span>}</div>
      <div className="details">
        {hint && <span className="secondary">{hint}</span>}
        {sessions.map((session, index) => <span key={`${session.host}:${session.id}`} title={session.worktree && `worktree ${session.worktree}`}>
          <span className={`tool ${session.host}`}>{hostNames[session.host]}</span>
          {(index > 0 || !told && stateName(session) !== status) && <>{' '}<span className={sessionColor(session)}>{stateName(session)}</span></>}
          {waitText(session, now) && <span className="secondary"> · {waitText(session, now)}</span>}
          {session.limited && <span className="muted" title="Codex reports only start and stop, so it never shows as waiting"> · start and stop only</span>}</span>)}
        {prs.map(pr => <PrLine key={pr.number} pr={pr} resolving={repo !== undefined && isResolving(conflictFixOf(repo, pr))} />)}
        {next && waiting.map(({ pr, waiting }) => <WaitingReview key={pr} waiting={waiting} next={next} />)}
        {marks.map(mark => markText(mark) && <span key={mark.pr} className={mark.problem ? 'failing' : 'secondary'}>{markText(mark)}</span>)}
        {reasons.map(entry => <span key={entry.id} className="secondary">{entry.title}</span>)}
        {ask?.action.type === 'conflict' && !ask.action.issues.length &&
          <span className="secondary">Git found a conflict in a trial merge. No open issue is linked to these branches.</span>}
        {issue && <span className="tag" title="Model tier">{tierText(issue)}</span>}
        {(startable || next?.kind === 'start') && <StartUsage usage={work.usage} host={own ?? work.host} now={now} />}
        {mergeFirst(tags).map(tag => <span key={tag} className="tag">{tag}</span>)}
        {prs.some(pr => pr.branch === repo?.branch) && <span className="tag">checked out</span>}
        {issue?.milestone && <span className="muted">⚑ {issue.milestone}</span>}
        {issue?.notes.filter(text => !prs.some(pr => text === `PR #${pr.number}`)).map(text => <span key={text} className="muted">{text}</span>)}
      </div>
      {sessions.map(session => <AgentWork key={`${session.host}:${session.id}`} session={session} now={now}
        label={`Launched by ${hostNames[session.host]}`} />)}
    </div>
    <span className="age muted">{item.at > 0 && `${ago(new Date(item.at).toISOString(), now)} ago`}</span>
    <div className="row-actions">{buttons}
      {(extra.length > 0 || waiting.length > 0) && <Menu label={`More actions for ${[item.place, number && `#${number}`].filter(Boolean).join(' ')}`}
        title={[[item.place, number && `#${number}`].filter(Boolean).join(' '), sessions[0] && hostNames[sessions[0].host]].filter(Boolean).join(' · ')}>
        {waiting.map(({ pr, waiting }) => <button key={`dismiss-${pr}`} type="button" disabled={work.busy} title="The agent is not told of it. The review stays on GitHub"
          onClick={() => work.dismissReview(repo!.folder, pr, waiting.reviews)}>Dismiss review{waiting.reviews.length > 1 && 's'}{prs.length > 1 && ` of #${pr}`}</button>)}
        {extra.map(({ session, action }) => <Fragment key={`${session.host}:${session.id}:${action}`}>
          {action === 'transcript' && session !== watched && <a href={transcriptPath(session) + hash} onClick={event => follow(event, transcriptPath(session) + hash, onGo)}>Transcript{whose(session)}</a>}
          {!(away && action === 'transcript') && <button type="button" disabled={work.busy} className={action === 'stop' ? 'stop' : undefined}
            title={hints(session, action)} onClick={act(session, action)}>{labels[action]}{whose(session)}</button>}
        </Fragment>)}
      </Menu>}
    </div>
    {box && <div className="answer"><DropBox id={row} label={box} note={startable ? undefined : held} /></div>}
    {answers.map(session => <Answer key={`${session.host}:${session.id}`} session={session} open={opened(session)} several={sessions.length > 1} row={row} work={work} />)}
  </li>;
}
