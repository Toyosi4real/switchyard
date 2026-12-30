import { useEffect, useRef } from 'react';
import { isActive, isConflicted, type Project, type Task, type Train } from '../../shared/types.ts';

export interface News { /** What it is about, so that a later word on the same thing can replace this one. */ id: string; projectId: string; taskId: string | null; title: string; text: string }
interface Seen { projects: readonly Project[]; tasks: readonly Task[]; trains: readonly Train[] }

/** What a person who looked away between these two moments would want to be told. */
export function newsBetween(before: Seen, after: Seen): News[] {
  const news: News[] = [];
  const place = (id: string): string => after.projects.find((p) => p.id === id)?.name ?? '';
  for (const task of after.tasks) {
    const was = before.tasks.find((t) => t.id === task.id);
    if (!was || was === task || !(isActive(was.status) || was.status === 'queued')) continue;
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
