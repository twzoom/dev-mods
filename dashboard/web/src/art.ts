/** Pixel art of the solar system view: planets, the conflict crack and the craft that stand for agents. */
import type { planetStyles, SUN } from '../../planets';

export type PlanetId = typeof planetStyles[number]['id'] | typeof SUN;

/** `data` holds, row by row, 0 for transparent or an index into `colors` plus one. */
export type Picture = { width: number; height: number; colors: string[]; data: Uint8Array };

type Shades = [string, string, string, string, string];
type Recipe = {
  shades: Shades;
  bands?: number; soft?: boolean; warp?: number; swirl?: boolean; patches?: number; facets?: boolean; craters?: number;
  land?: Shades; sea?: number; clouds?: number; caps?: number; spot?: string; heart?: string; streak?: string;
  veins?: string; thick?: boolean; ring?: [string, string]; tilt?: number; small?: boolean; sun?: boolean;
};

const recipes: Record<PlanetId, Recipe> = {
  mercury: { shades: ['#2b2a2c', '#4e4b4a', '#77726d', '#a39c94', '#cfc8bd'], craters: 14 },
  venus: { shades: ['#4a2e12', '#8a5a1e', '#c48a33', '#e8b85a', '#fbe3a0'], swirl: true },
  earth: { shades: ['#071a3d', '#0f3a78', '#1c63b0', '#3b8fd6', '#8cc8f0'],
    land: ['#0f2f1c', '#1f5c2c', '#3c8a3a', '#7fae4e', '#c9d48a'], sea: 0.52, caps: 0.8, clouds: 0.66 },
  mars: { shades: ['#3a120c', '#742513', '#ab3f1d', '#d6672f', '#f2a066'], patches: 0.55, caps: 0.84 },
  jupiter: { shades: ['#4a2b1c', '#8c5532', '#bd8a5c', '#e0bd92', '#f7e8cf'], bands: 6.5, spot: '#b4432a' },
  saturn: { shades: ['#4d3a17', '#8a6c2c', '#bd9c4e', '#dfc57c', '#f6e8b4'], bands: 5, ring: ['#8a754a', '#e6d3a0'],
    small: true },
  uranus: { shades: ['#10414a', '#1f6f78', '#47a7ad', '#82d3d2', '#cdf4ee'], bands: 2.2, soft: true,
    ring: ['#4a7c86', '#a8dbe0'], tilt: 1.25, small: true },
  neptune: { shades: ['#0a1454', '#152a8c', '#2a4cc4', '#4d7ce8', '#9fbcff'], bands: 3, soft: true, spot: '#0d1c6e',
    streak: '#dfe9ff' },
  pluto: { shades: ['#2e211c', '#5a463a', '#8d7560', '#bda68c', '#ece0c8'], craters: 7, heart: '#f4ead6' },
  'ringed-violet': { shades: ['#1f0f42', '#40217a', '#6b3fb4', '#9a6ee0', '#d2b3ff'], bands: 4, soft: true,
    ring: ['#7b52c4', '#e0c6ff'], small: true },
  ember: { shades: ['#1a0705', '#40120b', '#6b1f10', '#8f2f14', '#b8451c'], veins: '#ffb13d' },
  'gas-giant': { shades: ['#3b1630', '#7a2f4c', '#b65a63', '#e39a7c', '#fbd9ad'], bands: 8.5 },
  ocean: { shades: ['#03203a', '#064a70', '#0a7ea6', '#21b3c4', '#a6eee4'],
    land: ['#3a3018', '#6b5a2a', '#a48d46', '#d5bd70', '#f3e3a6'], sea: 0.72, clouds: 0.62 },
  jungle: { shades: ['#062016', '#0d4426', '#1d7236', '#46a548', '#a5dc6a'], patches: 0.5,
    land: ['#04202a', '#07415a', '#0c6a80', '#2496a0', '#7fd0c8'], sea: 0.66, clouds: 0.7 },
  ice: { shades: ['#2a466e', '#4f7aaa', '#86b0d6', '#bcdcf2', '#f4fcff'], veins: '#3f6fb0' },
  desert: { shades: ['#4a2a10', '#835019', '#bd8030', '#e4b35a', '#fbe29c'], bands: 7, warp: 2.5 },
  lava: { shades: ['#120a0c', '#241216', '#38191c', '#4f2320', '#6e3026'], veins: '#ff6a1f', thick: true },
  toxic: { shades: ['#16240a', '#31500f', '#5c8a12', '#94c21c', '#dcf56a'], swirl: true },
  crystal: { shades: ['#1c1447', '#3a3aa0', '#4f86d0', '#7fdcd8', '#f2e6ff'], facets: true },
  storm: { shades: ['#12151f', '#262d40', '#414c68', '#6b7896', '#b3c0da'], swirl: true, streak: '#ffe86a' },
  tundra: { shades: ['#1d2a2a', '#3c5250', '#647c72', '#96a996', '#d5ddc8'], patches: 0.5, caps: 0.6 },
  sun: { shades: ['#a83408', '#e0640c', '#ff9a14', '#ffcb3a', '#fff3b0'], sun: true },
};
const clouds: Shades = ['#3a4a66', '#66788f', '#9fb0c4', '#d5e0ea', '#ffffff'];
const icecap: Shades = ['#4a5a7a', '#7d90ae', '#b4c6da', '#e2eef8', '#ffffff'];

const bayer = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];

/** A repeatable number from 0 to 1 for a point and seed. */
export function random(x: number, y: number, seed: number) {
  let value = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967295;
}

function noise(x: number, y: number, seed: number) {
  const xi = Math.floor(x), yi = Math.floor(y), ease = (t: number) => t * t * (3 - 2 * t);
  const fx = ease(x - xi), fy = ease(y - yi);
  const a = random(xi, yi, seed), b = random(xi + 1, yi, seed);
  const c = random(xi, yi + 1, seed), d = random(xi + 1, yi + 1, seed);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

const fbm = (x: number, y: number, seed: number) => noise(x, y, seed) * 0.6 + noise(x * 2.1, y * 2.1, seed + 1) * 0.28
  + noise(x * 4.3, y * 4.3, seed + 2) * 0.12;

function canvas(width: number, height: number) {
  const picture: Picture = { width, height, colors: [], data: new Uint8Array(width * height) };
  const put = (x: number, y: number, color: string) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    let index = picture.colors.indexOf(color);
    if (index < 0) index = picture.colors.push(color) - 1;
    picture.data[y * width + x] = index + 1;
  };
  return { picture, put };
}

/** A sphere shaded in five colors with a 4 by 4 ordered dither. */
export function planet(id: PlanetId, size = 64): Picture {
  const recipe = recipes[id];
  const { picture, put } = canvas(size, size);
  const radius = size * (recipe.small ? 0.31 : recipe.sun ? 0.4 : 0.46), middle = size / 2;
  const seed = [...id].reduce((total, character) => total * 31 + character.charCodeAt(0) | 0, 7);
  const craters = Array.from({ length: recipe.craters ?? 0 }, (_, i) =>
    [random(i, 1, seed) * 1.6 - 0.8, random(i, 2, seed) * 1.6 - 0.8, 0.07 + random(i, 3, seed) * 0.15]);

  function ring(x: number, y: number) {
    if (!recipe.ring) return;
    const tilt = recipe.tilt ?? -0.32, dx = x - middle, dy = y - middle;
    const u = dx * Math.cos(tilt) + dy * Math.sin(tilt), v = -dx * Math.sin(tilt) + dy * Math.cos(tilt);
    const r = Math.hypot(u, v / 0.3);
    if (r < radius * 1.22 || r > radius * 1.62 || (r > radius * 1.42 && r < radius * 1.48)) return;
    return { front: v > 0, color: recipe.ring[r < radius * 1.42 ? 1 : 0] };
  }

  function surface(nx: number, ny: number, threshold: number) {
    const nz = Math.sqrt(1 - nx * nx - ny * ny), sx = nx / (nz + 0.75), sy = ny / (nz + 0.75);
    let light = recipe.sun ? 0.35 + nz * 0.6 : Math.max(0, -0.55 * nx - 0.55 * ny + 0.63 * nz) * 0.92 + 0.08;
    let shades = recipe.shades;
    let over: string | undefined;
    if (recipe.sun) light += (fbm(sx * 9, sy * 9, seed) - 0.5) * 0.7;
    if (recipe.bands) {
      const wave = (fbm(sx * 3, sy * 6, seed) - 0.5) * (recipe.warp ? 0.5 : 0.18)
        + (recipe.warp ? Math.sin(nx * recipe.warp) * 0.08 : 0);
      light += Math.sin((ny + wave) * recipe.bands * Math.PI) * (recipe.soft ? 0.09 : 0.2);
    }
    if (recipe.swirl) light += (fbm(sx * 3 + fbm(sx * 4, sy * 4, seed + 5) * 3, sy * 6, seed) - 0.5) * 0.9;
    if (recipe.patches) light += fbm(sx * 3.5, sy * 3.5, seed) > recipe.patches ? -0.22 : 0.04;
    if (recipe.land && fbm(sx * 2.8 + 3, sy * 2.8, seed) > recipe.sea!) shades = recipe.land;
    if (recipe.facets) {
      let best = 9, face = 0;
      for (let i = 0; i < 22; i++) {
        const distance = Math.hypot(nx - (random(i, 4, seed) * 2 - 1), ny - (random(i, 5, seed) * 2 - 1));
        if (distance < best) { best = distance; face = i; }
      }
      light += (random(face, 6, seed) - 0.5) * 0.65;
    }
    for (const [cx, cy, r] of craters) {
      if (Math.hypot(nx - cx, ny - cy) < r) light += nx - cx + ny - cy > 0 ? 0.2 : -0.28;
    }
    if (recipe.clouds && fbm(sx * 3.2, sy * 6.5, seed + 9) > recipe.clouds) shades = clouds;
    if (recipe.caps && Math.abs(ny) + (fbm(sx * 8, sy * 8, seed) - 0.5) * 0.18 > recipe.caps) shades = icecap;
    if (recipe.spot && Math.hypot((nx - 0.28) / 0.25, (ny - 0.3) / 0.14) < 1) over = recipe.spot;
    if (recipe.heart) {
      const hx = (nx - 0.12) / 0.36, hy = -(ny - 0.12) / 0.36;
      if ((hx * hx + hy * hy - 1) ** 3 - hx * hx * hy ** 3 < 0) {
        over = light > 0.45 + threshold * 0.2 ? recipe.heart : recipe.shades[3];
      }
    }
    if (recipe.streak && Math.abs(ny + 0.28 - (fbm(sx * 7, 2, seed) - 0.5) * 0.3) < 0.035 && nx > -0.55 && nx < 0.2) {
      over = recipe.streak;
    }
    if (recipe.veins && Math.abs(fbm(sx * 3.4, sy * 3.4, seed + 3) - 0.5) < (recipe.thick ? 0.045 : 0.022)) {
      over = recipe.veins;
    }
    const value = Math.max(0, Math.min(4, light * 4.4)), low = Math.floor(value);
    return over ?? shades[Math.min(4, value - low > threshold ? low + 1 : low)];
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5, py = y + 0.5, nx = (px - middle) / radius, ny = (py - middle) / radius;
      const distance = Math.hypot(nx, ny), band = ring(px, py), threshold = (bayer[y % 4][x % 4] + 0.5) / 16;
      if (distance <= 1) put(x, y, surface(nx, ny, threshold));
      else if (recipe.sun && distance < 1.22) {
        const corona = (1.22 - distance) / 0.22 + (fbm(Math.atan2(ny, nx) * 5, 1, seed) - 0.5);
        if (corona > threshold) put(x, y, recipe.shades[corona > 0.75 ? 2 : 1]);
      }
      if (band && (distance > 1 || band.front)) put(x, y, band.color);
    }
  }
  return picture;
}

const cracks = [
  [[37, 3], [30, 14], [38, 22], [27, 33], [33, 42], [25, 52], [28, 60]],
  [[38, 22], [48, 27], [52, 36]],
  [[27, 33], [17, 36], [11, 44]],
];

/** The picture with a conflict's crack across it; `shadow` edges the crack. */
export function crack(picture: Picture, color: string, shadow: string): Picture {
  const { picture: copy, put } = canvas(picture.width, picture.height);
  copy.colors.push(...picture.colors);
  copy.data.set(picture.data);
  const scale = picture.width / 64;
  for (const points of cracks) {
    for (let i = 1; i < points.length; i++) {
      const [a, b] = points[i - 1], [c, d] = points[i], steps = Math.max(Math.abs(c - a), Math.abs(d - b));
      for (let k = 0; k <= steps; k++) {
        const x = Math.round((a + (c - a) * k / steps) * scale), y = Math.round((b + (d - b) * k / steps) * scale);
        put(x + 2, y, shadow);
        put(x, y, color);
        put(x + 1, y, color);
      }
    }
  }
  return copy;
}

export const craftKinds = [
  { id: 'moons', label: 'Moons' }, { id: 'spacecraft', label: 'Spacecraft' }, { id: 'helicopter', label: 'Helicopter' },
] as const;
export type CraftKind = typeof craftKinds[number]['id'];

const sprites: Record<CraftKind, string[]> = {
  moons: ['..aab..', '.aaaab.', 'aacaaab', 'aaaaabb', 'aaaacbb', '.aaabb.', '..bbb..'],
  spacecraft: ['......a......', '.....aaa.....', '....aawaa....', '....awwwa....', '....aawaa....', '....aaaaa....',
    '...baaaaab...', '..bbaaaaabb..', '..bb.aaa.bb..', '.....f.f.....', '......f......'],
  // Ingenuity: a solar panel on the mast, two stacked rotors, a box body and four splayed legs.
  helicopter: ['......ddddd......', '........b........', 'aaaaaaaabaaaaaaaa', '........b........',
    '.aaaaaaabaaaaaaa.', '........b........', '.....ccccccc.....', '.....cwcccwc.....', '.....ccccccc.....',
    '....b..b.b..b....', '...b..b...b..b...', '..b...b...b...b..'],
};

const paints: Record<CraftKind, [Record<string, string>, Record<string, string>]> = {
  moons: [{ a: '#c9cede', b: '#737a94', c: '#8b91a8' }, { a: '#ff8ad8', b: '#b04d94', c: '#b04d94' }],
  spacecraft: [{ a: '#dfe3f0', b: '#7d86a8', w: '#3b6fd0', f: '#ffb13d' },
    { a: '#ff8ad8', b: '#b04d94', w: '#3b6fd0', f: '#ffb13d' }],
  helicopter: [{ a: '#d7dbe8', b: '#8d93a6', c: '#c8954a', d: '#3b5fb0', w: '#05060d' },
    { a: '#ff8ad8', b: '#d96cbb', c: '#ff8ad8', d: '#3b5fb0', w: '#05060d' }],
};

/** One agent, magenta while it asks. */
export function craft(kind: CraftKind, asking: boolean): Picture {
  const rows = sprites[kind];
  const { picture, put } = canvas(rows[0].length, rows.length);
  rows.forEach((row, y) => [...row].forEach((key, x) => {
    const color = paints[kind][asking ? 1 : 0][key];
    if (color) put(x, y, color);
  }));
  return picture;
}
