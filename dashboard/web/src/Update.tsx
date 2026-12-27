import { useContext, type ReactNode } from 'react';
import { ago } from '../../../plugins/gh-status/hooks/gh';
import { VoiceReady } from './Dictate';
import { Header, type Status } from './Header';
import { PhoneAccess, type PhoneActions } from './PhoneAccess';
import type { RemoteState, ToolRow, ToolsState, UpdateRecord, VoiceState } from './state';

type Phones = { remote?: RemoteState; phone: boolean; phones: PhoneActions };
type Props = Phones & { tools: ToolsState; voice?: VoiceState; now: number; onUpdate: (tool?: string) => void };
/** A screen is a list of sections, so a later feature adds one here. */
const sections: { id: string; title: string; render: (props: Props) => ReactNode }[] = [
  { id: 'dashboard', title: 'Dashboard', render: props => <Own {...props} /> },
  { id: 'clis', title: 'Agent CLIs', render: props => <Clis {...props} /> },
  { id: 'voice', title: 'Dictation', render: ({ voice }) => voice && <Dictation voice={voice} /> },
  { id: 'phones', title: 'Phone access', render: ({ remote, now, phone, phones }) => remote && <PhoneAccess remote={remote} now={now} phone={phone} actions={phones} /> },
];

const installs: Record<string, string> = {
  native: 'native', npm: 'npm', homebrew: 'Homebrew', winget: 'WinGet',
  standalone: 'standalone installer', unknown: 'unknown install',
};

const since = (at: number, now: number) => `${ago(new Date(at).toISOString(), now)} ago`;

function outcome(run: UpdateRecord | undefined, now: number): [string, string] {
  if (!run) return ['Not updated yet', 'details muted'];
  const { before, after, at } = run;
  if (!run.ok) return [`✗ Failed ${since(at, now)}: ${run.error}`, 'failing'];
  return [before === after ? `✓ Up to date, checked ${since(at, now)}` : `✓ Updated ${before} → ${after}, ${since(at, now)}`, 'passing'];
}

function result(row: ToolRow, { tools, now }: Props): [string, string][] {
  if (row.state === 'missing') return [['Not installed', 'details muted']];
  if (row.state === 'off') return [['Turned off in settings', 'details muted']];
  if (tools.running?.current === row.id) return [['Updating…', 'running']];
  if (tools.running?.pending.includes(row.id)) return [['Waiting', 'details muted']];
  const lines: [string, string][] = [];
  if (row.last?.skipped) {
    const retry = row.retryAt ? ` Retries in ${Math.max(1, Math.ceil((row.retryAt - now) / 60_000))} min.` : '';
    lines.push([`Skipped: ${row.last.skipped}.${retry}`, 'details muted']);
  }
  if (row.failure) lines.push(outcome(row.failure, now));
  else if (!row.last || row.last.ok) lines.push(outcome(row.last, now));
  const { state, detail } = row.plugins;
  lines.push(state === 'match' ? ['✓ Plugins match main', 'passing']
    : state === 'differs' ? [`✗ Plugins differ: ${detail}`, 'failing'] : ['Plugins: unknown', 'details muted']);
  return lines;
}

/** What the update does now, apart from the CLI it names. */
function progress({ rows, running, restart }: ToolsState): string | undefined {
  if (restart) return restart.waits ? `The dashboard restarts after ${restart.waits}` : 'Restarting the dashboard…';
  if (running?.current) return `Updating ${rows.find(row => row.id === running.current)?.name}…`;
  return running?.step && { pull: 'Pulling dev-mods…', plugins: 'Updating the plugins…', build: 'Building the dashboard…' }[running.step];
}

/** The checkout that the dashboard runs from. */
function Own({ tools, now }: Props) {
  const { own, running, restart } = tools;
  const [text, className] = restart || running?.step === 'pull' || running?.step === 'build' ? [progress(tools), 'running'] : outcome(own?.last, now);
  return <>
    <ul className="rows tools"><li>
      <span className="name">dev-mods</span>
      <span className="version">{own?.last?.after}</span>
      <span className="result"><span className={className}>{text}</span></span>
    </li></ul>
    <p className="hint">Update all pulls dev-mods, updates the CLIs and their plugins, then restarts the dashboard. Agents keep working meanwhile.</p>
  </>;
}

function Clis(props: Props) {
  const { tools, onUpdate } = props;
  return <ul className="rows tools">{tools.rows.map(row => <li key={row.id}>
    <span className={`name tool ${row.id}`}>{row.name}</span>
    <span className="version">{row.version ?? 'not found'}<br />
      <span className="details muted">{row.install && installs[row.install]}</span></span>
    <span className="result">{result(row, props).map(([text, className]) =>
      <span className={className} key={text}>{text}</span>)}</span>
    <button type="button" aria-label={`Update ${row.name}`} disabled={row.state !== 'on' || Boolean(tools.running || tools.restart)}
      onClick={() => onUpdate(row.id)}>Update</button>
  </li>)}</ul>;
}

const MODELS = 'https://huggingface.co/ggerganov/whisper.cpp/tree/main';
const outside = (url: string, text: string) => <a href={url} target="_blank" rel="noreferrer">{text}</a>;

/** How to get what is missing. The dashboard installs nothing itself. */
function Install({ voice: { platform, whisper, model } }: { voice: VoiceState }) {
  const windows = platform === 'win32';
  return <ol className="steps">
    {whisper === 'missing' && <li>Correct <code>voice.whisper</code>{windows ? '' : <>, or remove it to use the <code>whisper-cli</code> on PATH</>}.</li>}
    {whisper === 'unset' && (windows ? <li>Open the {outside('https://github.com/ggml-org/whisper.cpp/releases', 'whisper.cpp releases')} and
      download <code>whisper-bin-x64.zip</code> of the newest <code>b…</code> build, as the <code>v…</code> releases have no downloads. Unpack
      it to a folder that stays, and set <code>voice.whisper</code> to the <code>whisper-cli.exe</code> in it.</li>
      : platform === 'darwin' ? <li>Run <code>brew install whisper.cpp</code>. It puts <code>whisper-cli</code> on PATH.</li>
        : <li>Install {outside('https://github.com/ggml-org/whisper.cpp', 'whisper.cpp')} so that <code>whisper-cli</code> is on PATH.</li>)}
    {model !== 'found' && <li>Download a {outside(MODELS, 'model file')} and set <code>voice.model</code> to it. <code>ggml-base.en.bin</code> (142 MB,
      English) is a fast start.</li>}
    <li>The settings are in <code>~/.dev-mods/settings.json</code>, with full paths and forward slashes. They count without a restart:
      <pre>{windows ? `"voice": {
  "whisper": "C:/Tools/whisper/whisper-cli.exe",
  "model": "C:/Tools/whisper/ggml-base.en.bin"
}` : `"voice": {
  "model": "/Users/you/whisper/ggml-base.en.bin"
}`}</pre></li>
  </ol>;
}

function Dictation({ voice }: { voice: VoiceState }) {
  const { ready, whisper, model, name, error } = voice;
  const here = useContext(VoiceReady);
  const line = (state: VoiceState['model'], unset: string) => <span className={state === 'found' ? 'passing' : state === 'missing' ? 'failing' : 'details muted'}>
    {state === 'found' ? '✓ Found' : state === 'missing' ? '✗ The file in the settings is not there' : unset}</span>;
  return <>
    {error ? <p className="failing">{error}</p> : <ul className="rows tools">
      <li><span className="name">whisper-cli</span><span className="version" /><span className="result">{line(whisper, 'Not on PATH and not in the settings')}</span></li>
      <li><span className="name">Model</span><span className="version">{name}</span><span className="result">{line(model, 'Not set')}</span></li>
    </ul>}
    <p className="hint">{ready ? here ? 'Text boxes have a Dictate button. Speech is written down on the machine the dashboard runs on, and the recording is deleted right after.'
      : 'Set up, but this browser offers no microphone here. Browsers allow it on HTTPS and localhost only.'
      : 'Without these two, text boxes have no Dictate button.'}</p>
    {!ready && !error && <Install voice={voice} />}
  </>;
}

function totals({ rows, running, restart, nextRun }: ToolsState, now: number) {
  const on = rows.filter(row => row.state === 'on');
  const failed = on.filter(row => row.failure).length;
  const hours = nextRun && Math.max(0, Math.round((nextRun - now) / 3600_000));
  return [`${on.length} ${on.length === 1 ? 'CLI' : 'CLIs'}`, failed && `${failed} failed`,
    running || restart ? 'updating' : hours !== undefined && `next daily run in ${hours} h`].filter(Boolean).join(' · ');
}

export function Update({ tools, voice, remote, phone, phones, status, note, onUpdate }: Phones & {
  tools?: ToolsState; voice?: VoiceState; status: Status; note?: string; onUpdate: (tool?: string) => void;
}) {
  const error = [status.error, tools?.error].filter(Boolean).join(' · ');
  return <>
    <Header title="Update" totals={tools?.rows.length ? totals(tools, status.now) : undefined}
      note={(tools && progress(tools)) || note} status={{ ...status, error }}>
      <button type="button" className="primary" disabled={!tools?.rows.length || Boolean(tools.running || tools.restart)}
        onClick={() => onUpdate()}>Update all</button>
    </Header>
    {tools && (tools.rows.length
      ? sections.filter(section => (section.id !== 'dashboard' || tools.own) && (section.id !== 'voice' || voice) && (section.id !== 'phones' || remote)).map(section => <section className="section" key={section.id} aria-label={section.title}>
        <div className="section-head"><h2>{section.title}</h2></div>
        {section.render({ tools, voice, remote, phone, phones, now: status.now, onUpdate })}
      </section>)
      : <p className="empty">Reading the installed CLIs…</p>)}
  </>;
}
