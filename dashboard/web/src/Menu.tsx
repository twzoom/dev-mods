import { useContext, type ReactNode } from 'react';
import { ViewContext } from './phone';

/** The less common actions of a row or a screen. Closes on a choice, on Esc and when focus leaves it. On a phone it opens from the bottom, headed by `title`. */
export function Menu({ label, title, children }: { label: string; title?: ReactNode; children: ReactNode }) {
  const { narrow } = useContext(ViewContext);
  return <details className="menu"
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !event.currentTarget.open) return;
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector('summary')?.focus();
    }}
    onClick={event => { if ((event.target as Element).closest('button, a')) event.currentTarget.open = false; }}>
    <summary aria-label={label} title="More actions">⋯</summary>
    {/* Browsers that do not focus a clicked button would otherwise close the menu before its click. */}
    <div className="menu-items" onMouseDown={event => event.preventDefault()}>
      {narrow && title && <p className="menu-title">{title}</p>}
      {children}
      {narrow && <button type="button" className="cancel">Cancel</button>}
    </div>
  </details>;
}
