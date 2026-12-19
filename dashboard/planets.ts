/** Planet choices of the solar system view, shared by the server and the page. */

export const SUN = 'sun';

/** Every planet a repository can be, besides the one sun. */
export const planetStyles = [
  { id: 'mercury', label: 'Mercury' }, { id: 'venus', label: 'Venus' }, { id: 'earth', label: 'Earth' },
  { id: 'mars', label: 'Mars' }, { id: 'jupiter', label: 'Jupiter' }, { id: 'saturn', label: 'Saturn' },
  { id: 'uranus', label: 'Uranus' }, { id: 'neptune', label: 'Neptune' }, { id: 'pluto', label: 'Pluto' },
  { id: 'ringed-violet', label: 'Ringed violet' }, { id: 'ember', label: 'Ember' }, { id: 'gas-giant', label: 'Gas giant' },
  { id: 'ocean', label: 'Ocean' }, { id: 'jungle', label: 'Jungle' }, { id: 'ice', label: 'Ice' },
  { id: 'desert', label: 'Desert' }, { id: 'lava', label: 'Lava' }, { id: 'toxic', label: 'Toxic' },
  { id: 'crystal', label: 'Crystal' }, { id: 'storm', label: 'Storm' }, { id: 'tundra', label: 'Tundra' },
] as const;

/** By repository folder. Unknown style ids and extra fields are kept, so old and new files both load. */
export type Planets = Record<string, { style: string; [field: string]: unknown }>;

export const isStyle = (style: string) => style === SUN || planetStyles.some(item => item.id === style);

/** The planet of a repository without a choice: the same for a folder every time, never the sun. */
export function defaultStyle(folder: string): typeof planetStyles[number]['id'] {
  let hash = 0;
  for (const character of folder) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0;
  return planetStyles[hash % planetStyles.length].id;
}

/** The choices after `folder` picks `style`. A new sun gives the old one the planet it had. */
export function pickPlanet(planets: Planets, folder: string, style: string): Planets {
  const entries = new Map(Object.entries(planets));
  const before = entries.get(folder)?.style ?? defaultStyle(folder);
  if (style === SUN) {
    const freed = before === SUN ? defaultStyle(folder) : before;
    for (const [other, entry] of entries) {
      if (other !== folder && entry.style === SUN) entries.set(other, { ...entry, style: freed });
    }
  }
  entries.set(folder, { ...entries.get(folder), style });
  return Object.fromEntries(entries);
}
