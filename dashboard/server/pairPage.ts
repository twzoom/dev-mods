/** The only page a browser on the tailnet gets before it is paired. It loads nothing else, and never sends the code by itself. */
import { createHash } from 'node:crypto';
import { colors } from '../web/src/tokens.ts';

const style = `
:root { color-scheme: dark; }
body { margin: 0; background: ${colors.page}; color: ${colors.text}; font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 360px; margin: 0 auto; padding: 48px 20px; }
h1 { margin: 0 0 8px; font-size: 22px; }
p { margin: 0 0 20px; color: ${colors['text-secondary']}; }
label { display: block; margin: 0 0 16px; color: ${colors['text-secondary']}; font-size: 14px; }
input { box-sizing: border-box; width: 100%; height: 48px; margin-top: 4px; padding: 0 12px; font: inherit; font-size: 16px;
  color: ${colors.text}; background: ${colors.panel}; border: 1px solid ${colors['border-strong']}; border-radius: 6px; }
#code { font-family: ui-monospace, Consolas, monospace; letter-spacing: 2px; text-transform: uppercase; }
button { width: 100%; height: 48px; font: inherit; color: ${colors['on-accent']}; background: ${colors.accent}; border: 0; border-radius: 6px; }
button:disabled { opacity: .6; }
input:focus-visible, button:focus-visible { outline: 2px solid ${colors.accent}; outline-offset: 2px; }
#said { min-height: 24px; margin: 16px 0 0; color: ${colors['status-failing']}; }
`;

const script = `
const [form, code, name, button, said] = ['form', 'code', 'name', 'pair', 'said'].map(id => document.getElementById(id));
function fill() {
  if (location.hash.length > 1) code.value = location.hash.slice(1);
  history.replaceState(null, '', location.pathname + location.search);
}
fill();
addEventListener('hashchange', fill);
const agent = navigator.userAgent;
name.value = /iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) ? 'iPad' : /Android/.test(agent) ? 'Android phone' : 'Phone';
const open = () => location.replace(location.pathname === '/pair' ? '/' : location.pathname + location.search);
// A link from another app sends no cookie on its first request, so a paired phone can land here too.
fetch('/api/session').then(answer => {
  let last = 0;
  try { last = Number(sessionStorage.getItem('opened')); sessionStorage.setItem('opened', String(Date.now())); } catch {}
  if (answer.ok && Date.now() - last > 10000) open();
}, () => {});
form.addEventListener('submit', async event => {
  event.preventDefault();
  button.disabled = true;
  said.textContent = '';
  try {
    const answer = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code.value, name: name.value }) });
    if (answer.ok) { open(); return; }
    const data = await answer.json().catch(() => undefined);
    said.textContent = data && data.message || 'That did not work. Try again.';
  } catch { said.textContent = 'The dashboard could not be reached.'; }
  button.disabled = false;
});
`;

const hash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

export const pairPolicy = `default-src 'none'; script-src ${hash(script)}; style-src ${hash(style)}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

export const pairPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pair this phone</title>
<style>${style}</style>
</head>
<body>
<main>
<h1>Pair this phone</h1>
<p>On the computer, open Update in the dashboard and choose Pair a phone. The code works once, for 10 minutes.</p>
<form id="form">
<label>Code <input id="code" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20"></label>
<label>Name of this phone <input id="name" required maxlength="40" autocomplete="off"></label>
<button id="pair">Pair this phone</button>
</form>
<p id="said" role="alert"></p>
</main>
<script>${script}</script>
</body>
</html>
`;
