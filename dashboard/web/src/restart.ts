import type { ToolsState } from './state';

/** How long a restart may take before the lost connection counts as a problem. */
const PATIENCE = 2 * 60_000;

/** Whether the dashboard is restarting on purpose, so that a lost connection is no error. */
export const expected = (restart: ToolsState['restart'], now: number) => !!restart && !restart.waits && now - restart.since < PATIENCE;

/** Whether the page holds something that a reload would lose: words in a text box, files for an agent or an open dialog. */
export const holdsWork = (page: Pick<Document, 'querySelector' | 'querySelectorAll'>) => page.querySelector('dialog[open], .drop li') !== null
  || [...page.querySelectorAll('textarea')].some(box => box.value.trim() !== '');
