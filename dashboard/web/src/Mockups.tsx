import { useEffect, useState } from 'react';
import { useDraft } from './Answer';
import { TextBox } from './Dictate';
import { useDictating } from './dictation';
import { Modal } from './Modal';
import { endsText } from './sessions';
import { hasWork } from '../../waits';
import { over, WORDS } from '../../words';
import type { MockupReview, Mockups, MockupImage, MockupResult, Session } from './state';

export type MockupActions = {
  mockups: (folder: string, number: number) => Promise<Mockups>;
  mockupImage: (folder: string, number: number, comment: number, index: number) => Promise<MockupImage>;
  reviewMockups: (folder: string, number: number, review: MockupReview) => Promise<MockupResult>;
};
type Shown = { source?: string; problem?: string };

export function MockupView({ label, found, images = {}, problem, warning, text, busy, url, onText, onDecide, onCancel }: {
  label: string; found?: Mockups; images?: Record<number, Shown>; problem?: string; warning?: string; text: string; busy: boolean; url?: string;
  onText: (text: string) => void; onDecide: (approve: boolean) => void; onCancel: () => void;
}) {
  const spoken = `mockups:${label}`;
  const waiting = useDictating(spoken) || busy || over(text) > 0;
  const typed = text.trim() !== '';
  const link = found?.url ?? url;
  const loading = found?.images.some(({ index }) => !images[index]);
  return <Modal label={label} className="plan" onCancel={onCancel}>
    {problem && <p className="note failing" role="alert">{problem}</p>}
    {found?.images.map(({ index, label: name }) => <figure key={index} className="mockup">
      <figcaption>{name}</figcaption>
      {images[index]?.source ? <img src={images[index].source} alt={name} />
        : <p className={images[index] ? 'note failing' : 'note muted'}>{images[index]?.problem ?? 'Loading…'}</p>}
    </figure>)}
    {!found && !problem && <p className="note muted">Reading the mockups…</p>}
    {!!found?.missing && <p className="note asking">{found.missing === 1 ? 'One image' : `${found.missing} images`} can only be shown on GitHub.</p>}
    {link && <p className="note"><a href={link} target="_blank" rel="noreferrer">Open on GitHub</a></p>}
    {found && <TextBox id={spoken} rows={3} value={text} maxLength={WORDS} label="Comment on the mockups" placeholder="What to change, or a note with your approval"
      onText={onText} />}
    {found && warning && <p className="note asking">{warning}</p>}
    <div className="actions end">
      <button type="button" autoFocus onClick={onCancel}>Cancel</button>
      {found && <>
        <button type="button" disabled={waiting || !typed} title={typed ? undefined : 'Say what to change first'} onClick={() => onDecide(false)}>Request changes</button>
        <button type="button" className="primary" disabled={waiting || loading} onClick={() => onDecide(true)}>Approve</button></>}
    </div>
  </Modal>;
}

/** Shows the latest mockups of an issue and records the decision there. */
export function MockupDialog({ folder, number, agent, url, actions, onDone, onCancel }: {
  folder: string; number: number; agent: Session; url?: string; actions: MockupActions;
  onDone: (message: string) => void; onCancel: () => void;
}) {
  const [found, setFound] = useState<Mockups>();
  const [images, setImages] = useState<Record<number, Shown>>({});
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);
  const [text, setText, clear] = useDraft(`mockups:${folder}#${number}`, '');

  useEffect(() => {
    let left = false;
    async function load() {
      try {
        const next = await actions.mockups(folder, number);
        if (left) return;
        setFound(next);
        setImages({});
        await Promise.all(next.images.map(async ({ index }) => {
          const shown = await actions.mockupImage(folder, number, next.comment, index).then(
            ({ type, data }) => ({ source: `data:${type};base64,${data}` }), (failure: Error) => ({ problem: failure.message }));
          if (!left) setImages(current => ({ ...current, [index]: shown }));
        }));
      } catch (failure) { if (!left) setProblem((failure as Error).message); }
    }
    void load();
    return () => { left = true; };
    // The actions are new objects on every render and always do the same.
  }, [folder, number, round]);

  /** The dialog says it, so a decision from here is the owner's word. An agent that takes no message goes on with its work. */
  const ends = agent.host === 'claude' && agent.replies && hasWork(agent);

  async function decide(approve: boolean) {
    if (!found) return;
    setBusy(true);
    setProblem('');
    try {
      const { host, id, at } = agent;
      const result = await actions.reviewMockups(folder, number, { comment: found.comment, approve, text: text.trim(), host, id, at, ...ends && { ends } });
      if (result.ok) { clear(); onDone(result.message); return; }
      // The dialog stays, so the words are kept and the decision can be sent again.
      setProblem(result.message);
      if (result.outdated) { setFound(undefined); setRound(round + 1); }
    } catch (failure) { setProblem((failure as Error).message); }
    finally { setBusy(false); }
  }

  return <MockupView label={`Mockups · ${folder} #${number}`} found={found} images={images} problem={problem} warning={ends ? endsText(agent) : undefined} text={text} busy={busy} url={url}
    onText={setText} onDecide={approve => void decide(approve)} onCancel={onCancel} />;
}
