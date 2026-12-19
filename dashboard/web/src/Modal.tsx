import type { ReactNode } from 'react';

/** A wide modal dialog, which keeps focus inside and reports Esc as `cancel`. */
export function Modal({ label, onCancel, children }: { label: string; onCancel: () => void; children: ReactNode }) {
  return <dialog className="confirm wide" aria-label={label}
    ref={node => { if (node && !node.open) node.showModal(); }}
    // A confirmation inside this dialog cancels itself; its event must not close this one too.
    onCancel={event => { if (event.target === event.currentTarget) { event.preventDefault(); onCancel(); } }}>
    <h2>{label}</h2>
    {children}
  </dialog>;
}
