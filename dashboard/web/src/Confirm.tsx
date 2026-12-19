export function Confirm({ question, answer, onAnswer }: {
  question: string; answer: string; onAnswer: (confirmed: boolean) => void;
}) {
  // A modal dialog keeps focus inside and reports Esc as `cancel`.
  return <dialog className="confirm" role="alertdialog" aria-label={question}
    ref={node => { if (node && !node.open) node.showModal(); }}
    onCancel={event => { event.preventDefault(); onAnswer(false); }}>
    <p>{question}</p>
    <div className="actions">
      <button type="button" autoFocus onClick={() => onAnswer(false)}>Cancel</button>
      <button type="button" className="primary" onClick={() => onAnswer(true)}>{answer}</button>
    </div>
  </dialog>;
}
