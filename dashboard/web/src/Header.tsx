import { useContext, type ReactNode } from 'react';
import { follow } from './follow';
import { Icon } from './icons';
import { ViewContext } from './phone';
import type { Budgets } from './state';

export type Status = { updated?: number; now: number; error: string; budgets?: Budgets; pauses?: Record<string, number> };

/** Where the server starts to slow its GitHub reads. */
const LOW = 0.2;

/** The way back on a phone, whose home-screen app has no button for it. `address` is where it leads when this is the first screen. */
export function Back({ address, label }: { address: string; label: string }) {
  const { onBack } = useContext(ViewContext);
  return <a className="back" href={address} aria-label={label} onClick={event => follow(event, address, onBack)}>‹</a>;
}

/** Every screen's header: title, when it last refreshed, the last error and a GitHub limit that is running out. */
export function Header({ crumb, title, totals, note, status, back, phone, children }: {
  crumb?: ReactNode; title: string; totals?: ReactNode; note?: string; status: Status; children?: ReactNode;
  /** On a phone: where ‹ leads, and what stands beside the title instead of `children`. */
  back?: { address: string; label: string }; phone?: ReactNode;
}) {
  const { narrow, onSearch } = useContext(ViewContext);
  const age = status.updated === undefined ? undefined
    : `updated ${Math.max(0, Math.floor((status.now - status.updated) / 1000))} s ago`;
  const low = Object.entries(status.budgets ?? {}).flatMap(([host, resources]) => Object.entries(resources)
    .filter(([, quota]) => quota.remaining < quota.limit * LOW)
    .map(([name, quota]) => `${host} · ${name}: ${quota.remaining.toLocaleString()} / ${quota.limit.toLocaleString()} calls left`));
  return <header className="header">
    <div>
      {crumb && !(narrow && back) && <span className="crumb">{crumb}</span>}
      {narrow ? <div className="title-row">
        {back && <Back {...back} />}
        <h1>{title}</h1>
        <button type="button" className="icon" aria-label="Search or run" onClick={onSearch}><Icon name="search" /></button>
        {phone}
      </div> : <h1>{title}</h1>}
      <p>{totals}{totals && ' · '}{age ?? 'not updated yet'}</p>
      {low.map(line => <p key={line} className="budget running">{line}</p>)}
      {Object.entries(status.pauses ?? {}).filter(([, until]) => until > status.now).map(([host, until]) =>
        <p key={host} className="budget running" role="status">{host} · GitHub limit reached, resumes at {new Date(until).toLocaleTimeString()}</p>)}
      {note && <p role="status">{note}</p>}
      {status.error && <p className="error" role="alert">{status.error}</p>}
    </div>
    {children && !(narrow && phone) && <div className="actions">{children}</div>}
  </header>;
}
