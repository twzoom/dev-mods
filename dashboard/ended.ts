import type { Session } from './types.ts';

/**
 * Whether the owner can clear a session from the page: it is over, no terminal holds it and no message goes on in it. One without an
 * issue always takes a message, so that alone does not keep it.
 */
export const clearable = ({ state, group, replies, issue, terminal }: Session) =>
  state === 'ended' && group === 'completed' && (!replies || issue === undefined) && !terminal;
