import { useEffect, useRef } from 'react';
import { MERGE_STOPPED, ON_TRAIN, isActive, isConflicted, type Project, type Task, type Train } from '../../shared/types.ts';
import { nameOf } from './names.ts';

export interface News { /** What it is about, so that a later word on the same thing can replace this one. */ id: string; projectId: string; taskId: string | null; title: string; text: string }
interface Seen { projects: readonly Project[]; tasks: readonly Task[]; trains: readonly Train[] }

/** What a person who looked away between these two moments would want to be told. */
export function newsBetween(before: Seen, after: Seen): News[] {
  const news: News[] = [];
  const place = (id: string): string => { const project = after.projects.find((p) => p.id === id); return project ? nameOf(project, after.projects) : ''; };
  for (const task of after.tasks) {
    const was = before.tasks.find((t) => t.id === task.id);
    if (!was || was === task || was.status === task.status) continue;
    if (was.status === 'merging') {
      // What a train carries is told once, when the train is done. The person who stopped a merge knows that it stopped.
      if (was.note === ON_TRAIN || task.note.startsWith(MERGE_STOPPED)) continue;
      const target = after.projects.find((p) => p.id === task.projectId)?.target;
      const text = task.status === 'merged' ? `Merged into ${target}` : `Not merged. ${task.note}`;
      news.push({ id: task.id, projectId: task.projectId, taskId: task.id, title: task.title, text: `${text} (${place(task.projectId)})` });
      continue;
    }
    if (!(isActive(was.status) || was.status === 'queued')) continue;
    const text = task.status === 'failed' ? `Stopped early: ${task.note}`
      : task.status !== 'review' ? null
      : isConflicted(task) ? 'Finished, but it conflicts with your branch'
      : task.checkResult?.ok === false ? 'Finished, but its check failed'
      : 'Ready for review';
    if (text) news.push({ id: task.id, projectId: task.projectId, taskId: task.id, title: task.title, text: `${text} (${place(task.projectId)})` });
  }
  for (const train of after.trains) {
    // The person who stopped a train knows that it stopped.
    if (train.status === 'running' || train.status === 'stopped' || before.trains.find((t) => t.id === train.id)?.status !== 'running') continue;
    const count = (state: string): number => train.cars.filter((c) => c.state === state).length;
    const held = train.cars.length - count('merged');
    news.push({ id: train.id, projectId: train.projectId, taskId: null, title: train.status === 'arrived' ? 'The merge train arrived' : 'The merge train could not go on', text: `${count('merged')} merged into ${train.target}${held ? `, ${held} back with you` : ''} (${place(train.projectId)})` });
  }
  return news;
}

/** Calls `tell` with whatever has just happened, and never with what was already so when the page opened. */
export function useNews(state: Seen, tell: (news: News[]) => void): void {
  const before = useRef(state);
  useEffect(() => {
    const news = newsBetween(before.current, state);
    before.current = state;
    if (news.length > 0) tell(news);
  }, [state]); // eslint-disable-line -- `tell` is only ever the current one
}

const WANTED = 'switchyard.notify';
const supported = typeof Notification !== 'undefined';
export const wantsNotices = (): boolean => supported && Notification.permission === 'granted' && localStorage.getItem(WANTED) === 'on';

/** Asks the browser for permission if it has to, so only ever call this from a click. Throws what to tell the person if they cannot be given. */
export async function setNotices(on: boolean): Promise<void> {
  if (!on) return void localStorage.removeItem(WANTED);
  if (!supported) throw new Error('This browser cannot show notifications.');
  const answer = await Notification.requestPermission();
  if (answer === 'denied') throw new Error("Notifications are blocked for Switchyard. Allow them in your browser's settings for this address, then try again.");
  if (answer !== 'granted') throw new Error('Notifications stay off until you allow them.');
  localStorage.setItem(WANTED, 'on');
}

/** Tells someone who is in another window or tab. Whoever is looking at the page can see it already. */
export function notify(news: News[], open: (n: News) => void): void {
  if (!wantsNotices() || document.hasFocus()) return;
  for (const n of news) {
    // The tag makes several open pages show one notification between them, and a newer word replace an older one.
    const notice = new Notification(n.title, { body: n.text, tag: n.id });
    notice.onclick = () => { window.focus(); open(n); notice.close(); };
  }
}
