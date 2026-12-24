/** Shows the latest mockups of an issue and posts the owner's decision on them, before the agent goes on. */
import { createHash } from 'node:crypto';
import { Refused } from './git.ts';
import type { GitHub } from './github.ts';
import type { Reply } from './starts.ts';
import type { MockupImage, MockupReview, Mockups, Repo, SessionHost, WriteResult } from '../types.ts';

/** The page still shows an older revision. */
export class Outdated extends Refused {}

/** Marks the owner's decision with the comment it answers and a hash of its text. No one sees it on GitHub. */
export const marker = (comment: number, text: string) =>
  `<!-- dev-mods:mockups:${comment}:${createHash('sha256').update(text).digest('hex').slice(0, 16)} -->`;

type Image = { label: string; path: string; ref: string };
type Tools = {
  github: Pick<GitHub, 'latestMockups' | 'comment' | 'image'>;
  /** Tells the agent, as the page's Reply does. */
  reply: (host: SessionHost, id: string, at: number, text: string, ends?: boolean) => Promise<Reply>;
  /** Why the agent could not go on now, if so. */
  ready: (host: SessionHost, id: string, at: number, ends?: boolean) => string | undefined;
};

/** The images of a Mockups comment that are in the issue's own repository, at a fixed commit. */
export function imagesIn(repo: Repo, body: string): { images: Image[]; missing: number } {
  const images = new Map<string, Image>();
  let missing = 0;
  for (const [, label, address] of body.matchAll(/!\[([^\]]*)\]\((\S+?)\)/g)) {
    let url: URL | undefined;
    let path: string | undefined;
    let ref = '';
    try {
      url = new URL(address);
      const parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
      const own = url.protocol === 'https:' && url.host.toLowerCase() === repo.host.toLowerCase()
        && parts[0]?.toLowerCase() === repo.owner.toLowerCase() && parts[1]?.toLowerCase() === repo.name.toLowerCase()
        && ['blob', 'raw'].includes(parts[2]) && /^[a-f0-9]{40}$/.test(parts[3]);
      const names = parts.slice(4);
      if (own && names.length && names.every(name => /^[\w.-]+$/.test(name) && !/^\.+$/.test(name)) && /\.png$/i.test(names.at(-1)!)) {
        path = names.join('/'); ref = parts[3];
      }
    } catch { /* Not an address. */ }
    if (path) images.set(`${ref}/${path}`, { label: label || path, path, ref });
    else missing++;
  }
  return { images: [...images.values()], missing };
}

export class MockupReviews {
  private readonly tools: Tools;
  /** The decisions posted while the dashboard runs, in case GitHub does not list them yet. */
  private posted = new Map<string, string>();
  private busy = new Set<string>();
  constructor(tools: Tools) { this.tools = tools; }

  private async read(repo: Repo, number: number) {
    const found = await this.tools.github.latestMockups(repo, number);
    if (!found) throw new Refused(`#${number} has no Mockups comment`);
    return found;
  }

  async latest(repo: Repo, number: number): Promise<Mockups> {
    const { id, url, body } = await this.read(repo, number);
    const { images, missing } = imagesIn(repo, body);
    return { comment: id, url, missing, images: images.map(({ label }, index) => ({ index, label })) };
  }

  async image(repo: Repo, number: number, comment: number, index: number): Promise<MockupImage> {
    const { id, body } = await this.read(repo, number);
    if (id !== comment) throw new Outdated('Newer mockups were posted.');
    const image = imagesIn(repo, body).images[index];
    if (!image) throw new Refused('That image is gone');
    return { type: 'image/png', data: await this.tools.github.image(repo, image.path, image.ref) };
  }

  /** Posts the decision once, then lets the agent go on. */
  async review(repo: Repo, number: number, request: MockupReview): Promise<WriteResult> {
    const key = `${repo.folder}#${number}`;
    if (this.busy.has(key)) throw new Refused('A decision on these mockups is already being posted');
    this.busy.add(key);
    try {
      const { host, id, at, comment, approve, ends } = request;
      const said = request.text.replace(/\r\n?/g, '\n').trim();
      if (!approve && !said) throw new Refused('Say what to change');
      const found = await this.read(repo, number);
      if (found.id !== comment) throw new Outdated('Newer mockups were posted. Nothing was sent; look at them first.');
      const held = this.tools.ready(host, id, at, ends);
      const body = approve ? [`**Mockups approved**`, `This approves [these mockups](${found.url}).`, said].filter(Boolean).join('\n\n')
        : [`**Changes to the mockups**`, said, `This is about [these mockups](${found.url}).`].join('\n\n');
      const mark = marker(comment, body);
      let url = this.posted.get(mark) ?? found.decisions.get(mark);
      if (!url && held) throw new Refused(`Nothing was posted: ${held}`);
      if (!url) {
        url = await this.tools.github.comment(repo, number, `${body}\n\n${mark}`);
        this.posted.set(mark, url);
      }
      const word = approve ? 'approval' : 'request for changes';
      const reply = held ? { status: 409, body: { message: held } } : await this.tools.reply(host, id, at, approve
        ? `I approved the mockups in this comment on the issue: ${url}\nProceed.`
        : `I asked for changes to the mockups in this comment on the issue: ${url}\nRevise them.`, ends);
      return reply.status === 200 ? { ok: true, message: `Posted your ${word} on #${number}, and the agent goes on` }
        : { ok: false, message: `Your ${word} is on #${number}, but the agent did not go on: ${reply.body.message}` };
    } finally { this.busy.delete(key); }
  }
}
