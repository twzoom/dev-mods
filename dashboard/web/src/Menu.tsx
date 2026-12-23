import type { ReactNode } from 'react';

/** The less common actions of a row. Closes on a choice, on Esc and when focus leaves it. */
export function Menu({ label, children }: { label: string; children: ReactNode }) {
  return <details className="menu"
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !event.currentTarget.open) return;
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector('summary')?.focus();
    }}
    onClick={event => { if ((event.target as Element).closest('button')) event.currentTarget.open = false; }}>
    <summary aria-label={label} title="More actions">⋯</summary>
    {/* Browsers that do not focus a clicked button would otherwise close the menu before its click. */}
    <div className="menu-items" onMouseDown={event => event.preventDefault()}>{children}</div>
  </details>;
}
