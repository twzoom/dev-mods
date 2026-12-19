import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultStyle, pickPlanet, planetStyles, SUN } from '../planets.ts';

test('styles include every real planet', () => {
  const ids: string[] = planetStyles.map(item => item.id);
  for (const id of ['mercury', 'venus', 'earth', 'mars', 'jupiter', 'saturn', 'uranus', 'neptune',
    'ringed-violet', 'ember', 'gas-giant', 'ocean', 'jungle', 'ice']) assert.ok(ids.includes(id), id);
  assert.ok(ids.length >= 20);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!ids.includes(SUN));
});

test('default style is stable and never the sun', () => {
  assert.equal(defaultStyle('atlas'), defaultStyle('atlas'));
  for (const folder of ['atlas', 'garden', 'workbench', '']) assert.notEqual(defaultStyle(folder), SUN);
});

test('sun swap gives the old sun the new sun\'s planet', () => {
  const planets = { garden: { style: SUN, note: 1 }, atlas: { style: 'mars' }, other: { style: 'ice' } };
  assert.deepEqual(pickPlanet(planets, 'atlas', SUN),
    { garden: { style: 'mars', note: 1 }, atlas: { style: SUN }, other: { style: 'ice' } });
  assert.equal(pickPlanet(planets, 'fresh', SUN).garden.style, defaultStyle('fresh'));
});

test('one sun at most', () => {
  const planets = { garden: { style: SUN }, atlas: { style: SUN } };
  const picked = pickPlanet(planets, 'atlas', SUN);
  assert.deepEqual(Object.values(picked).filter(planet => planet.style === SUN).length, 1);
  assert.equal(picked.atlas.style, SUN);
  assert.deepEqual(pickPlanet({ garden: { style: SUN } }, 'garden', 'earth'), { garden: { style: 'earth' } });
});
