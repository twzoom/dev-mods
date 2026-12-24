import { useRef, useState, type DragEvent } from 'react';
import type { SharedItem } from '../../types';
import { boxes, collect, fromInput, holdsFiles, useFiles } from './files';

export function sizeText(bytes: number) {
  if (bytes < 1000) return `${bytes} B`;
  const [value, unit] = bytes < 999_500 ? [bytes / 1e3, 'KB'] : [bytes / 1e6, 'MB'];
  return `${value < 9.95 ? Math.round(value * 10) / 10 : Math.round(value)} ${unit}`;
}
const detail = ({ folder, files, size }: SharedItem) => [folder && `${files} ${files === 1 ? 'file' : 'files'}`, sizeText(size)].filter(Boolean).join(' · ');

/** Lets files be dropped on an element. A box inside another one takes the drop for itself. */
export const dropsInto = (key: string, over: (over: boolean) => void = () => {}) => ({
  onDragOver: (event: DragEvent) => {
    if (!holdsFiles(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    over(true);
  },
  onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) over(false); },
  onDrop: (event: DragEvent) => {
    if (!holdsFiles(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    over(false);
    void boxes.add(key, collect(event.dataTransfer.items));
  },
});

/** What is ready to go to an agent, and how to add to it. `label` says to whom or for what. */
export function DropBox({ id, label, note }: { id: string; label: string; note?: string }) {
  const { items, copying, problem, leftOut } = useFiles(id);
  const [over, setOver] = useState(false);
  const files = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const picker = (input: typeof files, text: string, whole: boolean) => <>
    <button type="button" className="small" aria-label={`${text}: ${label}`} onClick={() => input.current?.click()}>{text}</button>
    <input ref={input} type="file" multiple hidden {...whole && { webkitdirectory: '' }} onChange={event => {
      const picked = [...event.target.files ?? []];
      // The same file can be picked again after it was removed.
      event.target.value = '';
      if (picked.length) void boxes.add(id, fromInput(picked));
    }} /></>;
  return <section className={over ? 'drop over' : 'drop'} aria-label={`Files: ${label}`} {...dropsInto(id, setOver)}>
    <div className="actions"><span className="muted">Drop files or folders</span>
      {picker(files, 'Choose files', false)}{picker(folder, 'Choose folder', true)}
      <span role="status">{copying && 'Copying…'}</span></div>
    {items.length > 0 && <ul aria-label="Files to share">{items.map(item => <li key={item.id}>
      <span className="file">{item.name}{item.folder && '/'}</span> <span className="muted">{detail(item)}</span>
      <button type="button" className="small" aria-label={`Remove ${item.name}`} onClick={() => void boxes.remove(id, item.id)}>Remove</button></li>)}</ul>}
    {items.length > 0 && note && <p className="muted">{note}</p>}
    {leftOut && <p className="muted">{leftOut}</p>}
    {problem && <p className="failing" role="alert">{problem}</p>}
  </section>;
}
