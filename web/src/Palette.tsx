import { useState, type KeyboardEvent } from 'react';
import type { Project, Task } from '../../shared/types.ts';
import { nameOf } from './names.ts';
import { Dialog, Icon, Signal, stateOf, type IconName } from './parts.tsx';

export interface Command { name: string; icon: IconName; run(): void }

/** Jump to any task of any project, or start anything, from the keyboard. */
export function Palette({ tasks, projects, project, commands, onSelect, onClose }: { tasks: Task[]; projects: Project[]; /** The one that is open. Its tasks come first. */ project: Project; commands: Command[]; onSelect(task: Task): void; onClose(): void }) {
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const has = (text: string): boolean => query.toLowerCase().split(/\s+/).every((w) => text.toLowerCase().includes(w));
  const home = (t: Task): string => { const p = projects.find((x) => x.id === t.projectId); return !p || p.id === project.id ? '' : nameOf(p, projects); };
  const found = tasks.filter((t) => has(`${t.title} ${stateOf(t)} ${home(t)}`)).reverse();
  const rows = [
    ...commands.filter((c) => has(c.name)).map((c) => ({ key: c.name, icon: <Icon name={c.icon} />, name: c.name, hint: '', run: c.run })),
    ...[...found.filter((t) => !home(t)), ...found.filter(home)].slice(0, 30).map((t) => ({ key: t.id, icon: <Signal task={t} />, name: t.title, hint: [home(t), stateOf(t)].filter(Boolean).join(', '), run: () => onSelect(t) })),
  ];
  const run = (i: number): void => { const row = rows[i]; if (row) { onClose(); row.run(); } };
  const keys = (e: KeyboardEvent): void => {
    if (e.key === 'Enter') { e.preventDefault(); run(at); }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const next = Math.max(0, Math.min(rows.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)));
    setAt(next);
    document.getElementById(`cmd-${next}`)?.scrollIntoView({ block: 'nearest' });
  };
  return (
    <Dialog title="Search" className="palette" onClose={onClose}>
      <div className="search"><Icon name="search" /><input role="combobox" aria-expanded="true" aria-controls="cmds" aria-activedescendant={rows.length ? `cmd-${at}` : undefined} aria-label="Search tasks and commands" placeholder="Search tasks and commands" value={query} onChange={(e) => { setQuery(e.target.value); setAt(0); }} onKeyDown={keys} /><kbd>esc</kbd></div>
      <ul id="cmds" role="listbox" aria-label="Results">{rows.map((r, i) => <li key={r.key} id={`cmd-${i}`} role="option" aria-selected={i === at} onMouseMove={() => setAt(i)} onClick={() => run(i)}>{r.icon}<span className="title">{r.name}</span><small>{r.hint}</small></li>)}</ul>
      {rows.length === 0 && <p className="quiet pad">Nothing matches "{query}".</p>}
    </Dialog>
  );
}
