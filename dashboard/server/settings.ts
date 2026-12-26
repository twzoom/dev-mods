import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { pickPlanet, type Planets } from '../planets.ts';
import type { StartLimits } from '../types.ts';

export const homeViews = ['list', 'solar'] as const;
export type HomeView = typeof homeViews[number];

export type Settings = {
  homeView: HomeView;
  root: string;
  ignore: string[];
  enterpriseHosts: string[];
  agents: Record<string, unknown>;
  updates: Record<string, unknown>;
  planets: Planets;
  /** `atOnce` is how many batch issues may be in work at once; without it there is no limit. */
  batch?: { atOnce?: number };
  limits?: Partial<StartLimits> & Record<string, unknown>;
  ci?: { autoFix?: boolean; attempts?: number; [key: string]: unknown };
  conflicts?: { autoFix?: boolean; attempts?: number; [key: string]: unknown };
  cache?: { claudeMinutes?: number; codexMinutes?: number; warnMinutes?: number; [key: string]: unknown };
  /** Absolute paths. Without `whisper` it is `whisper-cli` on PATH. */
  voice?: { whisper?: string; model?: string; [key: string]: unknown };
  /** Lets paired phones in through `tailscale serve`. Off without it. */
  remote?: 'tailscale';
  [key: string]: unknown;
};

export function defaults(checkout: string): Settings {
  return { root: dirname(checkout), ignore: [], enterpriseHosts: [], agents: {}, updates: {}, planets: {}, homeView: 'list' };
}

function invalid(key: string): never {
  throw new Error(`Invalid settings.json key: ${key}`);
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validate(value: unknown, checkout: string): Settings {
  if (!object(value)) invalid('settings');
  const settings = { ...defaults(checkout), ...value };
  if (typeof settings.root !== 'string' || !isAbsolute(settings.root)) invalid('root');
  for (const key of ['ignore', 'enterpriseHosts'] as const) {
    const list = settings[key];
    if (!Array.isArray(list) || !list.every(item => typeof item === 'string' && item.length > 0)) invalid(key);
  }
  if (!settings.enterpriseHosts.every(host => /^[a-z0-9.-]+$/i.test(host))) invalid('enterpriseHosts');
  for (const key of ['agents', 'updates', 'planets'] as const) {
    if (!object(settings[key])) invalid(key);
  }
  for (const [id, agent] of Object.entries(settings.agents)) {
    if (!object(agent) || !['boolean', 'undefined'].includes(typeof agent.enabled)) invalid(`agents.${id}`);
  }
  for (const [folder, planet] of Object.entries(settings.planets)) {
    if (!object(planet) || typeof planet.style !== 'string') invalid(`planets.${folder}`);
  }
  if (settings.batch !== undefined) {
    if (!object(settings.batch)) invalid('batch');
    const { atOnce } = settings.batch;
    if (atOnce !== undefined && !(Number.isInteger(atOnce) && atOnce >= 1 && atOnce <= 100)) invalid('batch.atOnce');
  }
  if (settings.limits !== undefined) {
    if (!object(settings.limits)) invalid('limits');
    for (const key of ['fiveHourStartBelow', 'weeklyStartBelow'] as const) {
      const value = settings.limits[key];
      if (value !== undefined && !(Number.isFinite(value) && value >= 0 && value <= 100)) invalid(`limits.${key}`);
    }
  }
  for (const key of ['ci', 'conflicts'] as const) {
    const fixes: unknown = settings[key];
    if (fixes === undefined) continue;
    if (!object(fixes)) invalid(key);
    if (!['boolean', 'undefined'].includes(typeof fixes.autoFix)) invalid(`${key}.autoFix`);
    const { attempts } = fixes;
    if (attempts !== undefined && !(Number.isSafeInteger(attempts) && (attempts as number) >= 0 && (attempts as number) <= 10)) {
      invalid(`${key}.attempts`);
    }
  }
  const { cache } = settings as { cache?: unknown };
  if (cache !== undefined) {
    if (!object(cache)) invalid('cache');
    for (const [key, least] of [['claudeMinutes', 1], ['codexMinutes', 1], ['warnMinutes', 0]] as const) {
      const minutes = cache[key];
      if (minutes !== undefined && !(Number.isInteger(minutes) && (minutes as number) >= least && (minutes as number) <= 1440)) {
        invalid(`cache.${key}`);
      }
    }
  }
  const { voice } = settings as { voice?: unknown };
  if (voice !== undefined) {
    if (!object(voice)) invalid('voice');
    for (const key of ['whisper', 'model'] as const) {
      const path = voice[key];
      if (path !== undefined && !(typeof path === 'string' && isAbsolute(path))) invalid(`voice.${key}`);
    }
  }
  if (settings.remote !== undefined && settings.remote !== 'tailscale') invalid('remote');
  if (!homeViews.includes(settings.homeView as HomeView)) invalid('homeView');
  return settings;
}

/** The automatic CI fixes: on, with two attempts per pull request, unless the file says otherwise. */
export const ciSettings = ({ ci }: Pick<Settings, 'ci'>) => ({ autoFix: ci?.autoFix ?? true, attempts: ci?.attempts ?? 2 });

/** The same for conflicts. Each merge into the default branch can bring a new one, so a pull request gets more attempts. */
export const conflictSettings = ({ conflicts }: Pick<Settings, 'conflicts'>) =>
  ({ autoFix: conflicts?.autoFix ?? true, attempts: conflicts?.attempts ?? 5 });

export type CacheSettings = { claudeMinutes: number; codexMinutes?: number; warnMinutes: number };

/** How long a prompt cache lasts and how long before its end the Inbox warns. Codex has no lifetime unless the file sets one. */
export const cacheSettings = ({ cache }: Pick<Settings, 'cache'>): CacheSettings => ({
  claudeMinutes: cache?.claudeMinutes ?? 60, codexMinutes: cache?.codexMinutes, warnMinutes: cache?.warnMinutes ?? 10,
});

export async function saveSettings(directory: string, settings: Settings, checkout: string) {
  const checked = validate(settings, checkout);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `settings-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(checked, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, join(directory, 'settings.json'));
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function loadSettings(directory: string, checkout: string): Promise<Settings> {
  let content: string;
  try {
    content = await readFile(join(directory, 'settings.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const settings = defaults(checkout);
    await saveSettings(directory, settings, checkout);
    return settings;
  }
  let value: unknown;
  try { value = JSON.parse(content); } catch { invalid('JSON'); }
  return validate(value, checkout);
}

/** Saves one repository's planet, with the sun swap, keeping every other setting. */
export async function savePlanet(directory: string, checkout: string, folder: string, style: string) {
  const current = await loadSettings(directory, checkout);
  const planets = pickPlanet(current.planets, folder, style);
  await saveSettings(directory, { ...current, planets }, checkout);
  return planets;
}
