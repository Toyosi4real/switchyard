import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type RefCallback } from 'react';
import { FIX_CHECK, FORCE, ON_TRAIN, canBoard, canDo, canSetCheck, duration, isActive, isConflicted, type Action, type Clash, type LoggedActivity, type Project, type Task } from '../../shared/types.ts';
import { api, useLoaded, useOutput } from './api.ts';
import { Changes, type Comment } from './Changes.tsx';
import { modelName } from './Dialogs.tsx';
import { Kept } from './kept.ts';
import { VERB, iconOf } from './Overview.tsx';
import { Delta, FixRounds, Icon, SEND_KEYS, Signal, clock, lookOf, money, plural, sendWithEnter, stateOf, useNow } from './parts.tsx';

type Tab = 'changes' | 'activity' | 'check';
interface Props { task: Task; project: Project; tasks: Task[]; live: LoggedActivity[]; dropped: number; clashes: Clash[]; sandboxed: boolean; /** Whether this is approved for the next train. Null while one is running. */ boarded: boolean | null; onBoard(on: boolean): Promise<unknown>; onBack(): void; onSelect(id: string): void; onCopy(): void }

/** A review in progress, kept while the reviewer looks at another task, such as the one this clashes with. */
const drafts = new Kept<{ head: string; message: string; comments: Comment[] }>('switchyard.reviews');

export function TaskView({ task, project, tasks, live, dropped, clashes, sandboxed, boarded, onBoard, onBack, onSelect, onCopy }: Props) {
  const [chosen, setChosen] = useState<Tab | null>(null);
  const tab = chosen ?? (task.head && !isActive(task.status) && task.status !== 'queued' ? 'changes' : 'activity');
  // Comments point at lines of one version, so a draft is only offered back for the version it was written on.
  const draft = drafts.get(task.id)?.head === task.head ? drafts.get(task.id) : undefined;
  const [comments, setComments] = useState<Comment[]>(draft?.comments ?? []);
  const [message, setMessage] = useState(draft?.message ?? '');
  useEffect(() => {
    if (message || comments.length) drafts.set(task.id, { head: task.head, message, comments });
    else drafts.delete(task.id);
  }, [task.id, task.head, message, comments]);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState<'discard' | 'merge' | null>(null);
  // The question takes the place of the button that asked it. Focus goes to the safe answer, and back to the button afterwards, or the keyboard would be left nowhere.
  const asked = useRef<'discard' | 'merge' | null>(null);
  const ask = (what: 'discard' | 'merge'): void => { asked.current = what; setConfirming(what); };
  const escape = (e: KeyboardEvent): void => { if (e.key === 'Escape') setConfirming(null); };
  const checkFailed = task.checkResult?.ok === false;
  const now = useNow(isActive(task.status));
  // A run ends when it reaches review or fails. Later dates, such as the merge, say nothing about how long the work took.
  const took = task.startedAt === null ? null
    : isActive(task.status) ? `for ${duration(now - task.startedAt)}`
    : (task.status === 'review' || task.status === 'failed') && task.finishedAt !== null ? `Took ${duration(task.finishedAt - task.startedAt)}` : null;

  // Old comments point at lines that may no longer exist after a new version.
  const head = useRef(task.head);
  useEffect(() => { if (head.current !== task.head) { head.current = task.head; setComments([]); } }, [task.head]);

  const act = async (action: Action, text = ''): Promise<void> => {
    setBusy(action);
    setError('');
    setConfirming(null);
    asked.current = null;
    try {
      await api.act(task.id, action, text);
      if (action === 'revise') { setMessage(''); setComments([]); }
      if (action === 'revise' || action === 'resolve' || action === 'retry') setChosen(null);
      if (action === 'recheck') setChosen('check');
    } catch (e) { setError((e as Error).message); }
    setBusy(null);
  };
  const tabs = (['changes', 'activity', 'check'] as const).filter((t) => t !== 'check' || task.check || task.checkResult || canSetCheck(task.status));
  // The arrow keys move between tabs, so that Tab itself goes straight on to the panel.
  const arrows = (e: KeyboardEvent): void => {
    const at = tabs.indexOf(tab);
    const next = { ArrowRight: tabs[(at + 1) % tabs.length], ArrowLeft: tabs.at(at - 1), Home: tabs[0], End: tabs.at(-1) }[e.key];
    if (!next) return;
    e.preventDefault();
    setChosen(next);
    document.getElementById(`tab-${next}`)?.focus();
  };
  const halted = canDo('retry', task.status);
  const feedback = [message.trim(), ...comments.map((c) => `${c.file}:${c.line}${c.side === 'old' ? ' before your change, a line you removed' : ''} (${c.quote.trim().slice(0, 120)})\n${c.text}`)].filter(Boolean).join('\n\n');
  const conflicted = isConflicted(task);
  // It passed alone and failed once combined, so its agent needs the other work before it can fix anything.
  const outgrown = checkFailed && task.checkResult?.where === 'merged';

  return (
    <main className="detail">
      <header className="task-head">
        <button className="back" onClick={onBack}><Icon name="back" />Overview</button>
        <h1>{task.title}</h1>
        <Journey task={task} target={project.target} />
        <p className="facts">
          <span className="state"><Signal task={task} />{stateOf(task)}{took?.startsWith('for') && <span className="timer"> {took}</span>}</span>
          <span>{task.agent === 'demo' ? 'Demo agent' : modelName(task.model)}</span>
          {!!task.fixesMade && (task.status === 'queued' || isActive(task.status)) && <span>Fixing its check, round {task.fixesMade} of {Math.max(task.fixesMade, task.fixRounds ?? 0)}</span>}
          {took?.startsWith('Took') && <span>{took}</span>}
          {task.costUsd > 0 && <span>{money(task.costUsd)} so far</span>}
          {task.stats && task.stats.files > 0 && <span>{plural(task.stats.files, 'file')}</span>}
          {task.stats && task.stats.files > 0 && <Delta stats={task.stats} />}
          {task.head && task.status !== 'merged' && task.status !== 'discarded' && <CopyCommand command={`git switch --detach ${task.branch}`}>Copy the command to try it yourself</CopyCommand>}
          {task.status === 'merged' && task.mergeCommit && <CopyCommand command={`git revert -m 1 ${task.mergeCommit.slice(0, 12)}`}>Copy the command to undo the merge</CopyCommand>}
        </p>
        {task.note && <p className={task.status === 'review' || task.status === 'failed' ? 'note warn' : 'note'}>{task.note}</p>}
        {clashes.length > 0 && !conflicted && (
          <div className="note warn">
            <p>If you merge this, some other work will need its conflicts resolved:</p>
            <ul>{clashes.map((c) => { const other = tasks.find((t) => t.id === (c.a === task.id ? c.b : c.a)); return other && <li key={other.id}><button className="link" onClick={() => onSelect(other.id)}>{other.title}</button> in {c.files.join(', ')}</li>; })}</ul>
          </div>
        )}
        <div className="row actions">
          {canDo('approve', task.status) && !conflicted && !checkFailed && <button className="primary" disabled={busy !== null} onClick={() => act('approve')}><Icon name="merge" />{busy === 'approve' ? 'Merging...' : `Merge into ${project.target}`}</button>}
          {canBoard(task) && !conflicted && boarded !== null && <button aria-pressed={boarded} disabled={busy !== null} onClick={() => onBoard(!boarded).then(() => setError(''), (e: Error) => setError(e.message))}>{boarded && <Icon name="done" />}{boarded ? 'Approved for the train' : 'Approve for the train'}</button>}
          {canDo('resolve', task.status) && outgrown && <button className="primary" disabled={busy !== null} onClick={() => act('resolve')}>Bring in {project.target} and ask the agent to fix it</button>}
          {canDo('revise', task.status) && task.status === 'review' && checkFailed && !outgrown && !conflicted && confirming === null && <button className="primary" disabled={busy !== null} onClick={() => act('revise', [FIX_CHECK, feedback].filter(Boolean).join('\n\n'))}>Ask the agent to fix it</button>}
          {canDo('recheck', task.status) && checkFailed && !outgrown && confirming === null && <button disabled={busy !== null} onClick={() => act('recheck')}>Run the check again</button>}
          {canDo('approve', task.status) && !conflicted && checkFailed && (confirming === 'merge'
            ? <span className="confirm" onKeyDown={escape}>The check failed. Merge it into {project.target} regardless? <button className="danger" onClick={() => act('approve', FORCE)}>Merge anyway</button><button autoFocus onClick={() => setConfirming(null)}>Go back</button></span>
            : <button autoFocus={asked.current === 'merge'} disabled={busy !== null} onClick={() => ask('merge')}>Merge anyway...</button>)}
          {canDo('resolve', task.status) && conflicted && <button className="primary" disabled={busy !== null} onClick={() => act('resolve')}>Ask the agent to resolve it</button>}
          {canDo('retry', task.status) && <button className="primary" disabled={busy !== null} onClick={() => act('retry')}>{task.runs > 0 ? 'Continue' : 'Try again'}</button>}
          {canDo('cancel', task.status) && task.note !== ON_TRAIN && <button disabled={busy !== null} onClick={() => act('cancel')}>{task.status === 'merging' ? 'Stop the merge' : 'Stop'}</button>}
          {canDo('discard', task.status) && confirming !== 'merge' && (confirming === 'discard'
            ? <span className="confirm" onKeyDown={escape}>Delete this work for good? <button className="danger" onClick={() => act('discard')}>Discard</button><button autoFocus onClick={() => setConfirming(null)}>Keep</button></span>
            : <button autoFocus={asked.current === 'discard'} disabled={busy !== null} onClick={() => ask('discard')}>Discard</button>)}
          {task.agent !== 'demo' && (canDo('retry', task.status) || ['merged', 'discarded'].includes(task.status)) && confirming === null && <button onClick={onCopy}>Use as a new task</button>}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="tabs" role="tablist" aria-label="Task details" onKeyDown={arrows}>
          {tabs.map((t) => (
            <button key={t} role="tab" id={`tab-${t}`} aria-selected={tab === t} aria-controls="panel" tabIndex={tab === t ? 0 : -1} onClick={() => setChosen(t)}>
              {{ changes: 'Changes', activity: 'Activity', check: 'Check' }[t]}{t === 'changes' && !!task.stats?.files && <small>{task.stats.files}</small>}{t === 'check' && task.checkResult && <small className={task.checkResult.ok ? 'good' : 'bad'}>{task.checkResult.ok ? 'passed' : 'failed'}</small>}
            </button>
          ))}
        </div>
      </header>
      <div className="panel" id="panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === 'changes' && <Changes task={task} step={live.findLast((a) => a.taskId === task.id)?.seq ?? 0} comments={comments} onComments={canDo('revise', task.status) ? setComments : null} />}
        {tab === 'activity' && <ActivityLog task={task} live={live} dropped={dropped} />}
        {tab === 'check' && <CheckOutput task={task} hosts={project.hosts ?? []} sandboxed={sandboxed} />}
      </div>
      {canDo('revise', task.status) && (
        <form className="reply" onKeyDown={sendWithEnter} onSubmit={(e) => { e.preventDefault(); if (feedback && busy === null) void act('revise', feedback); }}>
          <label><span className="sr">Ask for changes</span>
            <textarea rows={2} value={message} onChange={(e) => setMessage(e.target.value)} placeholder={halted ? 'Say what it should do differently, and it carries on from there' : tab === 'changes' && task.stats?.files ? 'Ask for changes, or select a line above to comment on it' : 'Ask for changes'} />
          </label>
          <button className="primary" disabled={!feedback || busy !== null} title={SEND_KEYS}><Icon name="send" />{comments.length ? `Send with ${comments.length} comment${comments.length > 1 ? 's' : ''}` : 'Send to agent'}</button>
        </form>
      )}
    </main>
  );
}

/**
 * Something the person does in a folder that is their own. To try a change, they look at its commit: the branch is
 * checked out in the agent's copy, so Git lets nobody else switch to it. To undo a merge, they make a commit that reverses it.
 */
function CopyCommand({ command, children }: { command: string; children: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'blocked'>('idle');
  const copy = () => navigator.clipboard.writeText(command).then(() => { setState('copied'); setTimeout(() => setState('idle'), 2000); }, () => setState('blocked'));
  return state === 'blocked'
    ? <code>{command}</code>
    : <button className="link" title={`Copies: ${command}`} onClick={copy}><span role="status">{state === 'copied' ? 'Copied. Run it in your folder' : children}</span></button>;
}

/** Where this task is on its way back to the main line. */
function Journey({ task, target }: { task: Task; target: string }) {
  const at = { queued: 0, running: 1, interrupted: 1, cancelled: 1, failed: 1, checking: 2, review: 3, merging: 3, merged: 4, discarded: 3 }[task.status];
  const steps = ['Queued', 'Work', ...(task.check ? ['Check'] : []), 'Review', target];
  const now = task.check || at < 2 ? at : at - 1;
  return <ol className={`journey ${lookOf(task)}`} aria-label={`Step ${now + 1} of ${steps.length}`}>{steps.map((s, i) => <li key={s} className={i < now || task.status === 'merged' ? 'past' : i === now ? 'now' : ''}><span>{s}</span></li>)}</ol>;
}

/** Reads out what the agent just did. An agent can take several steps a second, so only the latest is said, every few seconds. */
function Spoken({ latest }: { latest: LoggedActivity | undefined }) {
  const [said, setSaid] = useState<LoggedActivity>();
  const spokenAt = useRef(0);
  useEffect(() => {
    if (!latest) return;
    const timer = setTimeout(() => { spokenAt.current = Date.now(); setSaid(latest); }, Math.max(0, spokenAt.current + 4000 - Date.now()));
    return () => clearTimeout(timer);
  }, [latest]);
  return <p className="sr" role="status">{said && (said.kind === 'tool' ? `${VERB[said.tool ?? ''] ?? said.tool} ${said.file ?? said.text}` : said.text.slice(0, 300))}</p>;
}

/** Marks the end of something that grows. It is kept in view as `length` changes, unless the reader has scrolled away from it. */
function useFollow(length: unknown): RefCallback<HTMLElement> {
  const end = useRef<HTMLElement>(null);
  const follow = useRef(true);
  useEffect(() => { if (follow.current) end.current?.scrollIntoView({ block: 'end' }); }, [length]);
  return useCallback((element) => {
    end.current = element;
    if (!element) return;
    const watcher = new IntersectionObserver(([entry]) => { follow.current = entry!.isIntersecting; }, { rootMargin: '80px' });
    watcher.observe(element);
    return () => { end.current = null; watcher.disconnect(); };
  }, []);
}

function ActivityLog({ task, live, dropped }: { task: Task; live: LoggedActivity[]; dropped: number }) {
  // What was loaded and what has arrived since must meet. Once older arrivals are dropped, they are loaded again.
  const { data: loaded, error } = useLoaded(`${task.id}:${dropped}`, () => api.activity(task.id));
  const held = useRef(loaded);
  if (loaded) held.current = loaded;
  const data = held.current;
  const opened = useRef(live.at(-1)?.seq ?? 0);
  const items = useMemo(() => {
    const last = data?.at(-1)?.seq ?? 0;
    return data ? [...data, ...live.filter((a) => a.taskId === task.id && a.seq > last)] : [];
  }, [data, live, task.id]);
  // Only what happens while the page is open is news. The history was there to be read all along.
  const latest = live.findLast((a) => a.taskId === task.id && a.kind !== 'you' && a.seq > opened.current);
  const end = useFollow(items.length);
  return (
    <>
      <ol className="log">
        <li className="you"><Icon name="you" /><p>{task.prompt}</p></li>
        {items.map((a) => (
          <li key={a.seq} className={a.kind}>
            <Icon name={iconOf(a)} />
            {a.kind === 'tool' ? <p>{VERB[a.tool ?? ''] ?? a.tool} <code>{a.file ?? a.text}</code></p> : <p>{a.text}</p>}
            <time dateTime={new Date(a.at).toISOString()}>{clock(a.at)}</time>
          </li>
        ))}
      </ol>
      {error && <p className="error">{error}</p>}
      {task.status === 'running' && <p className="thinking" role="status"><i /><i /><i />Working</p>}
      <Spoken latest={latest} />
      <div ref={end} />
    </>
  );
}

function CheckOutput({ task, hosts, sandboxed }: { task: Task; /** What a check may reach now. A result knows what it could reach when it ran. */ hosts: string[]; sandboxed: boolean }) {
  const printed = useOutput(task.id, task.status === 'checking' || (task.status === 'merging' && task.note !== ON_TRAIN));
  const end = useFollow(printed);
  const [error, setError] = useState('');
  // While a merge is checked, that is what there is to see, and not how the change did on its own.
  const result = printed === null ? task.checkResult : null;
  const reach = result ? result.hosts ?? [] : hosts;
  return (
    <div className="check">
      {task.check || result
        ? <p className={result ? (result.ok ? 'verdict good' : 'verdict bad') : 'verdict'}><strong>{result ? (result.ok ? 'Passed' : 'Failed') : 'Check'}</strong> <code>{task.check || 'The check'}</code> {result ? `${result.ok ? 'passed' : 'failed'} in ${(result.ms / 1000).toFixed(1)}s${result.where === 'merged' ? ', run on the merged result' : ''}` : task.status === 'checking' ? 'is running' : printed !== null ? 'is running on the merged result' : 'has not run yet'}</p>
        : <p className="verdict"><strong>No check</strong> Give a command that must succeed, and it runs on this work and again on the merged result.</p>}
      {sandboxed && (task.check || result) && <p className="reach">Network {reach.length > 0 ? reach.map((host) => <code key={host}>{host}</code>) : 'none'}</p>}
      {canSetCheck(task.status) && <CheckCommand key={task.check} task={task} />}
      {task.check && task.status !== 'merged' && task.status !== 'discarded' && <FixRounds value={task.fixRounds ?? 0} onChange={(n) => void api.setFixRounds(task.id, n).then(() => setError(''), (e: Error) => setError(e.message))} />}
      {error && <p className="error" role="alert">{error}</p>}
      {printed !== null && <figure className="terminal" aria-busy="true"><figcaption>{task.check}</figcaption><pre>{printed || 'Nothing printed yet'}</pre><div ref={end} /></figure>}
      {result && <figure className="terminal"><figcaption>{task.check || 'check'}</figcaption><pre>{result.output || 'No output'}</pre></figure>}
      <p className="quiet">{sandboxed ? 'Checks cannot read the rest of your home folder, and reach only the hosts listed in the settings of this project.' : 'Checks are not isolated on this system. They run with your own permissions.'}</p>
    </div>
  );
}

/** A mistyped command would otherwise leave finished work with a failed check for good. */
function CheckCommand({ task }: { task: Task }) {
  const [open, setOpen] = useState(!task.check);
  const [command, setCommand] = useState(task.check);
  const [error, setError] = useState('');
  const save = (e: FormEvent): void => { e.preventDefault(); setError(''); api.setCheck(task.id, command).then(() => setOpen(!command.trim()), (x: Error) => setError(x.message)); };
  if (!open) return <p><button onClick={() => setOpen(true)}><Icon name="edit" />Change the command</button></p>;
  return (
    <form className="check-command" onSubmit={save}>
      <label><span className="sr">Check command</span><input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npm test" spellCheck={false} autoCapitalize="off" autoFocus={task.check !== ''} /></label>
      <button className="primary" disabled={command.trim() === task.check}>{task.status === 'review' && command.trim() ? 'Save and run' : 'Save'}</button>
      {task.check && <button type="button" onClick={() => { setOpen(false); setCommand(task.check); }}>Cancel</button>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}
