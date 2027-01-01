import { useState, type FormEvent } from 'react';
import { CHECK_LIMIT, type Project, type Task } from '../../shared/types.ts';
import { api } from './api.ts';
import { Kept } from './kept.ts';
import { Dialog, FixRounds, SEND_KEYS, sendWithEnter } from './parts.tsx';

const MODELS = [
  ['claude-opus-5-6', 'Opus 5.6', 'For difficult work'],
  ['claude-sonnet-5-6', 'Sonnet 5.6', 'A balance of both'],
  ['claude-haiku-5-5', 'Haiku 5.5', 'Fast and cheap'],
] as const;

/** What people call a model. One that is no longer offered keeps the name it was started with. */
export const modelName = (id: string): string => MODELS.find(([known]) => known === id)?.[1] ?? id;

function useSubmit(action: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    action().catch((x: Error) => { setError(x.message); setBusy(false); });
  };
  return { busy, error, submit };
}

export function ProjectDialog({ onClose, onAdded }: { onClose(): void; onAdded(p: Project): void }) {
  const [path, setPath] = useState('');
  const [target, setTarget] = useState('');
  const { busy, error, submit } = useSubmit(async () => onAdded(await api.addProject(path, target)));
  return (
    <Dialog title="Open a project" intro="Agents work in copies of it. Approved work is merged into one of its branches." onClose={onClose}>
      <form onSubmit={submit}>
        <label>Folder of a Git repository
          <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/Users/you/code/my-app" required spellCheck={false} />
        </label>
        <label>Branch to merge into <span className="quiet">(optional)</span>
          <input value={target} onChange={(e) => setTarget(e.target.value)} placeholder="The one checked out there now" spellCheck={false} autoCapitalize="off" />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row end"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Open project</button></div>
      </form>
    </Dialog>
  );
}

export function ProjectSettingsDialog({ project, usual, sandboxed, onClose }: { project: Project; usual: number; sandboxed: boolean; onClose(): void }) {
  const [minutes, setMinutes] = useState(String(project.checkMinutes ?? ''));
  const [hosts, setHosts] = useState((project.hosts ?? []).join('\n'));
  const { busy, error, submit } = useSubmit(async () => { await api.setProject(project.id, { checkMinutes: minutes.trim() === '' ? null : Number(minutes), hosts: hosts.split(/[\n,]/) }); onClose(); });
  return (
    <Dialog title={`Settings for ${project.name}`} intro={`${project.path}, merging into ${project.target}`} onClose={onClose}>
      <form onSubmit={submit}>
        <label>Time limit for a check, in minutes
          <input type="number" min={CHECK_LIMIT.min} max={CHECK_LIMIT.max} step="any" value={minutes} onChange={(e) => setMinutes(e.target.value)} placeholder={`${usual}, the usual limit`} aria-describedby="limit-help" />
        </label>
        <p className="quiet" id="limit-help">A check that runs longer is stopped and counts as failed. Leave this empty to follow the usual limit. Checks that are already running keep the settings they started with.</p>
        <label>Hosts a check may reach <span className="quiet">(one per line)</span>
          <textarea className="hosts" rows={3} value={hosts} onChange={(e) => setHosts(e.target.value)} placeholder={'registry.npmjs.org\nlocalhost:5432'} spellCheck={false} autoCapitalize="off" aria-describedby="hosts-help" />
        </label>
        <p className="quiet" id="hosts-help">{sandboxed ? 'Everything else stays blocked. Code an agent wrote can send what it sees to any host listed here, so list only what your tests need. Without a port, a host is open on 80 and 443.' : 'Checks are not isolated on this system and can reach everything, whatever is listed here.'}</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row end"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Save</button></div>
      </form>
    </Dialog>
  );
}

export function RemoveProjectDialog({ project, tasks, onClose }: { project: Project; tasks: Task[]; onClose(): void }) {
  const { busy, error, submit } = useSubmit(async () => { await api.removeProject(project.id); onClose(); });
  const open = tasks.filter((t) => t.status !== 'merged' && t.status !== 'discarded').length;
  return (
    <Dialog title={`Remove ${project.name}?`} intro={`It leaves this list, with its tasks and their history. Your folder and everything already merged into ${project.target} stay exactly as they are.`} onClose={onClose}>
      <form onSubmit={submit}>
        {open > 0 && <p className="note warn">{open === 1 ? 'One task was' : `${open} tasks were`} never merged. {open === 1 ? 'Its' : 'Their'} work will be deleted for good.</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row end"><button type="button" onClick={onClose} data-start>Cancel</button><button className="danger" disabled={busy}>{busy ? 'Removing...' : 'Remove project'}</button></div>
      </form>
    </Dialog>
  );
}

interface TaskForm { title: string; prompt: string; model: string; check: string; budget: string; fixes: number }
/** What was typed for a project's next task and not sent. Escape closes the dialog, and long instructions are too easily lost to it. */
const unsent = new Kept<TaskForm>('switchyard.tasks');

export function NewTaskDialog({ project, claude, previous, copy, onClose, onAdded }: { project: Project; claude: boolean; previous?: Task; /** Starts from what this task was given. Something else that is half written waits for next time. */ copy: Task | null; onClose(): void; onAdded(t: Task): void }) {
  const [form, setForm] = useState<TaskForm>(() => {
    const like = copy ?? previous;
    // An earlier task may have used a model that is no longer offered, and then none would be chosen here.
    const model = MODELS.find(([id]) => id === like?.model)?.[0] ?? MODELS[0][0];
    const fresh = { title: copy?.title ?? '', prompt: copy?.prompt ?? '', model, check: like?.check ?? '', budget: String(like?.budgetUsd ?? 2), fixes: like?.fixRounds ?? 0 };
    return copy ? fresh : { ...fresh, ...unsent.get(project.id) };
  });
  const change = (some: Partial<TaskForm>) => { const next = { ...form, ...some }; setForm(next); if (!copy) unsent.set(project.id, next); };
  const set = (key: Exclude<keyof TaskForm, 'fixes'>) => (e: { target: { value: string } }) => change({ [key]: e.target.value });
  const { busy, error, submit } = useSubmit(async () => { const task = await api.addTask({ projectId: project.id, title: form.title, prompt: form.prompt, agent: 'claude', model: form.model, check: form.check, budgetUsd: Number(form.budget), fixRounds: form.check.trim() ? form.fixes : 0 }); if (!copy) unsent.delete(project.id); onAdded(task); });
  return (
    <Dialog title="New task" intro={`An agent starts on it in its own copy of ${project.name}.`} onClose={onClose}>
      <form onSubmit={submit} onKeyDown={sendWithEnter}>
        {!claude && <p className="error">Claude Code was not found on this computer, so this task would fail. Install it, then restart Switchyard.</p>}
        <label>Title<input value={form.title} onChange={set('title')} required maxLength={120} placeholder="Fix the login redirect" /></label>
        <label>Instructions<textarea value={form.prompt} onChange={set('prompt')} required rows={6} placeholder="What should change, and how will you know it is right?" /></label>
        <fieldset><legend>Model</legend>{MODELS.map(([id, name, use]) => <label key={id}><input type="radio" name="model" value={id} checked={form.model === id} onChange={set('model')} /><strong>{name}</strong><small>{use}</small></label>)}</fieldset>
        <div className="pair">
          <label>Check command <span className="quiet">(optional)</span><input value={form.check} onChange={set('check')} spellCheck={false} placeholder="npm test" /></label>
          <label>Spending limit per run<span className="prefix"><input type="number" value={form.budget} onChange={set('budget')} min="0.05" max="100" step="0.05" required /></span></label>
        </div>
        <FixRounds value={form.check.trim() ? form.fixes : 0} disabled={!form.check.trim()} onChange={(fixes) => change({ fixes })} />
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row end"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy} title={SEND_KEYS}>Start task</button></div>
      </form>
    </Dialog>
  );
}
