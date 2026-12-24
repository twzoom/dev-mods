/** Made-up pull requests for the diff view. The real `Reviews` runs on them, with a store in memory and no `gh`, git or files. */
import { parsePatch } from '../diff.ts';
import type { Repo } from '../types.ts';
import type { PullDiff, PullFile } from './github.ts';
import { slug } from './github.ts';
import type { ReviewRequests } from './http.ts';
import { Refused } from './git.ts';
import { Reviews, type SavedReview } from './reviews.ts';
import { sampleAgents, sampleSessions } from './sample.ts';

const added = (text: string) => { const lines = text.split('\n'); return `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join('\n')}`; };
const deleted = (text: string) => { const lines = text.split('\n'); return `@@ -1,${lines.length} +0,0 @@\n${lines.map(line => `-${line}`).join('\n')}`; };

/** A file's two versions, with made-up lines where the patch shows none. */
function versions(patch: string) {
  const [before, after]: string[][] = [[], []];
  for (const { lines } of parsePatch(patch)) {
    const first = Math.min(...lines.flatMap(line => line.old ?? []), ...lines.length ? [Number.MAX_SAFE_INTEGER] : []);
    while (first !== Number.MAX_SAFE_INTEGER && before.length < first - 1) { const line = `# ${before.length + 1}`; before.push(line); after.push(line); }
    for (const line of lines) {
      if (line.old !== undefined) before.push(line.text);
      if (line.new !== undefined) after.push(line.text);
    }
  }
  return { before: before.join('\n'), after: after.join('\n') };
}

const file = (path: string, additions: number, deletions: number, patch?: string, more: Partial<PullFile> = {}): PullFile =>
  ({ path, status: 'modified', sha: `${path}:${patch?.length ?? 0}`, additions, deletions, ...patch !== undefined && { patch }, ...more });

const watering = `"""When each bed needs water."""

from garden.beds import Bed

DRY_DAYS = 3


def next_watering(bed: Bed, today: int, rain: int) -> int:
    # Rain counts as watering once it is more than 5 mm.
    if rain > 5:
        return today + DRY_DAYS
    if bed.last_watered is None:
        return today
    return bed.last_watered + DRY_DAYS


def schedule(beds: list[Bed], today: int, rain: int) -> dict[str, int]:
    days = {}
    for bed in beds:
        days[bed.name] = next_watering(bed, today, rain)
    return days`;
const beds = `@@ -14,8 +14,10 @@ class Bed:
     name: str
     plants: list[str]
-    watered: bool = False
+    last_watered: int | None = None
${' '}
     def needs_water(self, today: int) -> bool:
-        return not self.watered
+        if self.last_watered is None:
+            return True
+        return today - self.last_watered >= 3
${' '}
     def is_empty(self) -> bool:`;
const wateringTest = `from garden.beds import Bed
from garden.watering import next_watering


def test_heavy_rain_counts_as_watering():
    bed = Bed("beans", [], last_watered=1)
    assert next_watering(bed, today=4, rain=9) == 7`;
const calendar = `@@ -1,5 +1,10 @@
 import { beds } from './beds';
${' '}
-export const weeks = 2;
+export const weeks = 4;
+
+/** The day a bed is watered next, as \`YYYY-MM-DD\`. */
+export function wateringDay(name: string): string | undefined {
+  return beds.find(bed => bed.name === name)?.next;
+}
${' '}
 export const today = new Date();`;
const guide = `# Watering

A bed is watered three days after the last time.
Rain of more than 5 mm counts as watering.

## Change the interval

Set \`DRY_DAYS\` in \`src/garden/watering.py\`:

\`\`\`python
DRY_DAYS = 3
\`\`\``;

const frost = (limit: string) => `@@ -8,6 +8,11 @@ from garden.stations import nearest
 def last_frost(town: str) -> date:
     station = nearest(town)
-    return station.last_frost
+    if station.distance > 40:
+        raise LookupError(f"No station near {town}")
+    return station.last_frost + MARGIN
+
+
+${limit}
${' '}
${' '}
 def is_safe(plant: Plant, day: date) -> bool:`;
const dates = `@@ -1,4 +1,4 @@
 """Dates of the season."""
${' '}
-from datetime import date
+from datetime import date, timedelta
${' '}`;

type Version = { head: string; commits: number; files: PullFile[] };
const pulls: Record<string, { title: string; branch: string; versions: Version[] }> = {
  'garden!8': { title: 'Add the watering schedule', branch: 'issue/6-watering', versions: [{ head: '3f9c1d2'.padEnd(40, '0'), commits: 2, files: [
    file('docs/watering.md', 12, 0, added(guide), { status: 'added' }), file('src/garden/beds.py', 4, 2, beds),
    file('src/garden/watering.py', 21, 0, added(watering), { status: 'added' }),
    file('tests/test_watering.py', 7, 0, added(wateringTest), { status: 'added' }), file('web/src/calendar.ts', 6, 1, calendar)] }] },
  'garden!14': { title: 'Show the frost dates', branch: 'issue/13-frost-dates', versions: [
    { head: 'b81e07a'.padEnd(40, '0'), commits: 3, files: [
      file('data/old_frost.csv', 0, 3, deleted('town,last_frost\nAsh,04-28\nElm,05-03'), { status: 'removed' }),
      file('data/stations.json', 48210, 0, undefined, { status: 'added' }), file('docs/frost.png', 0, 0, undefined, { status: 'added' }),
      file('src/garden/dates.py', 1, 1, dates, { status: 'renamed', from: 'src/garden/calendar.py' }),
      file('src/garden/frost.py', 6, 1, frost('MARGIN = timedelta(days=SAFE_DAYS)'))] },
    { head: '5e1f0c2'.padEnd(40, '0'), commits: 2, files: [file('src/garden/frost.py', 6, 1, frost('MARGIN = timedelta(days=7)'))] }] },
  'atlas!3': { title: 'Draw the coastline', branch: 'issue/2-coastline', versions: [{ head: 'c40d9e1'.padEnd(40, '0'), commits: 1, files: [
    file('src/atlas/map.py', 2, 1, '@@ -3,3 +3,4 @@ def draw(map):\n     canvas = Canvas(map.size)\n-    return canvas\n+    canvas.line(map.coast)\n+    return canvas\n ')] }] },
};
const pull = (repo: Repo, number: number) => {
  const found = pulls[`${repo.folder}!${number}`];
  if (!found) throw new Refused('Sample data: this pull request has no diff');
  return found;
};

function samples(now: number): Record<string, SavedReview[]> {
  const repo = (folder: string) => `github.com/example/${folder}`;
  const [, old] = pulls['garden!14'].versions;
  const [{ path, patch, sha }] = old.files;
  const comment = (id: string, line: number, body: string) => ({ id, rev: 1, at: now - 3_600_000, body, path, side: 'RIGHT' as const, line,
    text: parsePatch(patch!)[0].lines.find(item => item.new === line)!.text, head: old.head, mergeBase: 'base', sha });
  return {
    garden: [{ v: 1, repo: repo('garden'), pr: 14, rev: 1, viewed: {}, waiting: [], draft: { id: '0123456789abcdef', at: now - 3_600_000, head: old.head,
      commits: old.commits, summary: '', comments: [comment('one', 10, 'Say how far away the nearest one is.'),
        comment('two', 12, 'Is the margin right for the mountains too?'), comment('three', 15, 'Read this from the settings.')] } },
    { v: 1, repo: repo('garden'), pr: 8, rev: 1, viewed: Object.fromEntries(pulls['garden!8'].versions[0].files
      .filter(item => ['docs/watering.md', 'web/src/calendar.ts'].includes(item.path)).map(item => [item.path, item.sha])), waiting: [] }],
    atlas: [{ v: 1, repo: repo('atlas'), pr: 3, rev: 1, viewed: {}, waiting: [{ review: 1, comments: 3, at: now - 60_000 }] }],
  };
}

export function sampleReviews(now: number): ReviewRequests & Pick<Reviews, 'state'> {
  const saved = samples(now);
  const reviews = new Reviews({
    github: {
      pullDiff: async (repo, number): Promise<PullDiff> => {
        const { title, branch, versions: [version] } = pull(repo, number);
        return { title, branch, base: 'main', author: 'sample', open: true, url: `https://${slug(repo)}/pull/${number}`, commits: version.commits, head: version.head,
          mergeBase: 'base', changed: version.files.length, files: version.files,
          additions: version.files.reduce((sum, item) => sum + item.additions, 0), deletions: version.files.reduce((sum, item) => sum + item.deletions, 0) };
      },
      text: async (repo, path, ref) => {
        for (const { versions: all } of Object.entries(pulls).flatMap(([key, item]) => key.startsWith(`${repo.folder}!`) ? [item] : [])) {
          const found = all.find(item => item.head === ref)?.files.find(item => item.path === path);
          if (found?.patch) return versions(found.patch).after;
        }
      },
      reviews: async () => [], postReview: async () => { throw new Refused('Sample data: nothing posted'); }, assertAvailable: () => {},
    },
    store: { list: async repo => (saved[repo.folder] ?? []).map(item => ({ pr: item.pr, saved: item })), write: async () => {}, aside: async () => {} },
    agents: sampleAgents, look: async () => ({ sessions: sampleSessions(), read: true }), claudeOn: () => true, unavailable: () => undefined,
  });
  return {
    state: (...request) => reviews.state(...request), open: (...request) => reviews.open(...request), change: (...request) => reviews.change(...request),
    resume: (...request) => reviews.resume(...request), send: async () => ({ ok: false, message: 'Sample data: nothing posted' }),
  };
}
