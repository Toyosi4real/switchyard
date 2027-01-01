import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { canBoard, isActive, isConflicted, type Action, type Clash, type Project, type Task } from '../../shared/types.ts';
import { api, useAppState, useLoaded, useRoute, type AppState } from './api.ts';
import { NewTaskDialog, ProjectDialog, ProjectSettingsDialog, RemoveProjectDialog } from './Dialogs.tsx';
import { folderOf, nameOf } from './names.ts';
import { notify, setNotices, useNews, wantsNotices } from './news.ts';
import { Overview } from './Overview.tsx';
import { Palette } from './Palette.tsx';
import { Icon, Mark, Signal, money, plural } from './parts.tsx';
import { TaskView } from './TaskView.tsx';

const DISMISSED = 'switchyard.train.dismissed';
/** How many finished tasks the list shows until it is asked for the rest. The search finds them all. */
const RECENT = 8;
const GROUPS: { title: string; has: Task['status'][] }[] = [
  { title: 'Needs you', has: ['review', 'failed', 'interrupted'] },
  { title: 'Working', has: ['running', 'checking', 'merging'] },
  { title: 'Waiting', has: ['queued'] },
  { title: 'Finished', has: ['merged', 'cancelled', 'discarded'] },
];

export function App() {
  const { state, connected, failed } = useAppState();
  if (failed) return <main className="blank"><h1>Cannot connect</h1><p>{failed}</p><p className="quiet" role="status">Trying again every few seconds</p></main>;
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
    <main className="welcome">
      <div className="pitch">
        <Mark />
        <h1>Several agents.<br />One codebase.</h1>
        <p>Give each agent a task. Every one works in its own copy of your project, and nothing reaches your branch until you approve it.</p>
        <div className="row">
          <button className="primary large" onClick={() => setOpen(true)}><Icon name="folder" />Open a project</button>
          <button className="large" onClick={sample} disabled={busy}>{busy ? 'Setting up...' : 'Try the sample project'}</button>
        </div>
        <p className="quiet">The sample uses a scripted demo agent, so it is free and works offline.</p>
        {error && <p className="error" role="alert">{error}</p>}
        {!state.claudeVersion && <p className="quiet">Claude Code was not found on this computer. Install it to run real agents.</p>}
      </div>
      <Tracks />
      {open && <ProjectDialog onClose={() => setOpen(false)} onAdded={() => setOpen(false)} />}
    </main>
  );
}

/** The idea of the product in one picture: work leaves the main line, and comes back to it. */
const Tracks = () => (
  <svg className="tracks" viewBox="0 0 600 900" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <path className="mainline" d="M300 -10V910" />
    {['M300 90C300 200 440 190 440 300V470C440 590 300 580 300 700', 'M300 190C300 300 160 290 160 400V560C160 680 300 670 300 790', 'M300 30C300 180 530 170 530 330V620', 'M300 330C300 430 70 420 70 540V910'].map((d, i) => <g key={d} className={`t${i}`}><path className="rail" d={d} /><path className="flow" d={d} /></g>)}
    {[[300, 90], [300, 190], [300, 330], [300, 700], [300, 790]].map(([x, y]) => <circle key={y} cx={x} cy={y} r="9" />)}
    <circle className="t2" cx="530" cy="620" r="11" />
  </svg>
);

function Workspace({ state }: { state: AppState }) {
  const route = useRoute();
  const [dialog, setDialog] = useState<'task' | 'project' | 'settings' | 'remove' | 'search' | null>(null);
  /** The task whose instructions the next one starts from. */
  const [copy, setCopy] = useState<Task | null>(null);
  const [error, setError] = useState('');
  const [said, setSaid] = useState('');
  const [allShown, setAllShown] = useState(false);
  const [notices, setNoticesOn] = useState(wantsNotices);
  const toggleNotices = () => { setNotices(!notices).then(() => { setNoticesOn(!notices); setError(''); }, (e: Error) => setError(e.message)); };
  useNews(state, (news) => {
    setSaid(news.map((n) => `${n.title}: ${n.text}`).join('. '));
    notify(news, (n) => { setDialog(null); route.go(n.projectId, n.taskId); });
  });
  const project = state.projects.find((p) => route.project !== '' && p.id.startsWith(route.project)) ?? state.projects.at(-1)!;
  const tasks = useMemo(() => state.tasks.filter((t) => t.projectId === project.id), [state.tasks, project.id]);
  const selected = tasks.find((t) => route.task !== '' && t.id.startsWith(route.task)) ?? null;
  const taskId = selected?.id ?? null;
  const setTaskId = (id: string | null): void => route.go(project.id, id);

  // The branch can also move outside Switchyard, by a commit or a pull in the terminal. Coming back from there asks again.
  const [visits, setVisits] = useState(0);
  useEffect(() => {
    const visit = (): void => setVisits((n) => n + 1);
    addEventListener('focus', visit);
    return () => removeEventListener('focus', visit);
  }, []);
  const inReview = tasks.filter((t) => t.status === 'review');
  const { data: found } = useLoaded(`${project.id}:${inReview.map((t) => t.head).join()}:${visits}`, () => api.clashes(project.id));
  // The last answer stands until the next one is here, for the pairs it is still about, so that the marks do not blink.
  const predicted = useRef<{ project: string; clashes: Clash[] }>(undefined);
  if (found) predicted.current = { project: project.id, clashes: found };
  const clashes = predicted.current?.project === project.id ? predicted.current.clashes.filter((c) => [c.a, c.b].every((id) => inReview.some((t) => t.id === id))) : null;

  // Approvals for the next train of every project. Each is for the version that was looked at: once the agent has changed its work, it has to be approved again.
  const [approved, setApproved] = useState<Record<string, string>>({});
  // Every project has a latest train of its own, so one remembered id would bring another project's panel back.
  const [dismissed, setDismissed] = useState<string[]>(() => (localStorage.getItem(DISMISSED) ?? '').split(',').filter(Boolean));
  const train = state.trains.findLast((t) => t.projectId === project.id) ?? null;
  const running = train?.status === 'running';
  const ready = tasks.filter(canBoard);
  const boarded = running ? [] : ready.filter((t) => approved[t.id] === t.head).map((t) => t.id);
  /** Exactly these of this project's changes are approved. */
  const board = (ids: string[]): void => setApproved((all) => ({ ...all, ...Object.fromEntries(tasks.map((t) => [t.id, ids.includes(t.id) ? t.head : ''])) }));
  const dismiss = () => { if (train) { const next = [...dismissed.filter((id) => id !== train.id), train.id].slice(-50); localStorage.setItem(DISMISSED, next.join()); setDismissed(next); } };
  const showTrain = () => { setTaskId(null); setTimeout(() => document.getElementById('train')?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 60); };
  const startTrain = () => { showTrain(); api.startTrain(project.id, boarded).then(() => { board([]); setError(''); }, (e: Error) => setError(e.message)); };

  const needsYou = (id: string): number => state.tasks.filter((t) => t.projectId === id && GROUPS[0]!.has.includes(t.status)).length;
  const elsewhere = state.projects.filter((p) => p.id !== project.id && needsYou(p.id) > 0);
  const waiting = state.projects.reduce((n, p) => n + needsYou(p.id), 0);
  useEffect(() => { document.title = waiting ? `(${waiting}) Switchyard` : 'Switchyard'; }, [waiting]);

  const choose = (p: Project) => { route.go(p.id, null); setDialog(null); };
  const addSample = () => { setDialog(null); api.addSample().then((p) => { choose(p); setError(''); }, (e: Error) => setError(e.message)); };
  const parallel = (n: number) => api.setParallel(n).then(() => setError(''), (e: Error) => setError(e.message));
  const active = state.tasks.filter((t) => t.status === 'running' || t.status === 'checking').length;

  // Before the page is painted, so that no key pressed on a page that can be seen goes nowhere.
  useLayoutEffect(() => {
    const open = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setDialog((d) => (d === 'search' ? null : d ?? 'search')); } };
    addEventListener('keydown', open);
    return () => removeEventListener('keydown', open);
  }, []);

  /** One after the other, so that the first problem is told and not buried under the rest. */
  const each = async (some: Task[], action: Action): Promise<void> => {
    try { for (const t of some) await api.act(t.id, action); setError(''); } catch (e) { setError((e as Error).message); }
  };
  // Those that wait go first, or each agent that stops would let the next one start.
  const stoppable = [...tasks.filter((t) => t.status === 'queued'), ...tasks.filter((t) => isActive(t.status))];

  const { maxParallel } = state.settings;
  return (
    <div className={selected ? 'app has-selection' : 'app'}>
      <p className="sr" role="status" id="news">{said}</p>
      <aside>
        <div className="brand"><Mark /><strong>Switchyard</strong><button className="icon-button" aria-label="Notify me when work needs me" title={notices ? 'You are told when work needs you while you are in another window' : 'Get a notification when work needs you while you are in another window'} aria-pressed={notices} onClick={toggleNotices}><Icon name={notices ? 'bell' : 'silent'} /></button><button className="icon-button" aria-label="New task" onClick={() => setDialog('task')}><Icon name="plus" /></button></div>
        <label className="project"><span className="sr">Project</span>
          <select value={project.id} onChange={(e) => (e.target.value === '+' ? setDialog('project') : e.target.value === '*' ? addSample() : e.target.value === '=' ? setDialog('settings') : e.target.value === '-' ? setDialog('remove') : choose(state.projects.find((p) => p.id === e.target.value)!))}>
            {state.projects.map((p) => <option key={p.id} value={p.id}>{folderOf(p, state.projects)} ({p.target})</option>)}
            <option value="+">Open another project...</option>
            <option value="*">Add the sample project...</option>
            <option value="=">Settings for this project...</option>
            <option value="-">Remove this project...</option>
          </select><Icon name="chevron" />
        </label>
        <button className="find" onClick={() => setDialog('search')}><Icon name="search" />Search<kbd>{navigator.platform.startsWith('Mac') ? '⌘K' : 'Ctrl K'}</kbd></button>

        <nav className="list" aria-label="Tasks">
          <button className="task home" aria-current={selected ? undefined : 'true'} onClick={() => setTaskId(null)}><Icon name="merge" /><span className="task-title">Overview</span></button>
          {elsewhere.length > 0 && (
            <section>
              <h2>Other projects</h2>
              <ul>{elsewhere.map((p) => <li key={p.id}><button className="task" onClick={() => choose(p)}><Icon name="folder" /><span className="task-title">{folderOf(p, state.projects)}</span><span className="task-line">{plural(needsYou(p.id), 'task')} in {p.target} {needsYou(p.id) === 1 ? 'needs' : 'need'} you</span></button></li>)}</ul>
            </section>
          )}
          {tasks.length === 0 && <p className="empty">No tasks yet. Add one and an agent starts on it right away.</p>}
          {GROUPS.map(({ title, has }) => {
            const group = tasks.filter((t) => has.includes(t.status));
            if (title === 'Finished') group.reverse().sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt));
            const hidden = title === 'Finished' && !allShown ? group.slice(RECENT).filter((t) => t.id !== taskId).length : 0;
            const listed = hidden ? group.filter((t, i) => i < RECENT || t.id === taskId) : group;
            return group.length > 0 && (
              <section key={title}>
                <h2>{title} <span>{group.length}</span></h2>
                <ul>{listed.map((t) => (
                  <li key={t.id}>
                    <button className="task" aria-current={t.id === taskId ? 'true' : undefined} onClick={() => setTaskId(t.id)}>
                      <Signal task={t} />
                      <span className="task-title">{t.title}</span>
                      <TaskLine task={t} latest={state.live.findLast((a) => a.taskId === t.id)} clashing={clashes?.filter((c) => c.a === t.id || c.b === t.id).length ?? 0} />
                    </button>
                  </li>
                ))}</ul>
                {hidden > 0 && <button className="more" onClick={() => setAllShown(true)}>Show {hidden} more</button>}
              </section>
            );
          })}
        </nav>

        <div className="capacity" role="group" aria-label="Agents at once">
          <p aria-live="polite"><strong>{active}</strong> of {maxParallel} agents busy</p>
          <button className="icon-button" aria-label="Fewer agents at once" disabled={maxParallel <= 1} onClick={() => parallel(maxParallel - 1)}><Icon name="minus" /></button>
          <button className="icon-button" aria-label="More agents at once" disabled={maxParallel >= 12} onClick={() => parallel(maxParallel + 1)}><Icon name="plus" /></button>
          <div className="slots" aria-hidden="true">{Array.from({ length: maxParallel }, (_, i) => <i key={i} className={i < active ? 'on' : ''} />)}</div>
          {error && <p className="error" role="alert">{error}</p>}
        </div>
      </aside>

      {selected
        ? <TaskView key={selected.id} task={selected} project={project} tasks={tasks} live={state.live} dropped={state.dropped} clashes={(clashes ?? []).filter((c) => c.a === selected.id || c.b === selected.id)} sandboxed={state.sandboxed} boarded={running ? null : boarded.includes(selected.id)} onBoard={(on) => board(on ? [...boarded, selected.id] : boarded.filter((id) => id !== selected.id))} onBack={() => setTaskId(null)} onSelect={setTaskId} onCopy={() => { setCopy(selected); setDialog('task'); }} />
        : <Overview project={project} tasks={tasks} live={state.live} clashes={clashes ?? []} train={train && !dismissed.includes(train.id) ? train : null} boarded={boarded} onBoard={board} onDismiss={dismiss} onContinue={(some) => void each(some, 'retry')} onSelect={setTaskId} onNew={() => setDialog('task')} />}

      {dialog === 'task' && <NewTaskDialog project={project} claude={state.claudeVersion !== null} previous={tasks.filter((t) => t.agent === 'claude').at(-1)} copy={copy} onClose={() => { setDialog(null); setCopy(null); }} onAdded={(t) => { setDialog(null); setCopy(null); setTaskId(t.id); }} />}
      {dialog === 'project' && <ProjectDialog onClose={() => setDialog(null)} onAdded={choose} />}
      {dialog === 'settings' && <ProjectSettingsDialog project={project} usual={state.checkMinutes} onClose={() => setDialog(null)} />}
      {dialog === 'remove' && <RemoveProjectDialog project={project} tasks={tasks} onClose={() => setDialog(null)} />}
      {dialog === 'search' && <Palette tasks={state.tasks} projects={state.projects} project={project} onSelect={(t) => route.go(t.projectId, t.id)} onClose={() => setDialog(null)} commands={[
        { name: 'New task', icon: 'plus', run: () => setDialog('task') },
        { name: 'Overview', icon: 'merge', run: () => setTaskId(null) },
        ...(boarded.length > 0 ? [{ name: `Start the merge train with ${boarded.length} approved`, icon: 'train' as const, run: startTrain }] : []),
        ...(!running && ready.length > boarded.length ? [{ name: `Approve all ${ready.length} ready changes for the merge train`, icon: 'done' as const, run: () => { board(ready.map((t) => t.id)); showTrain(); } }] : []),
        ...(running ? [{ name: 'Stop the merge train', icon: 'stop' as const, run: () => { showTrain(); api.stopTrain(train.id).then(() => setError(''), (e: Error) => setError(e.message)); } }] : []),
        ...(train || boarded.length > 0 ? [{ name: 'Show the merge train', icon: 'train' as const, run: showTrain }] : []),
        ...(stoppable.length > 1 ? [{ name: `Stop all ${stoppable.length} tasks that are working or waiting`, icon: 'stop' as const, run: () => void each(stoppable, 'cancel') }] : []),
        { name: notices ? 'Turn notifications off' : 'Notify me when work needs me', icon: notices ? 'silent' : 'bell', run: toggleNotices },
        { name: 'Open a project', icon: 'folder', run: () => setDialog('project') },
        { name: 'Add the sample project', icon: 'folder', run: addSample },
        { name: `Settings for ${project.name}`, icon: 'edit', run: () => setDialog('settings') },
        { name: `Remove ${project.name} from Switchyard`, icon: 'close', run: () => setDialog('remove') },
        ...state.projects.filter((p) => p.id !== project.id).map((p) => ({ name: `Switch to ${nameOf(p, state.projects)}`, icon: 'folder' as const, run: () => choose(p) })),
      ]} />}
    </div>
  );
}

function TaskLine({ task, latest, clashing }: { task: Task; latest?: { tool?: string; file?: string; text: string }; clashing: number }) {
  let text: string;
  if (task.status === 'running') text = latest?.tool ? `${latest.tool} ${latest.file ?? latest.text}` : 'Thinking';
  else if (task.status === 'checking') text = `Running ${task.check}`;
  else if (task.status === 'review') text = isConflicted(task) ? 'Conflicts, and needs resolving' : clashing ? `Ready, clashes with ${clashing} other${clashing > 1 ? 's' : ''}` : task.checkResult?.ok === false ? 'Ready, but the check failed' : 'Ready for review';
  else if (task.status === 'merging') text = task.note || 'Merging';
  else if (task.status === 'queued') text = 'Waiting for a free agent';
  else if (task.status === 'merged') text = task.costUsd > 0 ? `Merged, ${money(task.costUsd)}` : 'Merged';
  else text = task.note || { failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Stopped', discarded: 'Discarded' }[task.status];
  return <span className="task-line">{text}</span>;
}
