import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { TextBox } from './Dictate';
import { useDictating } from './dictation';
import { over, WORDS } from '../../words';
import { DropBox } from './DropBox';
import { boxes, useFiles } from './files';
import { hostNames } from './host';
import type { AgentAsk, AskAnswer, AskQuestion, Session } from './state';
import type { Work } from './useWork';

/** What the owner typed or picked and did not send yet. It outlives the form, whose row can move to another section. */
const drafts = new Map<string, unknown>();
export function useDraft<T>(key: string, empty: T) {
  const [value, setValue] = useState(() => drafts.has(key) ? drafts.get(key) as T : empty);
  return [value, (next: T) => { drafts.set(key, next); setValue(next); }, () => { drafts.delete(key); setValue(empty); }] as const;
}
/** Whether something typed under this key was not sent yet. */
export const hasDraft = (key: string) => typeof drafts.get(key) === 'string' && String(drafts.get(key)).trim() !== '';
const keyOf = ({ host, id }: Session) => `${host}:${id}`;

/** The answer to one question so far: the picked labels, and the own words that count while `other` is on. */
export type Draft = { picked: string[]; other: boolean; own: string };
const nothing: Draft = { picked: [], other: false, own: '' };

/** Without options the own words are the only answer. */
const usesOwn = (question: AskQuestion, draft: Draft) => question.other && (draft.other || !question.options.length);

export function toggle(question: AskQuestion, draft: Draft, label?: string): Draft {
  if (label === undefined) return question.multi ? { ...draft, other: !draft.other } : { ...draft, picked: [], other: true };
  if (!question.multi) return { ...draft, picked: [label], other: false };
  return { ...draft, picked: draft.picked.includes(label) ? draft.picked.filter(item => item !== label) : [...draft.picked, label] };
}

/** Typing own words picks them. */
export const type = (question: AskQuestion, draft: Draft, own: string): Draft =>
  ({ picked: question.multi || !own ? draft.picked : [], own, other: own !== '' });

/** The answers by question, once each question has one or has files. The labels keep the order they were offered in. */
export function answersOf(questions: AskQuestion[], given: Record<string, Draft>, files: ReadonlySet<string> = new Set()): Record<string, string[]> | undefined {
  const answers = questions.map(question => {
    const draft = given[question.id] ?? nothing;
    const own = usesOwn(question, draft) ? draft.own.trim() : undefined;
    const labels = question.options.map(option => option.label).filter(label => draft.picked.includes(label));
    // "Something else" without words is not an answer, unless files are.
    return own === '' && !files.has(question.id) ? [] : [...new Set([...labels, ...own ? [own] : []])];
  });
  return answers.every((answer, index) => answer.length || files.has(questions[index].id)) ? Object.fromEntries(questions.map((question, index) => [question.id, answers[index]])) : undefined;
}

function Question({ question, name, draft, files, onChange }: {
  question: AskQuestion; name: string; draft: Draft; files?: string; onChange: (draft: Draft) => void;
}) {
  const kind = question.multi ? 'checkbox' : 'radio';
  return <fieldset className="question">
    <legend>{question.header && <span className="muted">{question.header} · </span>}{question.question}
      {question.multi && <span className="muted"> Pick any number.</span>}</legend>
    {question.options.map(({ label, description }) => <label key={label}>
      <input type={kind} name={name} checked={draft.picked.includes(label)} onChange={() => onChange(toggle(question, draft, label))} />
      <span>{label}{description && <span className="muted"> {description}</span>}</span></label>)}
    {question.other && <div className="own">
      {question.options.length > 0 && <label className="tap"><input type={kind} name={name} checked={draft.other} aria-label={`Something else: ${question.question}`}
        onChange={() => onChange(toggle(question, draft))} /></label>}
      <input type="text" value={draft.own} maxLength={WORDS} aria-label={`Your own answer: ${question.question}`}
        placeholder={question.options.length ? 'Something else…' : 'Your answer'} onChange={event => onChange(type(question, draft, event.target.value))} />
    </div>}
    {files && <DropBox id={files} label={question.question} />}
  </fieldset>;
}

/** The box of each question that takes own words. The first one has the files that the row already held. */
export function questionBoxes(ask: Extract<AgentAsk, { kind: 'question' }>, row: string): Record<string, string> {
  return Object.fromEntries(ask.questions.filter(question => question.other)
    .map(({ id }, index) => [id, index ? `ask:${ask.id}:${id}` : row]));
}

function Questions({ session, ask, row, work }: { session: Session; ask: Extract<AgentAsk, { kind: 'question' }>; row: string; work: Work }) {
  const [given, setGiven, clear] = useDraft<Record<string, Draft>>(`${keyOf(session)}:${ask.id}`, {});
  const files = questionBoxes(ask, row);
  const keys = Object.keys(files);
  // One text for the state of all boxes, as a new object each time would never settle.
  const read = () => keys.map(id => { const box = boxes.get(files[id]); return `${box.copying ? 'c' : ''}${box.items.length ? 'f' : ''}`; }).join();
  const states = useSyncExternalStore(boxes.subscribe, read, read).split(',');
  const copying = states.some(state => state.includes('c'));
  const held = useFiles(row).items.length;
  const answers = answersOf(ask.questions, given, new Set(keys.filter((_, index) => states[index].includes('f'))));
  return <form className="talk" aria-label={`Question from ${hostNames[session.host]}`} onSubmit={event => {
    event.preventDefault();
    if (answers && !work.busy && !copying) void work.answer(session, ask, { answers }, files).then(sent => { if (sent) clear(); });
  }}>
    {ask.questions.map(question => <Question key={question.id} question={question} name={`${ask.id}:${question.id}`} files={files[question.id]}
      draft={given[question.id] ?? nothing} onChange={draft => setGiven({ ...given, [question.id]: draft })} />)}
    {!keys.length && held > 0 && <p className="muted">What you dropped stays here for your next reply. This question takes only its options.</p>}
    <div className="actions"><button type="submit" className="primary small" disabled={work.busy || copying || !answers}>Send</button>
      {!answers && ask.questions.length > 1 && <span className="muted">Answer every question to send.</span>}</div>
  </form>;
}

/** How long something new ignores clicks, as one meant for what was there before can still be on its way. */
const SETTLE = 600;
function useSettled(what: unknown) {
  const shown = useRef(0);
  useEffect(() => { shown.current = performance.now(); }, [what]);
  return () => performance.now() - shown.current >= SETTLE;
}

function Permission({ session, ask, work }: { session: Session; ask: Extract<AgentAsk, { kind: 'permission' }>; work: Work }) {
  const [reason, setReason, clear] = useDraft(`${keyOf(session)}:${ask.id}`, '');
  const settled = useSettled(ask.id);
  const name = hostNames[session.host];
  const send = (answer: AskAnswer) => () => {
    if (!settled()) return;
    void work.answer(session, ask, answer).then(sent => { if (sent) clear(); });
  };
  return <section className="talk" aria-label={`Permission for ${name}`}>
    <p>{ask.sub && 'A subagent of '}{name} wants to use {ask.tool}{ask.reason && <span className="muted"> · {ask.reason}</span>}</p>
    <pre className="call" tabIndex={0} aria-label="The whole call">{ask.text}</pre>
    <div className="actions">
      <button type="button" className="primary small" disabled={work.busy || reason.trim() !== ''}
        title={reason.trim() ? 'The reason goes with Deny only' : undefined} onClick={send({ allow: true })}>Allow once</button>
      <button type="button" className="small" disabled={work.busy}
        onClick={send({ allow: false, ...reason.trim() && { reason: reason.trim() } })}>Deny</button>
      <input type="text" className="grow" value={reason} maxLength={WORDS} aria-label="Reason to deny" placeholder="Reason to deny (optional)"
        onChange={event => setReason(event.target.value)} />
    </div>
  </section>;
}

/** What Continue sends. */
export const PROCEED = 'Proceed.';

function Message({ session, main, row, work }: { session: Session; main: boolean; row: string; work: Work }) {
  const [text, setText, clear] = useDraft(keyOf(session), '');
  const settled = useSettled(session.at);
  const box = useRef<HTMLParagraphElement>(null);
  // What it asks for is at the end.
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [session.message]);
  const name = hostNames[session.host];
  const files = useFiles(row);
  const spoken = `reply:${keyOf(session)}`;
  const dictating = useDictating(spoken);
  const typed = text.trim() !== '' || files.items.length > 0 || files.copying || dictating;
  const { cache } = session;
  // The row of an agent that still runs has an item that says it.
  const cold = session.group === 'completed' && cache?.expired
    && `Its cache has expired${cache.context === undefined ? '' : ` · ${Math.round(cache.context / 1000)}k tokens of context`}`;
  return <section className="talk" aria-label={session.blank ? `First message to ${name}` : `Last message of ${name}`}>
    {session.blank ? <p className="muted">{name} is ready for your first message.</p> : session.message ? <p ref={box} className="message" tabIndex={0}>{session.message}</p>
      : <p className="muted">{name} ended its turn. Its last message could not be read here.</p>}
    <TextBox id={spoken} rows={2} value={text} maxLength={WORDS} label={`Reply to ${name}`} placeholder={session.blank ? `Message ${name}…` : `Reply to ${name}…`} onText={setText} />
    <DropBox id={row} label={`Reply to ${name}`} />
    <div className="actions">
      {/* A decision on mockups belongs on the issue, so a bare go-ahead is not offered there. */}
      {session.phase !== 'mockups' && !session.blank && <button type="button" className={main && !typed ? 'primary small' : 'small'} disabled={work.busy || typed}
        title={typed ? 'Send your reply and files, or remove them first' : `Tells ${name} to proceed in the same session. This uses tokens.`} onClick={() => { if (settled()) void work.reply(session, PROCEED); }}>Continue</button>}
      <button type="button" className={main && typed ? 'primary small' : 'small'} disabled={work.busy || !typed || files.copying || dictating || over(text) > 0}
        title={session.blank ? 'Starts with this message. This uses tokens.' : 'Goes on in the same session. This uses tokens.'}
        onClick={() => void work.reply(session, text.trim(), row).then(sent => { if (sent) clear(); })}>{session.blank ? 'Send' : 'Reply'}</button>
      {cold && <span className="asking">{cold}</span>}
    </div>
  </section>;
}

/** What an agent asks or said last, with a way to answer it. It is folded when nothing waits for the owner. `row` names the box of its files. */
export function Answer({ session, open, several, row, work }: { session: Session; open: boolean; several: boolean; row: string; work: Work }) {
  const [ask, ...later] = session.asks ?? [];
  let form: ReactNode = null;
  if (ask) {
    form = <>{ask.kind === 'question' ? <Questions key={ask.id} session={session} ask={ask} row={row} work={work} />
      : <Permission key={ask.id} session={session} ask={ask} work={work} />}
      {later.length > 0 && <p className="muted">{later.length} more after this</p>}</>;
  } else if (session.replies) form = <Message session={session} main={open} row={row} work={work} />;
  if (!form) return null;
  const name = hostNames[session.host];
  if (!ask && !open) return <details className="answer"><summary className="muted">Last message of {name}</summary>{form}</details>;
  return <div className="answer">{several && <p className={`tool ${session.host}`}>{name}</p>}{form}</div>;
}
