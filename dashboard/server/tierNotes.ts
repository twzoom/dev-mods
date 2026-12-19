import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Issue } from '../../plugins/gh-status/types/index.d.ts';
import type { GitHub } from './github.ts';

export type ModelComments = Awaited<ReturnType<GitHub['modelComments']>>;

/** Plan and configuration are local and can change independently of GitHub timestamps. */
export async function populateTiers(folder: string, issues: Issue[], comments: Record<number, ModelComments>) {
  const script = fileURLToPath(new URL('tier_notes.py', import.meta.url));
  const rows = await new Promise<Record<string, Issue['coding']>>((resolve, reject) => {
    const child = spawn('uv', ['run', '--no-project', '--python', '>=3.14', 'python', script],
      { cwd: folder, windowsHide: true, timeout: 30000, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => {
      if (code !== 0) { reject(Error('Local tier notes unavailable')); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(comments));
  });
  for (const issue of issues) if (rows[issue.number]) issue.coding = rows[issue.number];
}
