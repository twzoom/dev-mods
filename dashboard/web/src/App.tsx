import { useEffect, useState } from 'react';
import { subscribe, type State } from './state';

export function Dashboard({ state, error }: { state?: State; error: string }) {
  return <main>
    <header><h1>dev-mods</h1>{state?.sample && <span>Sample data</span>}
      {state && Object.entries(state.budgets ?? {}).map(([host, resources]) =>
        <span key={host}>{host} · {Object.entries(resources).map(([name, quota]) =>
          `${name}: ${quota.remaining.toLocaleString()} / ${quota.limit.toLocaleString()}`).join(' · ')} calls left</span>)}
    </header>
    <h2>Repositories</h2>
    {error && <p role="alert">{error}</p>}
    {!state && !error && <p>Loading repositories…</p>}
    {state && (state.repos.length === 0 ? <p>No repositories found.</p> :
      <ul>{state.repos.map(repo => <li key={repo.folder}>
        <strong>{repo.folder}</strong>
        <span>{repo.host}/{repo.owner}/{repo.name}</span>
      </li>)}</ul>)}
  </main>;
}

export function App() {
  const [state, setState] = useState<State>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void subscribe(location.hash.slice(1), controller.signal, next => {
      setState(next);
      setError('');
    }, setError);
    return () => controller.abort();
  }, []);
  return <Dashboard state={state} error={error} />;
}
