/** The names py-flow's launcher gives sessions without an issue: `<repo>: <start of the prompt>`. */

/** What stands there for a session started without a prompt. The launcher gives it to no other session. */
const UNTITLED = 'New session';
const NAMED = /^([\w.-]+): /;

export const untitled = (name?: string) => name !== undefined && NAMED.exec(name)?.[0].concat(UNTITLED) === name;

/** The name without the owner's words, for files and the console. An issue's agent, `<repo>-<issue>`, keeps its own. */
export function wordless(name: string): string;
export function wordless(name?: string): string | undefined;
export function wordless(name?: string) {
  const repo = name === undefined || untitled(name) ? undefined : NAMED.exec(name)?.[1];
  return repo === undefined ? name : `${repo}: Codex session`;
}
