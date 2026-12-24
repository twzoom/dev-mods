import type { ReactNode } from 'react';
import type { Budgets } from './state';

export type Status = { updated?: number; now: number; error: string; budgets?: Budgets; pauses?: Record<string, number> };

/** Where the server starts to slow its GitHub reads. */
const LOW = 0.2;

/** Every screen's header: title, when it last refreshed, the last error and a GitHub limit that is running out. */
export function Header({ crumb, title, totals, note, status, children }: {
  crumb?: ReactNode; title: string; totals?: ReactNode; note?: string; status: Status; children?: ReactNode;
}) {
  const age = status.updated === undefined ? undefined
    : `updated ${Math.max(0, Math.floor((status.now - status.updated) / 1000))} s ago`;
  const low = Object.entries(status.budgets ?? {}).flatMap(([host, resources]) => Object.entries(resources)
    .filter(([, quota]) => quota.remaining < quota.limit * LOW)
    .map(([name, quota]) => `${host} · ${name}: ${quota.remaining.toLocaleString()} / ${quota.limit.toLocaleString()} calls left`));
  return <header className="header">
    <div>
      {crumb && <span className="crumb">{crumb}</span>}
      <h1>{title}</h1>
      <p>{totals}{totals && ' · '}{age ?? 'not updated yet'}</p>
      {low.map(line => <p key={line} className="budget running">{line}</p>)}
      {Object.entries(status.pauses ?? {}).filter(([, until]) => until > status.now).map(([host, until]) =>
        <p key={host} className="budget running" role="status">{host} · GitHub limit reached, resumes at {new Date(until).toLocaleTimeString()}</p>)}
      {note && <p role="status">{note}</p>}
      {status.error && <p className="error" role="alert">{status.error}</p>}
    </div>
    {children && <div className="actions">{children}</div>}
  </header>;
}
