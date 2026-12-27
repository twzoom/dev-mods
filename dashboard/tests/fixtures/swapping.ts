// Stands in for the dashboard: hands over once, then ends with the exit code it was given.
import { appendFileSync } from 'node:fs';
import { handOver, supervise, taken } from '../../server/supervisor.ts';

const [log, code] = process.argv.slice(2);
if (process.send) {
  const handoff = await taken();
  appendFileSync(log, `${JSON.stringify({ pid: process.pid, handoff })}\n`);
  if (!handoff) await handOver({ port: 4180, token: 'secret', remote: true });
  if (code === 'wait') { process.on('disconnect', () => process.exit(7)); process.stdout.write('waiting'); }
  else { process.channel?.unref(); process.exitCode = Number(code); }
} else process.exitCode = await supervise(process.argv[1], [log, code]);
