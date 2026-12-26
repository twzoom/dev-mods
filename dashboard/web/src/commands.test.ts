import { expect, it, vi } from 'vitest';
import { buildCommands, filterCommands, shortcutFor } from './commands';

const repo = { folder: 'atlas', host: 'github.com', owner: 'example', name: 'atlas' };

it('palette lists screens, repos and actions', () => {
  const handlers = { go: vi.fn(), openRepo: vi.fn(), setView: vi.fn(), update: vi.fn(), batch: vi.fn(), session: vi.fn() };
  const tool = { plugins: { state: 'unknown' as const } };
  const commands = buildCommands([repo], handlers, [
    { ...tool, id: 'codex', name: 'Codex CLI', state: 'on' }, { ...tool, id: 'claude', name: 'Claude Code', state: 'off' },
  ]);
  expect(commands.map(command => [command.group, command.label, command.key])).toEqual([
    ['Screens', 'Home', 'h'], ['Screens', 'Home: Needs you', 'i'], ['Screens', 'Home: Agents', 'a'],
    ['Screens', 'Home: Pull requests', 'p'], ['Screens', 'Home: Not started', 'n'], ['Screens', 'Repos', 'r'], ['Screens', 'Usage', 'u'], ['Screens', 'Tools', 't'],
    ['Repos', 'atlas (example/atlas)', undefined],
    ['Actions', 'Switch to List view', 'l'], ['Actions', 'Switch to Solar system view', 's'],
    ['Actions', 'Update all tools', undefined], ['Actions', 'Update Codex CLI now', undefined],
    ['Actions', 'New session', undefined], ['Actions', 'Start batch', undefined],
  ]);
  for (const command of commands) command.run();
  expect(handlers.go).toHaveBeenCalledWith('/inbox');
  expect(handlers.openRepo).toHaveBeenCalledWith('atlas');
  expect(handlers.setView).toHaveBeenCalledWith('solar');
  expect(handlers.update.mock.calls).toEqual([[], ['codex']]);
  expect(handlers.batch).toHaveBeenCalledOnce();
  expect(handlers.session).toHaveBeenCalledOnce();
  expect(filterCommands(commands, ' SOLAR ').map(command => command.id)).toEqual(['view:solar']);
  expect(filterCommands(commands, 'zzz')).toEqual([]);
});

it('shortcuts', () => {
  expect(shortcutFor({ key: 'k', ctrlKey: true, target: { tagName: 'INPUT', type: 'text' } })).toBe('palette');
  expect(shortcutFor({ key: 'k', metaKey: true })).toBe('palette');
  expect(shortcutFor({ key: 'Escape' })).toBe('close');
  expect(['h', 'i', 'r', 'a', 'p', 'n', 'u', 't'].map(key => shortcutFor({ key })))
    .toEqual(['screen:home', 'screen:inbox', 'screen:repos', 'screen:agents', 'screen:pulls', 'screen:issues', 'screen:usage', 'screen:tools']);
  expect(shortcutFor({ key: 's', target: { tagName: 'INPUT', type: 'radio' } })).toBe('view:solar');
  expect(shortcutFor({ key: 'l' })).toBe('view:list');
  for (const ignored of [
    { key: 'h', target: { tagName: 'INPUT', type: 'text' } }, { key: 'h', target: { tagName: 'TEXTAREA' } },
    { key: 'h', target: { isContentEditable: true } }, { key: 'r', ctrlKey: true }, { key: 'l', altKey: true },
    { key: 'H', shiftKey: true }, { key: 'x' },
  ]) expect(shortcutFor(ignored)).toBeUndefined();
});
