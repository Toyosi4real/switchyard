import { useEffect, useReducer, useRef, useState } from 'react';
import type { Action, AppEvent, Clash, FileDiff, LoggedActivity, NewTask, Project, Snapshot, Task, Train } from '../../shared/types.ts';
import { Feed, type FromFeed, type ToFeed } from './feed.ts';

async function request<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .catch(() => { throw new Error('Switchyard is not answering. Check that it is still running in the terminal.'); });
  // A refused request is answered in plain text, which would otherwise surface as a JSON parsing error.
  const data = await response.json().catch(() => { throw new Error(`Switchyard refused the request (${response.status}). Open it at the address shown in the terminal.`); }) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? 'Something went wrong');
  return data;
}

export const api = {
  addProject: (path: string, target = '') => request<Project>('/api/projects', { path, target }),
  removeProject: (id: string) => request(`/api/projects/${id}/remove`, {}),
  setProject: (id: string, settings: { checkMinutes: number | null; hosts: string[] }) => request(`/api/projects/${id}/settings`, settings),
  addSample: () => request<Project>('/api/sample', {}),
  addTask: (task: NewTask) => request<Task>('/api/tasks', task),
  setParallel: (maxParallel: number) => request('/api/settings', { maxParallel }),
  act: (id: string, action: Action, message = '') => request(`/api/tasks/${id}/${action}`, { message }),
  setCheck: (id: string, check: string) => request(`/api/tasks/${id}/check`, { check }),
  setFixRounds: (id: string, rounds: number) => request(`/api/tasks/${id}/fixes`, { rounds }),
  activity: (id: string, last?: number) => request<LoggedActivity[]>(`/api/tasks/${id}/activity${last ? `?last=${last}` : ''}`),
  output: (id: string) => request<{ output: string | null }>(`/api/tasks/${id}/output`),
  diff: (id: string) => request<FileDiff[]>(`/api/tasks/${id}/diff`),
  /** Approves each task in the version given, or takes the approval back where that is empty. */
  setApprovals: (heads: Record<string, string>) => request('/api/approvals', { heads }),
  startTrain: (projectId: string, taskIds: string[]) => request<Train>('/api/trains', { projectId, taskIds }),
  stopTrain: (id: string) => request(`/api/trains/${id}/stop`, {}),
  clashes: (projectId: string) => request<Clash[]>(`/api/projects/${projectId}/clashes`),
};

export interface AppState extends Snapshot {
  /** The latest activity, of every task. */
  live: LoggedActivity[];
  /** Activity up to here is no longer in `live`. Whoever needs it whole has to load it again. */
  dropped: number;
}
const KEEP_LIVE = 1000;

const upsert = <T extends { id: string }>(items: T[], item: T): T[] =>
  items.some((x) => x.id === item.id) ? items.map((x) => (x.id === item.id ? item : x)) : [...items, item];

function reduce(state: AppState | null, message: { snapshot: Snapshot } | { restarted: Snapshot } | { event: AppEvent }): AppState | null {
  if ('snapshot' in message) return { ...message.snapshot, live: [], dropped: message.snapshot.seq };
  if ('restarted' in message) {
    const { claudeVersion, sandboxed, checkMinutes } = message.restarted;
    return state && { ...state, claudeVersion, sandboxed, checkMinutes };
  }
  const { event } = message;
  if (!state || event.seq <= state.seq) return state;
  const next = { ...state, seq: event.seq };
  switch (event.type) {
    case 'task': return { ...next, tasks: upsert(state.tasks, event.task) };
    case 'project': return { ...next, projects: upsert(state.projects, event.project) };
    case 'settings': return { ...next, settings: event.settings };
    case 'train': return { ...next, trains: upsert(state.trains, event.train) };
    case 'removed': {
      const gone = new Set(state.tasks.filter((t) => t.projectId === event.projectId).map((t) => t.id));
      return { ...next, projects: state.projects.filter((p) => p.id !== event.projectId), tasks: state.tasks.filter((t) => !gone.has(t.id)), trains: state.trains.filter((t) => t.projectId !== event.projectId), live: state.live.filter((a) => !gone.has(a.taskId)) };
    }
    case 'activity': {
      const live = [...state.live, { ...event.activity, seq: event.seq }];
      // Cut seldom and by half, since every open history is loaded again when it happens.
      const cut = live.length > 2 * KEEP_LIVE ? live.length - KEEP_LIVE : 0;
      return { ...next, live: live.slice(cut), dropped: cut > 0 ? live[cut - 1]!.seq : state.dropped };
    }
  }
}

/** The connection of this page alone, for a browser that cannot share one between pages. */
let own: Feed | null = null;

/** A line to the feed that all pages of this browser share. `onFail` is told if that turns out not to work, and the next call gives a feed of the page's own. */
function joinFeed(onFail: () => void): MessagePort {
  if (!own && 'SharedWorker' in globalThis) {
    const worker = new SharedWorker(new URL('./feed.worker.ts', import.meta.url), { type: 'module', name: 'switchyard' });
    worker.onerror = () => { own ??= new Feed((url) => new EventSource(url)); onFail(); };
    return worker.port;
  }
  own ??= new Feed((url) => new EventSource(url));
  const { port1, port2 } = new MessageChannel();
  own.join(port2);
  return port1;
}

/** One snapshot, then every change from exactly that point. */
export function useAppState(): { state: AppState | null; connected: boolean; failed: string | null } {
  const [state, dispatch] = useReducer(reduce, null);
  const [connected, setConnected] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let feed: MessagePort | null = null;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout>;
    const leave = (): void => {
      attempt++;
      clearTimeout(timer);
      if (!feed) return;
      // What is still on its way belongs to the state from before, and would leave a hole in the next one.
      feed.onmessage = null;
      feed.postMessage('leave' satisfies ToFeed);
      feed = null;
    };
    const again = (): void => { leave(); timer = setTimeout(load, 2000); };
    const load = (): void => {
      leave();
      const mine = attempt;
      request<Snapshot>('/api/state').then((snapshot) => {
        if (mine !== attempt) return;
        setFailed(null);
        dispatch({ snapshot });
        // The events tell everything but what Switchyard finds out as it starts, such as whether Claude Code has been installed by now.
        let { run } = snapshot;
        feed = joinFeed(() => { if (mine === attempt) load(); });
        feed.onmessage = ({ data }: MessageEvent<FromFeed>) => {
          if ('event' in data) dispatch({ event: data.event });
          else if ('connected' in data) setConnected(data.connected);
          else if ('reset' in data) { if (data.reset === 'now') load(); else again(); }
          else if (data.run !== run) request<Snapshot>('/api/state').then((restarted) => { run = restarted.run; dispatch({ restarted }); }, () => { /* lost again, and told again next time */ });
        };
        feed.postMessage({ seq: snapshot.seq, db: snapshot.db } satisfies ToFeed);
      }, (error: Error) => { if (mine === attempt) { setFailed(error.message); again(); } });
    };
    // A shared feed is not told when a page closes. One that Back brings to life again has missed what happened meanwhile.
    const shown = (e: PageTransitionEvent): void => { if (e.persisted) load(); };
    addEventListener('pagehide', leave);
    addEventListener('pageshow', shown);
    load();
    return () => { removeEventListener('pagehide', leave); removeEventListener('pageshow', shown); leave(); };
  }, []);
  return { state, connected, failed };
}

/** Loads data again whenever `key` changes, and ignores answers that arrive too late. */
export function useLoaded<T>(key: string, load: () => Promise<T>): { data: T | null; error: string | null } {
  const [result, setResult] = useState<{ key: string; data: T | null; error: string | null }>({ key: '', data: null, error: null });
  useEffect(() => {
    let current = true;
    load().then((data) => current && setResult({ key, data, error: null }), (e: Error) => current && setResult({ key, data: null, error: e.message }));
    return () => { current = false; };
  }, [key]); // eslint-disable-line -- `key` stands for everything `load` depends on
  return result.key === key ? result : { data: null, error: null };
}

/** What a running check has printed so far, asked for again every second while `on`. Null when there is nothing to show. */
export function useOutput(id: string, on: boolean): string | null {
  const [output, setOutput] = useState<string | null>(null);
  useEffect(() => {
    if (!on) return;
    let timer: ReturnType<typeof setTimeout>;
    let current = true;
    const ask = (): void => void api.output(id).then((answer) => answer.output, () => null).then((next) => {
      if (!current) return;
      setOutput(next);
      timer = setTimeout(ask, 1000);
    });
    ask();
    return () => { current = false; clearTimeout(timer); setOutput(null); };
  }, [id, on]);
  return output;
}

/** Follows a value that can change many times a second, at most once every `ms`, and never sooner than that after a change. */
export function useSlowly<T>(value: T, ms: number): T {
  const [slow, setSlow] = useState(value);
  const latest = useRef(value);
  latest.current = value;
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => { if (value !== slow) timer.current ??= setTimeout(() => { timer.current = undefined; setSlow(latest.current); }, ms); }, [value, slow, ms]);
  useEffect(() => () => { clearTimeout(timer.current); timer.current = undefined; }, []);
  return slow;
}

/**
 * Which project and task are open is kept in the address, so that reloading stays where you were,
 * Back returns to where you came from, and a task can be bookmarked. Eight characters of an id are plenty.
 */
export function useRoute(): { project: string; task: string; go(project: string, task: string | null): void } {
  const read = (): { project: string; task: string } => { const [, project = '', task = ''] = location.hash.split('/'); return { project, task }; };
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const follow = (): void => setRoute(read());
    addEventListener('popstate', follow);
    addEventListener('hashchange', follow);
    return () => { removeEventListener('popstate', follow); removeEventListener('hashchange', follow); };
  }, []);
  const go = (project: string, task: string | null): void => {
    const hash = `#/${project.slice(0, 8)}${task ? `/${task.slice(0, 8)}` : ''}`;
    if (hash !== location.hash) history.pushState(null, '', hash);
    setRoute(read());
  };
  return { ...route, go };
}
