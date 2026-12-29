import { useRef, useState } from 'react';
import { fit, levels } from '../../choice';
import { over, WORDS } from '../../words';
import { useDraft } from './Answer';
import { TextBox } from './Dictate';
import { useDictating } from './dictation';
import { DropBox } from './DropBox';
import { boxes, useFiles } from './files';
import { chooseHost, hostNames, saveChoice, savedAuto, savedChoice, savedHost } from './host';
import { StartLimits } from './Limits';
import { Modal } from './Modal';
import type { HostModels, Models, Repo, SessionChoice, SessionHost, SessionStart, StartResult, UsageState } from './state';
import { Toast } from './Toast';

export type StartSession = (request: SessionStart) => Promise<StartResult>;
/** What was typed and dropped for a repo, which stays until a start worked. */
const keyOf = (folder: string) => `new-session:${folder}`;

/** Asks for the repo first unless the page is one's own, then for the prompt. */
export function NewSession({ repos, folder, hosts, usage, models, now = Date.now(), busy, failure, onPick, onStart, onClose }: {
  usage?: UsageState; models?: Models; now?: number;
  repos: Repo[]; folder?: string; hosts: SessionHost[]; busy: boolean; failure: string;
  onPick: (folder: string) => void; onStart: (request: SessionStart) => Promise<boolean>; onClose: () => void;
}) {
  if (folder !== undefined) return <Prompt key={folder} folder={folder} hosts={hosts} usage={usage} models={models} now={now} busy={busy} failure={failure} onStart={onStart} onClose={onClose} />;
  return <Modal narrow label="Start a session in which repo?" onCancel={onClose}>
    {repos.length ? <ul className="files">{repos.map(repo => <li key={repo.folder}><div className="line"><span className="path">{repo.folder}</span>
      <button type="button" className="small" aria-label={`Choose ${repo.folder}`} onClick={() => onPick(repo.folder)}>Choose</button></div></li>)}</ul>
      : <p className="note muted">No repositories found.</p>}
    <div className="actions end"><button type="button" autoFocus onClick={onClose}>Cancel</button></div>
  </Modal>;
}

const capital = (word: string) => word[0].toUpperCase() + word.slice(1);

/** What the session runs on. `choice` holds only what the CLI offers. */
function ModelChoice({ host, models, choice, onChoice }: { host: SessionHost; models?: HostModels; choice: SessionChoice; onChoice: (choice: SessionChoice) => void }) {
  const options = models?.options ?? [];
  const efforts = levels(options, choice.model);
  return <>
    <div className="choice">
      <label>Model<select value={choice.model ?? ''} disabled={!options.length}
        onChange={event => onChoice(fit(models, { ...choice, model: event.target.value || undefined }))}>
        <option value="">Default</option>{options.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></label>
      <label>Effort<select value={choice.effort ?? ''} disabled={!efforts.length}
        onChange={event => onChoice(fit(models, { ...choice, effort: event.target.value || undefined }))}>
        <option value="">Default</option>{efforts.map(effort => <option key={effort} value={effort}>{capital(effort)}</option>)}</select></label>
    </div>
    {!options.length && <p className="muted">{hostNames[host]}'s models {models?.problem ? `could not be read: ${models.problem}` : 'are still being read.'}</p>}
  </>;
}

function Prompt({ folder, hosts, usage, models, now, busy, failure, onStart, onClose }: {
  usage?: UsageState; models?: Models; now: number; folder: string; hosts: SessionHost[]; busy: boolean; failure: string; onStart: (request: SessionStart) => Promise<boolean>; onClose: () => void;
}) {
  const key = keyOf(folder);
  const [prompt, setPrompt, clear] = useDraft(key, '');
  // Auto's pick is where the choice starts, and it stays while the owner types.
  const [chosen, setChosen] = useState(() => chooseHost({ auto: savedAuto(), preferred: savedHost(), hosts, usage, now }).host);
  const [choices, setChoices] = useState(() => ({ claude: savedChoice('claude'), codex: savedChoice('codex') }));
  const files = useFiles(key);
  const latest = useRef(prompt);
  latest.current = prompt;
  const dictating = useDictating(key);
  const host = hosts.includes(chosen) ? chosen : hosts[0];
  const offered = host && models?.[host];
  const choice = host ? fit(offered, choices[host]) : {};
  const model = offered?.options.find(({ id }) => id === choice.model)?.name;
  return <Modal label={`New session in ${folder}`} className="session" onCancel={onClose}>
    {hosts.length > 1 && <fieldset className="switch" aria-label="Agent for this session">{hosts.map(id => <label key={id}>
      <input type="radio" name="session-agent" checked={host === id} onChange={() => setChosen(id)} />{hostNames[id]}</label>)}</fieldset>}
    {host && <ModelChoice host={host} models={offered} choice={choice} onChoice={next => setChoices(all => ({ ...all, [host]: next }))} />}
    <StartLimits usage={usage} hosts={hosts} now={now} />
    <TextBox id={key} rows={6} value={prompt} maxLength={WORDS} label="Prompt" onText={setPrompt}
      placeholder="Ask, hand over a chore, or describe feedback to turn into an issue (optional)" />
    <DropBox id={key} label="New session" />
    <p className="muted">{host ? `Runs in the background in the main checkout, with ${model ?? `${hostNames[host]}'s own default model`}${choice.effort ? ` at ${choice.effort} effort` : ''}. ${prompt.trim() || files.items.length ? 'This uses tokens.' : 'Without a prompt it waits for your first message.'}`
      : 'Enable Claude or Codex under Update first.'}</p>
    {failure && <p className="failing" role="alert">{failure}</p>}
    <div className="actions end"><button type="button" onClick={onClose}>Cancel</button>
      <button type="button" className="primary" disabled={!host || busy || files.copying || dictating || over(prompt) > 0}
        onClick={() => void onStart({ folder, host, prompt, ...choice }).then(started => { if (started && latest.current === prompt) clear(); })}>{busy ? 'Starting…' : 'Start'}</button></div>
  </Modal>;
}

/** The dialog and its start, which goes on when the dialog is closed. */
export function useNewSession(repos: Repo[], hosts: SessionHost[], start: StartSession, usage?: UsageState, now?: number, models?: Models) {
  const [open, setOpen] = useState<{ folder?: string }>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [failure, setFailure] = useState('');
  // A second click can come before the page shows that the first one counted.
  const running = useRef(false);

  async function run(request: SessionStart) {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setNote('');
    setFailure('');
    try {
      const { message } = await boxes.send([keyOf(request.folder)], ([share]) => start(share ? { ...request, share } : request));
      setNote(message);
      // Without a list only Default was offered, which is no choice of the owner's.
      if (models?.[request.host]?.options.length) saveChoice(request.host, request);
      // The owner may have opened the dialog for another repo meanwhile.
      setOpen(current => current?.folder === request.folder ? undefined : current);
      return true;
    } catch (problem) { setFailure((problem as Error).message); return false; }
    finally { running.current = false; setBusy(false); }
  }

  const view = <>
    {open && <NewSession repos={repos} folder={open.folder} hosts={hosts} usage={usage} models={models} now={now} busy={busy} failure={failure} onPick={folder => setOpen({ folder })}
      onStart={run} onClose={() => { setOpen(undefined); setFailure(''); }} />}
    {!open && <Toast note={note} failure={failure} />}
  </>;
  return { ask: (folder?: string) => { setFailure(''); setOpen({ folder }); }, run, view, busy, note, failure };
}
