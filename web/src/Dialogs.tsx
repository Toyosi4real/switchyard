import { useState, type FormEvent } from 'react';
import type { Project, Task } from '../../shared/types.ts';
import { api } from './api.ts';
import { Dialog } from './parts.tsx';

const MODELS = [
  ['claude-opus-5-6', 'Opus 5.6, for difficult work'],
  ['claude-sonnet-5-6', 'Sonnet 5.6, a balance of both'],
  ['claude-haiku-5-5', 'Haiku 5.5, fast and cheap'],
] as const;

function useSubmit(action: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    action().catch((x: Error) => { setError(x.message); setBusy(false); });
  };
  return { busy, error, submit };
}

export function ProjectDialog({ onClose, onAdded }: { onClose(): void; onAdded(p: Project): void }) {
  const [path, setPath] = useState('');
  const { busy, error, submit } = useSubmit(async () => onAdded(await api.addProject(path)));
  return (
    <Dialog title="Open a project" onClose={onClose}>
      <form onSubmit={submit}>
        <label>Folder of a Git repository
          <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/Users/you/code/my-app" required autoFocus spellCheck={false} />
        </label>
        <p className="quiet">Approved work is merged into the branch that is checked out there now.</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row end"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Open project</button></div>
      </form>
    </Dialog>
  );
}

export function NewTaskDialog({ project, claude, previous, onClose, onAdded }: { project: Project; claude: boolean; previous?: Task; onClose(): void; onAdded(t: Task): void }) {
  const [form, setForm] = useState({ title: '', prompt: '', model: previous?.model ?? MODELS[0][0], check: previous?.check ?? '', budget: String(previous?.budgetUsd ?? 2) });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const { busy, error, submit } = useSubmit(async () => onAdded(await api.addTask({ projectId: project.id, title: form.title, prompt: form.prompt, agent: 'claude', model: form.model, check: form.check, budgetUsd: Number(form.budget) })));
  return (
    <Dialog title={`New task in ${project.name}`} onClose={onClose}>
      <form onSubmit={submit}>
        {!claude && <p className="error">Claude Code was not found on this computer, so this task would fail. Install it, then restart Switchyard.</p>}
        <label>Title<input value={form.title} onChange={set('title')} required maxLength={120} autoFocus placeholder="Fix the login redirect" /></label>
        <label>Instructions<textarea value={form.prompt} onChange={set('prompt')} required rows={6} placeholder="What should change, and how will you know it is right?" /></label>
        <label>Check command <span className="quiet">(optional)</span><input value={form.check} onChange={set('check')} spellCheck={false} placeholder="npm test" /></label>
        <div className="pair">
          <label>Model<select value={form.model} onChange={set('model')}>{MODELS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
          <label>Spending limit per run<span className="prefix"><input type="number" value={form.budget} onChange={set('budget')} min="0.05" max="100" step="0.05" required /></span></label>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row end"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Start task</button></div>
      </form>
    </Dialog>
  );
}
