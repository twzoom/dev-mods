import type { ReactNode } from 'react';
import type { Budgets } from './state';

export type Status = { updated?: number; now: number; error: string; budgets?: Budgets; pauses?: Record<string, number> };

/** Every screen's header: title, when it last refreshed and the last error. */
export function Header({ title, totals, note, status, children }: {
  title: string; totals?: string; note?: string; status: Status; children?: ReactNode;
}) {
  const age = status.updated === undefined ? undefined
    : `updated ${Math.max(0, Math.floor((status.now - status.updated) / 1000))} s ago`;
  return <header className="header">
    <div>
      <h1>{title}</h1>
      <p>{[totals, age ?? 'not updated yet'].filter(Boolean).join(' · ')}</p>
      {Object.entries(status.budgets ?? {}).map(([host, resources]) => <p className="budget" key={host}>
        {host} · {Object.keys(resources).length ? Object.entries(resources).map(([name, quota]) =>
          `${name}: ${quota.remaining.toLocaleString()} / ${quota.limit.toLocaleString()}`).join(' · ') + ' calls left' : 'calls left unknown'}
      </p>)}
      {Object.entries(status.pauses ?? {}).filter(([, until]) => until > status.now).map(([host, until]) =>
        <p key={host} className="budget" role="status">{host} · GitHub limit reached, resumes at {new Date(until).toLocaleTimeString()}</p>)}
      {note && <p role="status">{note}</p>}
      {status.error && <p className="error" role="alert">{status.error}</p>}
    </div>
    {children && <div className="actions">{children}</div>}
  </header>;
}
