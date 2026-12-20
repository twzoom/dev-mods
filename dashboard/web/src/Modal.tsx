import type { ReactNode } from 'react';

/** A modal dialog, wide unless `narrow`, which keeps focus inside and reports Esc as `cancel`. */
export function Modal({ label, narrow, className = '', onCancel, children }: {
  label: string; narrow?: boolean; className?: string; onCancel: () => void; children: ReactNode;
}) {
  return <dialog className={`confirm ${narrow ? '' : 'wide'} ${className}`.trim()} aria-label={label}
    ref={node => { if (node && !node.open) node.showModal(); }}
    // A confirmation inside this dialog cancels itself; its event must not close this one too.
    onCancel={event => { if (event.target === event.currentTarget) { event.preventDefault(); onCancel(); } }}>
    <h2>{label}</h2>
    {children}
  </dialog>;
}
