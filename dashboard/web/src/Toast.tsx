import { useEffect, useState } from 'react';

/** What the last action did, in view wherever the page is scrolled. A failure stays until it is closed. */
export function Toast({ note = '', failure = '' }: { note?: string; failure?: string }) {
  const text = failure || note;
  const [closed, setClosed] = useState(false);
  useEffect(() => {
    setClosed(false);
    // A note that ends in … names work that still runs.
    if (!text || failure || text.endsWith('…')) return;
    const timer = setTimeout(() => setClosed(true), 8000);
    return () => clearTimeout(timer);
  }, [text, failure]);
  if (!text || closed) return null;
  return <div className={failure ? 'toast failing' : 'toast'}>
    <p role={failure ? 'alert' : 'status'}>{text}</p>
    <button type="button" className="small" onClick={() => setClosed(true)}>Close</button>
  </div>;
}
