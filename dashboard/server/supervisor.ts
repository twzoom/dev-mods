/** Keeps the terminal of `just dash` while the dashboard behind it is replaced by a newer one. */
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';

/** What the next dashboard takes over, so that open pages go on. It is passed over the pipe between the processes only: never in a
 * file, an argument or the environment, as it holds the token. */
export type Handoff = { port: number; token: string; /** Phone access was on. */ remote: boolean };

/**
 * Runs the dashboard as a child, and a new one from the files as they are then each time one hands over. Answers the exit code.
 * This side stays as old as the terminal, so the messages must stay the same: `{ handoff? }` down and `{ next: Handoff }` up.
 */
export function supervise(file: string, args: string[]): Promise<number> {
  return new Promise(done => {
    let child: ChildProcess;
    const run = (handoff?: Handoff) => {
      let next: Handoff | undefined;
      const mine = child = fork(file, args);
      mine.on('message', message => {
        next = (message as { next: Handoff }).next;
        // Tells it that the handoff arrived, so that it can go.
        mine.disconnect();
      });
      mine.once('error', error => { console.error('Could not start the dashboard:', error.message); done(1); });
      mine.once('exit', code => { if (next) run(next); else done(code ?? 1); });
      mine.send({ handoff }, () => { /* One that ended at once says so by its exit. */ });
    };
    // The terminal sends Ctrl+C to the child as well, which may ask first.
    process.on('SIGINT', () => {});
    // On Windows a signal to the child would end it at once. Without this side it stops by itself.
    for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, () => { if (child.connected) child.disconnect(); });
    run();
  });
}

/** In the child: what the dashboard before this one left. */
export async function taken(): Promise<Handoff | undefined> {
  const [message] = await once(process, 'message') as [{ handoff?: Handoff }];
  return message.handoff;
}

/** In the child, once everything is closed: lets the next dashboard start. */
export async function handOver(next: Handoff) {
  const gone = once(process, 'disconnect');
  process.channel?.ref();
  process.send!({ next });
  await gone;
  process.exit(0);
}
