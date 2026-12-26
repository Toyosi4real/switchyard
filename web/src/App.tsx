import { useEffect, useMemo, useState } from 'react';
import type { Project, Task } from '../../shared/types.ts';
import { api, useAppState, useLoaded, type AppState } from './api.ts';
import { NewTaskDialog, ProjectDialog } from './Dialogs.tsx';
import { Signal, money } from './parts.tsx';
import { TaskView } from './TaskView.tsx';

const GROUPS: { title: string; has: Task['status'][] }[] = [
  { title: 'Needs you', has: ['review', 'failed', 'interrupted'] },
  { title: 'Working', has: ['running', 'checking', 'merging'] },
  { title: 'Waiting', has: ['queued'] },
  { title: 'Finished', has: ['merged', 'cancelled', 'discarded'] },
];

export function App() {
  const { state, connected, failed } = useAppState();
  if (failed) return <main className="blank"><h1>Cannot connect</h1><p>{failed}</p></main>;
  if (!state) return <main className="blank" aria-busy="true" />;
  return (
    <>
      {!connected && <p className="banner" role="status">Connection lost. Agents keep working while Switchyard runs. Reconnecting...</p>}
      {state.projects.length === 0 ? <Welcome state={state} /> : <Workspace state={state} />}
    </>
  );
}

function Welcome({ state }: { state: AppState }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sample = async () => {
    setBusy(true);
    try { await api.addSample(); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <main className="blank">
      <Mark />
      <h1>Several agents, one codebase</h1>
      <p>Give each agent a task. Every one works in its own copy of your project, and nothing reaches your branch until you approve it.</p>
      <div className="row">
        <button className="primary" onClick={() => setOpen(true)}>Open a project</button>
        <button onClick={sample} disabled={busy}>{busy ? 'Setting up...' : 'Try the sample project'}</button>
      </div>
      <p className="quiet">The sample uses a scripted demo agent, so it is free and works offline.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {!state.claudeVersion && <p className="quiet">Claude Code was not found on this computer. Install it to run real agents.</p>}
      {open && <ProjectDialog onClose={() => setOpen(false)} onAdded={() => setOpen(false)} />}
    </main>
  );
}

function Workspace({ state }: { state: AppState }) {
  const [projectId, setProjectId] = useState(state.projects.at(-1)!.id);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'task' | 'project' | null>(null);
  const [error, setError] = useState('');
  const project = state.projects.find((p) => p.id === projectId) ?? state.projects[0]!;
  const tasks = useMemo(() => state.tasks.filter((t) => t.projectId === project.id), [state.tasks, project.id]);
  const selected = tasks.find((t) => t.id === taskId) ?? null;

  const reviewKey = tasks.filter((t) => t.status === 'review').map((t) => t.head).join();
  const { data: clashes } = useLoaded(`${project.id}:${reviewKey}`, () => api.clashes(project.id));

  const waiting = tasks.filter((t) => GROUPS[0]!.has.includes(t.status)).length;
  useEffect(() => { document.title = waiting ? `(${waiting}) Switchyard` : 'Switchyard'; }, [waiting]);

  const choose = (p: Project) => { setProjectId(p.id); setTaskId(null); setDialog(null); };
  const parallel = (n: number) => api.setParallel(n).then(() => setError(''), (e: Error) => setError(e.message));
  const active = state.tasks.filter((t) => t.status === 'running' || t.status === 'checking').length;

  return (
    <div className={selected ? 'app has-selection' : 'app'}>
      <header className="top">
        <Mark />
        <label className="project"><span className="sr">Project</span>
          <select value={project.id} onChange={(e) => (e.target.value === '+' ? setDialog('project') : choose(state.projects.find((p) => p.id === e.target.value)!))}>
            {state.projects.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.target})</option>)}
            <option value="+">Open another project...</option>
          </select>
        </label>
        <div className="stepper" role="group" aria-label="Agents at once">
          <button aria-label="Fewer agents at once" disabled={state.settings.maxParallel <= 1} onClick={() => parallel(state.settings.maxParallel - 1)}>−</button>
          <span aria-live="polite"><strong>{active}</strong> of {state.settings.maxParallel} agents busy</span>
          <button aria-label="More agents at once" disabled={state.settings.maxParallel >= 12} onClick={() => parallel(state.settings.maxParallel + 1)}>+</button>
        </div>
        <button className="primary" onClick={() => setDialog('task')}>New task</button>
      </header>
      {error && <p className="banner" role="alert">{error}</p>}

      <nav className="list" aria-label="Tasks">
        {tasks.length === 0 && <p className="empty">No tasks yet. Add one and an agent starts on it right away.</p>}
        {GROUPS.map(({ title, has }) => {
          const group = tasks.filter((t) => has.includes(t.status));
          if (title === 'Finished') group.reverse();
          return group.length > 0 && (
            <section key={title}>
              <h2>{title} <span>{group.length}</span></h2>
              <ul>{group.map((t) => (
                <li key={t.id}>
                  <button className="task" aria-current={t.id === taskId ? 'true' : undefined} onClick={() => setTaskId(t.id)}>
                    <Signal status={t.status} failedCheck={t.checkResult?.ok === false} />
                    <span className="task-title">{t.title}</span>
                    <TaskLine task={t} latest={state.live.findLast((a) => a.taskId === t.id)} clashing={clashes?.filter((c) => c.a === t.id || c.b === t.id).length ?? 0} />
                  </button>
                </li>
              ))}</ul>
            </section>
          );
        })}
      </nav>

      {selected
        ? <TaskView key={selected.id} task={selected} project={project} tasks={tasks} live={state.live} clashes={(clashes ?? []).filter((c) => c.a === selected.id || c.b === selected.id)} sandboxed={state.sandboxed} onBack={() => setTaskId(null)} onSelect={setTaskId} />
        : <main className="detail none"><p>{tasks.length ? 'Choose a task to see its progress and changes.' : 'Changes will appear here for you to review.'}</p></main>}

      {dialog === 'task' && <NewTaskDialog project={project} claude={state.claudeVersion !== null} previous={tasks.filter((t) => t.agent === 'claude').at(-1)} onClose={() => setDialog(null)} onAdded={(t) => { setDialog(null); setTaskId(t.id); }} />}
      {dialog === 'project' && <ProjectDialog onClose={() => setDialog(null)} onAdded={choose} />}
    </div>
  );
}

function TaskLine({ task, latest, clashing }: { task: Task; latest?: { tool?: string; file?: string; text: string }; clashing: number }) {
  let text: string;
  if (task.status === 'running') text = latest?.tool ? `${latest.tool} ${latest.file ?? latest.text}` : 'Thinking';
  else if (task.status === 'checking') text = `Running ${task.check}`;
  else if (task.status === 'review') text = clashing ? `Ready, clashes with ${clashing} other${clashing > 1 ? 's' : ''}` : task.checkResult?.ok === false ? 'Ready, but the check failed' : 'Ready for review';
  else if (task.status === 'merging') text = 'Merging';
  else if (task.status === 'queued') text = 'Waiting for a free agent';
  else if (task.status === 'merged') text = task.costUsd > 0 ? `Merged, ${money(task.costUsd)}` : 'Merged';
  else text = task.note || { failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Stopped', discarded: 'Discarded' }[task.status];
  return <span className="task-line">{text}</span>;
}

const Mark = () => (
  <svg className="mark" viewBox="0 0 24 24" aria-label="Switchyard" role="img" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M2 17h20M6 17c5 0 5-10 10-10h5" /></svg>
);
