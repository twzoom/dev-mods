import { screens } from './routes';
import type { HomeView, Repo } from './state';

export type Command = {
  id: string; label: string; group: 'Screens' | 'Repos' | 'Actions';
  key?: string; disabled?: boolean; run: () => void;
};

export const views: { id: HomeView; label: string; key: string }[] = [
  { id: 'list', label: 'List', key: 'l' },
  { id: 'solar', label: 'Solar system', key: 's' },
];

/** Actions whose features come in later issues. */
export const later = ['Update tools', 'Start batch'];
export const laterTitle = 'Arrives in a later issue';

export function buildCommands(repos: Repo[], handlers: {
  go: (path: string) => void; openRepo: (folder: string) => void; setView: (view: HomeView) => void;
}): Command[] {
  return [
    ...screens.map(screen => ({
      id: `screen:${screen.id}`, label: screen.label, group: 'Screens' as const, key: screen.key,
      run: () => handlers.go(screen.path),
    })),
    ...repos.map(repo => ({
      id: `repo:${repo.folder}`, label: `${repo.folder} (${repo.owner}/${repo.name})`, group: 'Repos' as const,
      run: () => handlers.openRepo(repo.folder),
    })),
    ...views.map(view => ({
      id: `view:${view.id}`, label: `Switch to ${view.label} view`, group: 'Actions' as const, key: view.key,
      run: () => handlers.setView(view.id),
    })),
    ...later.map(label => ({
      id: `later:${label}`, label, group: 'Actions' as const, disabled: true, run: () => {},
    })),
  ];
}

export function filterCommands(commands: Command[], query: string) {
  const text = query.trim().toLowerCase();
  return commands.filter(command => command.label.toLowerCase().includes(text));
}

type Key = {
  key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean;
  target?: unknown;
};

function typing(target: unknown) {
  const element = target as { tagName?: string; type?: string; isContentEditable?: boolean } | null | undefined;
  if (!element) return false;
  if (element.isContentEditable || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT') return true;
  return element.tagName === 'INPUT' && !['radio', 'checkbox', 'button'].includes(element.type ?? '');
}

/** The command a key press asks for: a command id, `palette` or `close`. */
export function shortcutFor(event: Key): string | undefined {
  const key = event.key.toLowerCase();
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key === 'k') return 'palette';
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (key === 'escape') return 'close';
  if (event.shiftKey || typing(event.target)) return;
  const screen = screens.find(item => item.key === key);
  if (screen) return `screen:${screen.id}`;
  const view = views.find(item => item.key === key);
  if (view) return `view:${view.id}`;
}
