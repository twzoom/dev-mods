import { useEffect, useRef, useState } from 'react';
import { filterCommands, laterTitle, type Command } from './commands';

export function Palette({ commands, onClose }: { commands: Command[]; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const found = filterCommands(commands, query);
  const enabled = found.filter(command => !command.disabled);
  const current = enabled[Math.min(active, enabled.length - 1)];

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => opener?.focus();
  }, []);
  useEffect(() => {
    document.getElementById(`option-${current?.id}`)?.scrollIntoView({ block: 'nearest' });
  }, [current?.id]);

  function run(command: Command) {
    if (command.disabled) return;
    onClose();
    command.run();
  }

  return <div className="backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
      <input ref={input} type="text" value={query} placeholder="Search or run a command" aria-label="Search or run a command"
        role="combobox" aria-expanded="true" aria-controls="commands"
        aria-activedescendant={current && `option-${current.id}`}
        onChange={event => { setQuery(event.target.value); setActive(0); }}
        onKeyDown={event => {
          if (event.key === 'Enter' && current) run(current);
          const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
          if (step && enabled.length) setActive((enabled.indexOf(current) + step + enabled.length) % enabled.length);
          // The input is the dialog's only focusable element, so Tab stays on it.
          if (step || event.key === 'Tab' || event.key === 'Enter') event.preventDefault();
        }} />
      <div id="commands" role="listbox" aria-label="Commands">
        {(['Screens', 'Repos', 'Actions'] as const).map(group => {
          const items = found.filter(command => command.group === group);
          return items.length > 0 && <div key={group} role="group" aria-label={group}>
            <h2 aria-hidden="true">{group}</h2>
            {items.map(command => <div key={command.id} id={`option-${command.id}`} role="option"
              aria-selected={command === current} aria-disabled={command.disabled || undefined}
              title={command.disabled ? laterTitle : undefined}
              onMouseDown={event => event.preventDefault()} onClick={() => run(command)}>
              <span>{command.label}</span>
              {command.key && <kbd>{command.key}</kbd>}
            </div>)}
          </div>;
        })}
        {found.length === 0 && <p className="empty">Nothing matches.</p>}
      </div>
    </div>
  </div>;
}
