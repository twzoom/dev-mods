import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { subscribe, type State } from './state';
import './style.css';

function App() {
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

  return <main>
    <header><h1>dev-mods</h1>{state?.sample && <span>Sample data</span>}</header>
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

createRoot(document.getElementById('root')!).render(<App />);

