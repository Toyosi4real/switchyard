import { useState } from 'react';
import { canBoard, trainOrder, type Clash, type Project, type Task, type Train } from '../../shared/types.ts';
import { api } from './api.ts';
import { Icon, clock, plural } from './parts.tsx';

interface Car { id: string; title: string; look: 'ready' | 'warn' | 'busy' | 'wait' | 'done' | 'bad' | 'left'; label: string; why: string }
interface Props { project: Project; tasks: Task[]; clashes: Clash[]; train: Train | null; boarded: string[]; onBoard(ids: string[]): void; onSelect(id: string): void; onDismiss(): void }

/** Approved changes travel to the branch together. What breaks the combination is left behind. */
export function TrainPanel({ project, tasks, clashes, train, boarded, onBoard, onSelect, onDismiss }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = (action: () => Promise<unknown>): void => {
    setBusy(true);
    setError('');
    action().catch((e: Error) => setError(e.message)).finally(() => setBusy(false));
  };
  const ready = tasks.filter(canBoard);
  const live = train?.status === 'running';
  const mode = live ? 'live' : boarded.length > 0 ? 'boarding' : train ? 'ended' : ready.length > 1 ? 'idle' : null;
  if (!mode) return null;

  // What a stopped train never checked can go straight onto the next one.
  const again = train?.cars.filter((c) => c.state === 'left' && ready.some((t) => t.id === c.taskId)).map((c) => c.taskId) ?? [];
  let cars: Car[] = [];
  let headline: string;
  if (mode === 'boarding') {
    const order = trainOrder(tasks.filter((t) => boarded.includes(t.id)), clashes);
    cars = order.map((id, i) => {
      const earlier = clashes.filter((c) => (c.a === id && order.indexOf(c.b) < i && order.includes(c.b)) || (c.b === id && order.indexOf(c.a) < i && order.includes(c.a))).map((c) => tasks.find((t) => t.id === (c.a === id ? c.b : c.a))!.title);
      return { id, title: tasks.find((t) => t.id === id)!.title, look: earlier.length ? 'warn' : 'ready', label: earlier.length ? 'Likely held back' : 'Approved', why: earlier.length ? `Clashes with ${earlier.join(' and ')}, which goes first. Its agent can resolve it afterwards.` : '' };
    });
    headline = `${plural(cars.length, 'change')} approved. They are checked together before ${project.target} moves, and one that breaks the combination is left behind for you.`;
  } else if (mode === 'idle') {
    headline = `${ready.length} changes are ready. Approve the ones you are happy with and send them to ${project.target} in one go.`;
  } else {
    cars = train!.cars.map((c) => {
      const checking = live && train!.checking.includes(c.taskId);
      const look = c.state === 'merged' ? 'done' : c.state === 'held' ? 'bad' : c.state === 'left' ? 'left' : checking ? 'busy' : 'wait';
      return { id: c.taskId, title: c.title, look, label: { done: `On ${train!.target}`, bad: 'Held back', left: 'Not checked', busy: 'Being checked', wait: 'Waiting' }[look], why: c.reason };
    });
    const merged = train!.cars.filter((c) => c.state === 'merged').length;
    const held = train!.cars.filter((c) => c.state === 'held').length;
    const tally = `${merged} merged into ${train!.target}${held ? `, ${held} held back for you` : ''}`;
    headline = live ? train!.doing || 'Getting ready' : train!.status === 'arrived' ? `Arrived. ${tally}.` : `${train!.note} ${tally[0]!.toUpperCase()}${tally.slice(1)}.`;
  }

  const reach = (mode === 'boarding' ? project.hosts : train?.hosts) ?? [];
  return (
    <section className={`train ${mode}`} id="train" aria-label="Merge train">
      <header>
        <div>
          <h2><Icon name="train" />Merge train{live && <span className="running">Running</span>}</h2>
          <p role="status">{headline}</p>
        </div>
        <div className="row">
          {mode === 'idle' && <button onClick={() => onBoard(ready.map((t) => t.id))}>Approve all {ready.length}</button>}
          {mode === 'boarding' && <button onClick={() => onBoard([])}>Clear</button>}
          {mode === 'boarding' && <button className="primary" disabled={busy} onClick={() => run(() => api.startTrain(project.id, boarded))}><Icon name="merge" />{busy ? 'Starting...' : `Send ${plural(cars.length, 'change')} to ${project.target}`}</button>}
          {live && <button disabled={busy} onClick={() => run(() => api.stopTrain(train!.id))}><Icon name="stop" />Stop the train</button>}
          {mode === 'ended' && again.length > 0 && <button onClick={() => onBoard(again)}>Approve {again.length === 1 ? 'it' : `those ${again.length}`} again</button>}
          {mode === 'ended' && <button onClick={onDismiss}>Dismiss</button>}
        </div>
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {cars.length > 0 && (
        <ol className="cars">
          <li className="station"><span className="no">{mode === 'boarding' ? 'Bound for' : 'Line'}</span><code>{train && mode !== 'boarding' ? train.target : project.target}</code></li>
          {cars.map((car, i) => (
            <li key={car.id} className={`car ${car.look}`}>
              <span className="no">{i + 1}</span>
              <button className="link" onClick={() => onSelect(car.id)}>{car.title}</button>
              <span className="car-state">{car.label}</span>
              {car.why && <p>{car.why}</p>}
              {mode === 'boarding' && <button className="link remove" onClick={() => onBoard(boarded.filter((id) => id !== car.id))}>Remove<span className="sr"> {car.title} from the train</span></button>}
            </li>
          ))}
        </ol>
      )}
      {mode !== 'boarding' && train && train.log.length > 0 && (
        <ol className="train-log" aria-label="What the train did">{train.log.map((step, i) => (
          <li key={i} className={step.ok === null ? '' : step.ok ? 'good' : 'bad'}><Icon name={step.ok === null ? 'system' : step.ok ? 'done' : 'close'} /><span>{step.text}</span><time>{clock(step.at)}</time></li>
        ))}</ol>
      )}
      {mode !== 'idle' && <p className="train-foot">{(mode === 'boarding' ? [...new Set(tasks.filter((t) => boarded.includes(t.id) && t.check).map((t) => t.check))] : train!.checks).map((c) => <code key={c}>{c}</code>)}{mode === 'boarding' || train!.checks.length ? ` runs on every combination in a scratch copy${reach.length ? ` and can reach ${reach.join(', ')}` : ''}. ` : ''}{project.target} only moves to a combination that passed.</p>}
    </section>
  );
}
