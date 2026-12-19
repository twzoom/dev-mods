/** Asks which model to start with. The answer is the choice's index, or nothing. */
export function Choose({ question, choices, onAnswer }: {
  question: string; choices: { model: string; effort: string }[]; onAnswer: (choice?: number) => void;
}) {
  return <dialog className="confirm" role="alertdialog" aria-label={question}
    ref={node => { if (node && !node.open) node.showModal(); }}
    onCancel={event => { event.preventDefault(); onAnswer(); }}>
    <p>{question}</p>
    <div className="actions">
      <button type="button" autoFocus onClick={() => onAnswer()}>Cancel</button>
      {choices.map(({ model, effort }, index) => <button key={`${model} ${effort}`} type="button" onClick={() => onAnswer(index)}>
        {model} / {effort} · tokens</button>)}
    </div>
  </dialog>;
}
