export type Repo = { folder: string; host: string; owner: string; name: string };
export type HomeView = 'list' | 'solar';
export type Budgets = Record<string, Record<string, { remaining: number; limit: number; reset: number }>>;
export type State = { sample: boolean; repos: Repo[]; updated: number; error: string; homeView: HomeView; budgets?: Budgets };

export async function streamStates(
  response: Response,
  onState: (state: State) => void,
) {
  if (!response.ok || !response.body) throw new Error('Could not connect to updates');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let end: number;
      while ((end = pending.indexOf('\n\n')) >= 0) {
        const event = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (event.startsWith('data: ')) onState(JSON.parse(event.slice(6)));
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function subscribe(
  token: string,
  signal: AbortSignal,
  onState: (state: State) => void,
  onError: (message: string) => void,
) {
  const options = { signal, headers: { 'X-Dashboard-Token': token } };
  let loaded = false;
  while (!signal.aborted) {
    try {
      if (!loaded) {
        const response = await fetch('/api/state', options);
        if (!response.ok) throw new Error('Could not load repositories');
        onState(await response.json());
        loaded = true;
      }
      await streamStates(await fetch('/api/events', options), onState);
    } catch (error) {
      if (!signal.aborted) onError(loaded ? 'Disconnected from dashboard. Reconnecting…' : (error as Error).message);
    }
    if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1500));
  }
}

export async function setHomeView(token: string, view: HomeView) {
  const response = await fetch('/api/home-view', {
    method: 'POST',
    headers: { 'X-Dashboard-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ view }),
  });
  if (!response.ok) throw new Error('Could not save the home view');
}
