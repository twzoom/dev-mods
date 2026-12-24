// Stands in for the Tailscale CLI. The shapes and texts follow the source of Tailscale 1.106.7; state.json in its folder says how it acts.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [folder, ...args] = process.argv.slice(2);
const read = (name, or) => existsSync(join(folder, name)) ? JSON.parse(readFileSync(join(folder, name), 'utf8')) : or;
const state = read('state.json', {});
appendFileSync(join(folder, 'calls.txt'), `${args.join(' ')}\n`);
const fail = text => { console.error(text); process.exit(1); };

if (args[0] === 'status') {
  if (state.down) fail('failed to connect to local tailscaled; it doesn\'t appear to be running');
  console.log(JSON.stringify({ Version: '1.106.7', TUN: true, BackendState: state.backend ?? 'Running', AuthURL: '',
    Self: { ID: 'n1', HostName: 'desk', DNSName: state.dns ?? 'desk.tail1234.ts.net.', Online: true },
    Health: [], MagicDNSSuffix: 'tail1234.ts.net', CurrentTailnet: { Name: 'owner@example.org', MagicDNSSuffix: 'tail1234.ts.net', MagicDNSEnabled: state.magic ?? true },
    Peer: null, User: null }, null, 2));
} else if (args[0] === 'serve' && args[1] === 'status') {
  // The real one drops a foreground route with its process.
  const route = read('route.json');
  let live = false;
  try { live = Boolean(route) && process.kill(route.pid, 0); } catch { /* It ended. */ }
  const own = live ? { Foreground: { '1a2b3c': { TCP: { 443: { HTTPS: true } }, Web: { 'desk.tail1234.ts.net:443': { Handlers: { '/': { Proxy: route.target } } } },
    ...state.funnel && { AllowFunnel: { 'desk.tail1234.ts.net:443': true } } } } } : undefined;
  console.log(JSON.stringify(own || state.config ? { ...state.config, ...own } : null, null, 2));
} else if (args[0] === 'serve' && args[1] === '--https=443' && args.length === 3) {
  if (state.config?.TCP?.[443]) fail('listener already exists for port 443');
  if (state.denied) fail('Access denied: serve config denied\n\nUse \'sudo tailscale serve\'');
  const up = () => writeFileSync(join(folder, 'route.json'), JSON.stringify({ pid: process.pid, target: args[2] }));
  if (state.consent) {
    console.log('\nServe is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=n1\n');
    if (state.consent === 'exits') process.exit(0);
    const look = setInterval(() => { if (existsSync(join(folder, 'allowed'))) { clearInterval(look); up(); } }, 20);
  } else if (!state.silent) up();
  // The test says when it ends, as a busy machine can take seconds to notice that it is up.
  setInterval(() => { if (existsSync(join(folder, 'end'))) { rmSync(join(folder, 'route.json'), { force: true }); process.exit(0); } }, 20);
} else fail(`unexpected: ${args.join(' ')}`);
