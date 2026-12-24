import { useEffect, useState } from 'react';
import { encode } from 'uqr';
import { ago } from '../../../plugins/gh-status/hooks/gh';
import { Confirm } from './Confirm';
import type { Pairing, RemoteDevice, RemoteState } from './state';

export type PhoneActions = { pair: () => Promise<Pairing>; remove: (id: string) => Promise<unknown> };

const BORDER = 4;

/** The code as squares of one path, with the quiet zone that cameras need. */
export function qrPath(text: string) {
  const { data, size } = encode(text, { ecc: 'M', border: BORDER });
  const path = data.flatMap((row, y) => row.flatMap((dark, x) => dark ? [`M${x} ${y}h1v1h-1z`] : [])).join('');
  return { size, path };
}

function QrCode({ text }: { text: string }) {
  const { size, path } = qrPath(text);
  return <svg className="qr" viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label="QR code of the link">
    <path className="light" d={`M0 0h${size}v${size}h-${size}z`} /><path className="dark" d={path} />
  </svg>;
}

const clock = (left: number) => `${Math.floor(left / 60_000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}`;

/** What became of the code that this page asked for. `open` is false once the server says that it no longer counts. */
export function Code({ pairing, open, devices, now }: { pairing: Pairing; open: boolean; devices: RemoteDevice[]; now: number }) {
  const left = pairing.expires - now;
  if (!open) {
    const paired = devices.filter(device => device.added > pairing.expires - 10 * 60_000).sort((a, b) => b.added - a.added)[0];
    if (paired) return <p className="hint passing" role="status">✓ {paired.name} is paired</p>;
  }
  if (!open || left <= 0) return <p className="hint" role="status">{left <= 0 ? 'The code has expired.' : 'The code no longer counts.'} Make a new one.</p>;
  return <div className="pairing">
    <QrCode text={pairing.link} />
    <div>
      <p>Scan this with the phone's camera, with Tailscale on, and tap Pair this phone.</p>
      <p>Or open <a href={pairing.link} target="_blank" rel="noreferrer">{pairing.link.split('#')[0]}</a> there and type the code:</p>
      <p className="code">{pairing.code}</p>
      <p className="details muted">Works once, for {clock(left)} more minutes.</p>
    </div>
  </div>;
}

function Status({ remote: { mode, address, problem, consent } }: { remote: RemoteState }) {
  if (mode === 'on') return <span className="passing">✓ On at {address}</span>;
  if (mode === 'starting') return <span className="running">Starting…</span>;
  if (mode === 'problem') return <span className="failing">✗ {problem}{consent && <> <a href={consent} target="_blank" rel="noreferrer">Allow HTTPS</a></>}</span>;
  return <span className="details muted">Off</span>;
}

export function PhoneAccess({ remote, now, phone, actions }: { remote: RemoteState; now: number; phone: boolean; actions: PhoneActions }) {
  const [pairing, setPairing] = useState<Pairing>();
  /** The state named this code, so once it stops doing so the code is used up. */
  const [seen, setSeen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [removing, setRemoving] = useState<RemoteDevice>();
  const [error, setError] = useState('');
  const current = pairing !== undefined && remote.pairing?.expires === pairing.expires;
  useEffect(() => { if (current) setSeen(true); }, [current]);

  function pair() {
    setError('');
    setAsking(true);
    actions.pair().then(next => { setPairing(next); setSeen(false); }, (failure: Error) => setError(failure.message)).finally(() => setAsking(false));
  }
  function remove(device: RemoteDevice) {
    setError('');
    actions.remove(device.id).catch((failure: Error) => setError(failure.message));
  }

  return <>
    <ul className="rows tools phones">
      <li><span className="name">Tailscale</span><span className="result"><Status remote={remote} /></span>
        {!phone && remote.mode === 'on' && <button type="button" disabled={asking || Boolean(remote.devicesError)} onClick={pair}>Pair a phone</button>}</li>
      {remote.devices.map(device => <li key={device.id}><span className="name">{device.name}</span>
        <span className="result">{device.refused ? <span className="failing">Removed, but devices.json could not be written</span>
          : device.connected ? <span className="passing">Connected now</span>
            : <span className="details muted">Last used {ago(new Date(device.used).toISOString(), now)} ago</span>}</span>
        <button type="button" aria-label={`Remove ${device.name}`} onClick={() => setRemoving(device)}>Remove</button></li>)}
    </ul>
    {remote.devicesError && <p className="hint failing">{remote.devicesError}</p>}
    {error && <p className="hint failing" role="alert">{error}</p>}
    {pairing && remote.mode === 'on' && <Code pairing={pairing} open={current || !seen} devices={remote.devices} now={now} />}
    {remote.mode === 'on' && !remote.devices.length && <p className="hint">No phone is paired yet.</p>}
    {remote.mode === 'off' && <p className="hint">Opens the dashboard on your phone through Tailscale, on your own tailnet only. Start it with <code>just dash --tailscale</code>,
      also while the dashboard runs, or set <code>"remote": "tailscale"</code> in <code>~/.dev-mods/settings.json</code> for every start. Tailscale gets an HTTPS certificate for
      it, which puts the names of this machine and your tailnet in a public log for good.</p>}
    {removing && <Confirm question={`Remove ${removing.name}? It gets nothing from the dashboard until you pair it again.`} answer="Remove"
      onAnswer={confirmed => { setRemoving(undefined); if (confirmed) remove(removing); }} />}
  </>;
}
