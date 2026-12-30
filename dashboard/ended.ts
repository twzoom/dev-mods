import type { Session } from './types.ts';

/**
 * Whether the owner can clear a session from the page: it is over, no terminal holds it, and its issue is not open with a message that
 * can go on in it.
 */
export const clearable = ({ state, group, replies, unfinished, terminal }: Session) =>
  state === 'ended' && group === 'completed' && !(replies && unfinished) && !terminal;
