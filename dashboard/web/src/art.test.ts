import { expect, it } from 'vitest';
import { planetStyles, SUN } from '../../planets';
import { craft, craftKinds, crack, planet, type PlanetId } from './art';

const ids: PlanetId[] = [...planetStyles.map(item => item.id), SUN];
const at = (picture: ReturnType<typeof planet>, x: number, y: number) => picture.data[y * picture.width + x];

it('draws every planet and the sun the same way each time', () => {
  const drawn = new Set<string>();
  for (const id of ids) {
    const picture = planet(id);
    expect(picture.data).toHaveLength(64 * 64);
    expect(at(picture, 32, 32), id).toBeGreaterThan(0);
    expect(at(picture, 0, 0), id).toBe(0);
    expect(Math.max(...picture.data)).toBeLessThanOrEqual(picture.colors.length);
    expect(picture).toEqual(planet(id));
    drawn.add(picture.data.join() + picture.colors.join());
  }
  expect(drawn.size).toBe(ids.length);
});

it('dithers between shades', () => {
  const picture = planet('venus');
  let interleaved = 0;
  for (let x = 1; x < 62; x++) {
    const middle = at(picture, x, 32), before = at(picture, x - 1, 32), after = at(picture, x + 1, 32);
    if (middle && before === after && middle !== after) interleaved++;
  }
  expect(interleaved).toBeGreaterThan(0);
});

it('cracks a copy of the planet', () => {
  const picture = planet('mars');
  const before = picture.data.join();
  const cracked = crack(picture, 'red', 'black');
  expect(picture.data.join()).toBe(before);
  expect(cracked.colors).toEqual(expect.arrayContaining(['red', 'black']));
  expect(cracked.data.join()).not.toBe(before);
});

it('draws each agent style, different while asking', () => {
  for (const { id } of craftKinds) {
    expect(craft(id, false).colors.length).toBeGreaterThan(1);
    expect(craft(id, true).colors).toContain('#ff8ad8');
    expect(craft(id, false).colors).not.toContain('#ff8ad8');
  }
});
