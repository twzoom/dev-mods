import type { Repo } from './state';

/** How the repo is set up, with each difference from the py-flow templates marked. */
export function SetupPane({ repo, onClose }: { repo: Repo; onClose: () => void }) {
  const { setup, setupError } = repo;
  const count = setup?.differences;
  return <aside className="pane" aria-label="Setup">
    <div className="section-head">
      <h2 className="pane-title">Setup</h2>
      <button type="button" className="small" onClick={onClose}>Close <kbd>Esc</kbd></button>
    </div>
    {setup ? <>
      <p className="pane-sub">{setup.branch} @ {setup.revision.slice(0, 7)} · {count
        ? <span className="failing">{count} {count === 1 ? 'differs' : 'differ'} from py-flow</span>
        : <span className="passing">✓ matches py-flow</span>}</p>
      {setupError && <p className="pane-sub failing" role="alert">Last read failed: {setupError}; showing the one before</p>}
      {setup.sections.map(section => <section className="section" key={section.title}>
        <div className="section-head"><h2>{section.title}</h2></div>
        <ul className="rows">{section.items.map((item, index) => <li key={index}>
          <div><span className="muted">{item.label}</span><span>{item.value}</span></div>
          {item.details?.map((line, at) => <div className="details secondary" key={at}>{line}</div>)}
          {item.differs && <div className="details failing">✗ differs from py-flow: {item.differs}</div>}
        </li>)}</ul>
      </section>)}
    </> : <>
      <p className="pane-sub">{setupError ? 'Last read failed' : 'Not read yet'}</p>
      <p className={setupError ? 'empty failing' : 'empty'}>{setupError ? `Setup unavailable: ${setupError}` : 'Reading the setup…'}</p>
    </>}
  </aside>;
}
