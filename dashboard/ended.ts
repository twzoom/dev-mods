import type { Session } from './types.ts';

/** Whether the owner can clear a session from the page: it is over, no message goes on in it and no terminal holds it. */
export const clearable = ({ state, group, replies, terminal }: Session) =>
  state === 'ended' && group === 'completed' && !replies && !terminal;
