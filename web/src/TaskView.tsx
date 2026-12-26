import { useEffect, useMemo, useRef, useState } from 'react';
import { FORCE, canDo, isActive, type Action, type Clash, type LoggedActivity, type Project, type Task } from '../../shared/types.ts';
import { api, useLoaded } from './api.ts';
import { Changes, type Comment } from './Changes.tsx';
import { STATUS, Signal, money } from './parts.tsx';

type Tab = 'changes' | 'activity' | 'check';
interface Props { task: Task; project: Project; tasks: Task[]; live: LoggedActivity[]; clashes: Clash[]; sandboxed: boolean; onBack(): void; onSelect(id: string): void }

export function TaskView({ task, project, tasks, live, clashes, sandboxed, onBack, onSelect }: Props) {
  const [chosen, setChosen] = useState<Tab | null>(null);
  const tab = chosen ?? (task.head && !isActive(task.status) && task.status !== 'queued' ? 'changes' : 'activity');
  const [comments, setComments] = useState<Comment[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState<'discard' | 'merge' | null>(null);
  const checkFailed = task.checkResult?.ok === false;

  // Old comments point at lines that may no longer exist after a new version.
  useEffect(() => setComments([]), [task.head]);

  const act = async (action: Action, text = ''): Promise<void> => {
    setBusy(action);
    setError('');
    setConfirming(null);
    try {
      await api.act(task.id, action, text);
      if (action === 'revise') { setMessage(''); setComments([]); }
      if (action === 'revise' || action === 'resolve' || action === 'retry') setChosen(null);
    } catch (e) { setError((e as Error).message); }
    setBusy(null);
  };
  const feedback = [message.trim(), ...comments.map((c) => `${c.file}:${c.line} (${c.quote.trim().slice(0, 120)})\n${c.text}`)].filter(Boolean).join('\n\n');
  const conflicted = /^This conflicts with/.test(task.note);

  return (
    <main className="detail">
      <header className="task-head">
        <button className="back" onClick={onBack}>All tasks</button>
        <h1>{task.title}</h1>
        <p className="facts">
          <span className="state"><Signal status={task.status} failedCheck={task.checkResult?.ok === false} />{STATUS[task.status]}</span>
          <span>{task.agent === 'demo' ? 'Demo agent' : task.model}</span>
          {task.costUsd > 0 && <span>{money(task.costUsd)} so far</span>}
          {task.stats && task.stats.files > 0 && <span>{task.stats.files} file{task.stats.files > 1 ? 's' : ''}, <ins>+{task.stats.additions}</ins> <del>−{task.stats.deletions}</del></span>}
        </p>
        {task.note && <p className={task.status === 'review' || task.status === 'failed' ? 'note warn' : 'note'}>{task.note}</p>}
        {clashes.length > 0 && !conflicted && (
          <div className="note warn">
            <p>If you merge this, some other work will need its conflicts resolved:</p>
            <ul>{clashes.map((c) => { const other = tasks.find((t) => t.id === (c.a === task.id ? c.b : c.a)); return other && <li key={other.id}><button className="link" onClick={() => onSelect(other.id)}>{other.title}</button> in {c.files.join(', ')}</li>; })}</ul>
          </div>
        )}
        <div className="row actions">
          {canDo('approve', task.status) && !conflicted && !checkFailed && <button className="primary" disabled={busy !== null} onClick={() => act('approve')}>{busy === 'approve' ? 'Merging...' : `Merge into ${project.target}`}</button>}
          {canDo('approve', task.status) && !conflicted && checkFailed && (confirming === 'merge'
            ? <span className="confirm">The check failed. Merge it into {project.target} regardless? <button className="danger" onClick={() => act('approve', FORCE)}>Merge anyway</button><button onClick={() => setConfirming(null)}>Go back</button></span>
            : <button disabled={busy !== null} onClick={() => setConfirming('merge')}>Merge anyway...</button>)}
          {canDo('resolve', task.status) && conflicted && <button className="primary" disabled={busy !== null} onClick={() => act('resolve')}>Ask the agent to resolve it</button>}
          {canDo('retry', task.status) && <button className="primary" disabled={busy !== null} onClick={() => act('retry')}>{task.runs > 0 ? 'Continue' : 'Try again'}</button>}
          {canDo('cancel', task.status) && <button disabled={busy !== null} onClick={() => act('cancel')}>Stop</button>}
          {canDo('discard', task.status) && confirming !== 'merge' && (confirming === 'discard'
            ? <span className="confirm">Delete this work for good? <button className="danger" onClick={() => act('discard')}>Discard</button><button onClick={() => setConfirming(null)}>Keep</button></span>
            : <button disabled={busy !== null} onClick={() => setConfirming('discard')}>Discard</button>)}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="tabs" role="tablist" aria-label="Task details">
          {(['changes', 'activity', 'check'] as const).filter((t) => t !== 'check' || task.check).map((t) => (
            <button key={t} role="tab" id={`tab-${t}`} aria-selected={tab === t} aria-controls="panel" onClick={() => setChosen(t)}>
              {{ changes: 'Changes', activity: 'Activity', check: 'Check' }[t]}{t === 'check' && task.checkResult && (task.checkResult.ok ? ' passed' : ' failed')}
            </button>
          ))}
        </div>
      </header>
      <div className="panel" id="panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === 'changes' && <Changes task={task} comments={comments} onComments={canDo('revise', task.status) ? setComments : null} />}
        {tab === 'activity' && <ActivityLog task={task} live={live} />}
        {tab === 'check' && <CheckOutput task={task} sandboxed={sandboxed} />}
      </div>
      {canDo('revise', task.status) && (
        <form className="reply" onSubmit={(e) => { e.preventDefault(); void act('revise', feedback); }}>
          <label><span className="sr">Ask for changes</span>
            <textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} placeholder={tab === 'changes' && task.stats?.files ? 'Ask for changes, or select a line above to comment on it' : 'Ask for changes'} />
          </label>
          <button disabled={!feedback || busy !== null}>{comments.length ? `Send with ${comments.length} comment${comments.length > 1 ? 's' : ''}` : 'Send to agent'}</button>
        </form>
      )}
    </main>
  );
}

const VERB: Record<string, string> = { Read: 'Read', Edit: 'Edited', Write: 'Wrote', Glob: 'Looked for files', Grep: 'Searched for' };

function ActivityLog({ task, live }: { task: Task; live: LoggedActivity[] }) {
  const { data, error } = useLoaded(task.id, () => api.activity(task.id));
  const items = useMemo(() => {
    const last = data?.at(-1)?.seq ?? 0;
    return data ? [...data, ...live.filter((a) => a.taskId === task.id && a.seq > last)] : [];
  }, [data, live, task.id]);
  const end = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => { if (follow.current) end.current?.scrollIntoView({ block: 'end' }); }, [items.length]);
  useEffect(() => {
    // Keep up with new activity unless the reader has scrolled away from the end.
    const watcher = new IntersectionObserver(([entry]) => { follow.current = entry!.isIntersecting; }, { rootMargin: '80px' });
    if (end.current) watcher.observe(end.current);
    return () => watcher.disconnect();
  }, []);
  return (
    <>
      <ol className="log">
        <li className="you"><p>{task.prompt}</p></li>
        {items.map((a) => (
          <li key={a.seq} className={a.kind}>
            {a.kind === 'tool' ? <p>{VERB[a.tool ?? ''] ?? a.tool} <code>{a.file ?? a.text}</code></p> : <p>{a.text}</p>}
            <time dateTime={new Date(a.at).toISOString()}>{new Date(a.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
          </li>
        ))}
      </ol>
      {error && <p className="error">{error}</p>}
      {task.status === 'running' && <p className="thinking" role="status">Working</p>}
      <div ref={end} />
    </>
  );
}

function CheckOutput({ task, sandboxed }: { task: Task; sandboxed: boolean }) {
  const result = task.checkResult;
  return (
    <div className="check">
      <p><code>{task.check}</code> {result ? `${result.ok ? 'passed' : 'failed'} in ${(result.ms / 1000).toFixed(1)}s${result.where === 'merged' ? ', run on the merged result' : ''}` : task.status === 'checking' ? 'is running' : 'has not run yet'}</p>
      {result && <pre>{result.output || 'No output'}</pre>}
      <p className="quiet">{sandboxed ? 'Checks run without network access and cannot read the rest of your home folder.' : 'Checks are not isolated on this system. They run with your own permissions.'}</p>
    </div>
  );
}
