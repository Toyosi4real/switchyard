import { canBoard, isConflicted, type Clash, type LoggedActivity, type Project, type Task, type Train } from '../../shared/types.ts';
import { api, useLoaded } from './api.ts';
import { Delta, Icon, Signal, clock, money, plural, type IconName } from './parts.tsx';
import { TrainPanel } from './Train.tsx';
import { YardMap } from './YardMap.tsx';

export const TOOL_ICON: Record<string, IconName> = { Read: 'read', Edit: 'edit', Write: 'edit', Glob: 'find', Grep: 'find' };
export const VERB: Record<string, string> = { Read: 'Read', Edit: 'Edited', Write: 'Wrote', Glob: 'Looked for files', Grep: 'Searched for' };
export const iconOf = (a: LoggedActivity): IconName => (a.kind === 'tool' ? TOOL_ICON[a.tool ?? ''] ?? 'system' : a.kind === 'result' ? 'done' : a.kind);

/** How many of the latest steps there is room for. */
const SHOWN = 9;

interface Props { project: Project; tasks: Task[]; live: LoggedActivity[]; clashes: Clash[]; train: Train | null; boarded: string[]; onBoard(ids: string[]): void; onDismiss(): void; onContinue(tasks: Task[]): void; onSelect(id: string): void; onNew(): void }

export function Overview({ project, tasks, live, clashes, train, boarded, onBoard, onDismiss, onContinue, onSelect, onNew }: Props) {
  const ready = tasks.filter((t) => t.status === 'review');
  const stuck = tasks.filter((t) => t.status === 'failed' || t.status === 'interrupted');
  const interrupted = stuck.filter((t) => t.status === 'interrupted');
  const busy = tasks.filter((t) => ['running', 'checking', 'merging'].includes(t.status));
  const merged = tasks.filter((t) => t.status === 'merged');
  const checked = tasks.filter((t) => t.checkResult);
  const sum = (read: (t: Task) => number): number => tasks.reduce((n, t) => n + read(t), 0);

  const recent = tasks.filter((t) => t.startedAt).sort((a, b) => b.startedAt! - a.startedAt!).slice(0, 5);
  const { data } = useLoaded(recent.map((t) => t.id).join(), () => Promise.all(recent.map((t) => api.activity(t.id, SHOWN))).then((all) => all.flat()));
  const seen = new Map([...(data ?? []), ...live.filter((a) => tasks.some((t) => t.id === a.taskId))].map((a) => [a.seq, a]));
  const feed = [...seen.values()].sort((a, b) => b.seq - a.seq).slice(0, SHOWN);

  // A change that was held back needs a decision as much as a new one does, but it is not ready to merge.
  const mergeable = ready.filter(canBoard).length;
  const title = mergeable ? `${plural(mergeable, 'change')} ready for you`
    : ready.length ? `${plural(ready.length, 'change')} held back for you`
    : stuck.length ? `${plural(stuck.length, 'task')} stopped early`
    : busy.length ? `${plural(busy.length, 'agent')} at work`
    : tasks.length ? 'Everything is merged or set aside' : 'The yard is clear';

  return (
    <main className="detail overview">
      <header className="hero">
        <div><h1>{title}</h1>
          <p>{clashes.length ? `${plural(clashes.length, 'pair')} of changes will clash. Merge one, and its agent can resolve the other.` : busy.length ? 'Each agent works in its own copy. Nothing reaches your branch until you approve it.' : `Approved work is merged into ${project.target}.`}</p>
        </div>
        <button className="primary" onClick={onNew}><Icon name="plus" />New task</button>
      </header>
      {tasks.length === 0
        ? <section className="first"><p>Describe a change and an agent starts on it in its own copy of {project.name}. Add a second one straight away: they work side by side.</p></section>
        : <YardMap tasks={tasks} target={project.target} clashes={clashes} onSelect={onSelect} />}
      <TrainPanel project={project} tasks={tasks} clashes={clashes} train={train} boarded={boarded} onBoard={onBoard} onSelect={onSelect} onDismiss={onDismiss} />
      {tasks.length > 0 && (
        <>
          <dl className="figures">
            <div><dt>Merged</dt><dd>{merged.length}<small> of {tasks.filter((t) => t.status !== 'discarded').length}</small></dd></div>
            <div><dt>Checks passing</dt><dd>{checked.filter((t) => t.checkResult!.ok).length}<small> of {checked.length}</small></dd></div>
            <div><dt>Lines changed</dt><dd>{sum((t) => (t.stats ? t.stats.additions + t.stats.deletions : 0)).toLocaleString()}</dd></div>
            <div><dt>Spent</dt><dd>{money(sum((t) => t.costUsd))}</dd></div>
          </dl>
          <div className="columns">
            <section>
              <header><h2>Needs you</h2>{interrupted.length > 1 && <button onClick={() => onContinue(interrupted)}>Continue all {interrupted.length} interrupted</button>}</header>
              {ready.length + stuck.length === 0 && <p className="quiet">Nothing right now. Finished work shows up here for review.</p>}
              <ul className="queue">{[...ready, ...stuck].map((t) => {
                const n = clashes.filter((c) => c.a === t.id || c.b === t.id).length;
                const on = boarded.includes(t.id);
                return (
                  <li key={t.id}><button onClick={() => onSelect(t.id)}>
                    <Signal task={t} /><span className="title">{t.title}</span>
                    <span className="meta">{t.stats && t.stats.files > 0 && <><span>{plural(t.stats.files, 'file')}</span><Delta stats={t.stats} /></>}{t.checkResult && <span className={t.checkResult.ok ? 'good' : 'bad'}>{t.checkResult.ok ? 'Check passed' : 'Check failed'}</span>}{isConflicted(t) && <span className="bad">Conflicts with {project.target}</span>}{n > 0 && <span className="warn"><Icon name="warn" />Clashes with {n}</span>}</span>
                    <span className="go">Review</span>
                  </button>{canBoard(t) && train?.status !== 'running' && (
                    <button className="board" aria-pressed={on} onClick={() => onBoard(on ? boarded.filter((id) => id !== t.id) : [...boarded, t.id])}>{on && <Icon name="done" />}{on ? 'Approved' : 'Approve'}<span className="sr"> {t.title} for the merge train</span></button>
                  )}</li>
                );
              })}</ul>
            </section>
            <section>
              <h2>Latest steps</h2>
              <ol className="feed">{feed.map((a) => (
                <li key={a.seq} className={a.kind}><Icon name={iconOf(a)} /><p>{a.kind === 'tool' ? <>{VERB[a.tool ?? ''] ?? a.tool} <code>{a.file ?? a.text}</code></> : a.text}<small>{tasks.find((t) => t.id === a.taskId)?.title}</small></p><time>{clock(a.at)}</time></li>
              ))}</ol>
            </section>
          </div>
        </>
      )}
    </main>
  );
}
