import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { FIX_LIMIT, isConflicted, type Status, type Task } from '../../shared/types.ts';

export const money = (usd: number): string => (usd === 0 ? '$0' : usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`);
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
/** When a step was taken: the time for today's, and the day as well for what is older. */
export const clock = (at: number): string => {
  const then = new Date(at);
  return then.toDateString() === new Date().toDateString()
    ? then.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : then.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

/** The time now, kept current once a second while `ticking`. */
export function useNow(ticking: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

export const STATUS: Record<Status, string> = {
  queued: 'Waiting', running: 'Working', checking: 'Checking', review: 'Ready for review', merging: 'Merging',
  merged: 'Merged', failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Stopped', discarded: 'Discarded',
};

/** A change waiting for review is only "ready" if it could be merged as it is. */
export const stateOf = (task: Pick<Task, 'status' | 'checkResult' | 'note'>): string =>
  task.status !== 'review' ? STATUS[task.status] : isConflicted(task) ? 'Conflict to resolve' : task.checkResult?.ok === false ? 'Check failed' : STATUS.review;

export type Look = 'busy' | 'bad' | 'ready' | 'done' | 'paused' | 'idle';
export const lookOf = ({ status, checkResult, note }: Pick<Task, 'status' | 'checkResult' | 'note'>): Look =>
  status === 'running' || status === 'checking' || status === 'merging' ? 'busy'
    // Work that cannot be merged as it is, because its check fails or it conflicts, is not ready whatever its status says.
    : status === 'failed' || (status === 'review' && (checkResult?.ok === false || isConflicted({ status, note }))) ? 'bad'
    : status === 'review' ? 'ready' : status === 'merged' ? 'done' : status === 'interrupted' ? 'paused' : 'idle';

/** Each state has its own shape as well as its own colour. */
export function Signal({ task }: { task: Pick<Task, 'status' | 'checkResult' | 'note'> }) {
  const look = lookOf(task);
  const shape = {
    busy: <circle cx="8" cy="8" r="5.5" strokeDasharray="22 13" />,
    bad: <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />,
    ready: <><circle cx="8" cy="8" r="6" /><circle cx="8" cy="8" r="2.5" fill="currentColor" stroke="none" /></>,
    done: <path d="M3 8.5l3.5 3.5L13 4.5" />,
    paused: <path d="M5.5 4v8M10.5 4v8" />,
    idle: <circle cx="8" cy="8" r="5.5" strokeDasharray="1.5 3" />,
  }[look];
  return <svg className={`signal ${look}`} viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{shape}</svg>;
}

const ICONS = {
  plus: 'M8 3v10M3 8h10', minus: 'M3 8h10', search: 'M7 12A5 5 0 107 2a5 5 0 000 10zM10.6 10.6L14 14', back: 'M9.5 3.5L5 8l4.5 4.5', chevron: 'M4 6l4 4 4-4', close: 'M4 4l8 8M12 4l-8 8',
  merge: 'M4 13V3M4 5c0 4 3 5 8 5M9.5 7.5L12 10l-2.5 2.5', folder: 'M2 12.5v-9h4l1.5 2H14v7z', read: 'M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8zM8 9.7a1.7 1.7 0 100-3.4 1.7 1.7 0 000 3.4z',
  edit: 'M3 13l.6-2.8L10.8 3l2.2 2.2-7.2 7.2z', find: 'M7 12A5 5 0 107 2a5 5 0 000 10zM10.6 10.6L14 14', say: 'M2.5 3.5h11v7.5H7.5L4.5 13.5V11h-2z', done: 'M3 8.5l3.5 3.5L13 4.5', error: 'M8 4v5M8 11.8v.2',
  train: 'M5 2.5h6A1.5 1.5 0 0112.5 4v6A1.5 1.5 0 0111 11.5H5A1.5 1.5 0 013.5 10V4A1.5 1.5 0 015 2.5zM3.5 7h9M5.5 11.5L4 14M10.5 11.5L12 14M6 9.3v.1M10 9.3v.1', stop: 'M4.5 4.5h7v7h-7z',
  bell: 'M4 11V7.200a4 4 0 018 0V11l1.200 1.500H2.800zM6.700 14.200h2.600', silent: 'M4 11V7.200a4 4 0 01.7-2.300M6.500 3.500A4 4 0 0112 7.200V9.500M10.500 12.500H2.800L4 11M6.700 14.200h2.600M2.500 2.500l11 11',
  you: 'M8 7.5a2.6 2.6 0 100-5.2 2.6 2.6 0 000 5.2zM3 13.5c.5-2.7 2.4-4 5-4s4.500 1.300 5 4', system: 'M4 5l3 3-3 3M8.500 11.500h4', warn: 'M8 2.500l6 11H2zM8 6.500v3.200M8 11.600v.1', send: 'M8 13V3M4 7l4-4 4 4',
} as const;
export type IconName = keyof typeof ICONS;
export const Icon = ({ name }: { name: IconName }) => <svg className="icon" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d={ICONS[name]} /></svg>;

export const Mark = () => (
  <svg className="mark" viewBox="0 0 32 32" role="img" aria-label="Switchyard"><rect width="32" height="32" rx="8" fill="#1f5eff" /><g fill="none" stroke="#fff" strokeWidth="2.600" strokeLinecap="round"><path d="M6 21.500h20" /><path d="M8 21.500c7 0 6-11 12.500-11H26" opacity=".62" /></g><circle cx="26" cy="21.500" r="2.600" fill="#fff" /></svg>
);

/** Added against removed lines, at a glance. */
export function Delta({ stats }: { stats: { additions: number; deletions: number } }) {
  const total = stats.additions + stats.deletions || 1;
  const green = Math.round((stats.additions / total) * 5);
  return <span className="delta"><ins>+{stats.additions}</ins> <del>−{stats.deletions}</del><span aria-hidden="true">{[0, 1, 2, 3, 4].map((i) => <i key={i} className={stats.additions + stats.deletions === 0 ? '' : i < green ? 'add' : 'del'} />)}</span></span>;
}

/** Enter in a box of several lines starts a new line, so sending needs a key of its own. */
export const sendWithEnter = (e: KeyboardEvent<HTMLFormElement>): void => {
  if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
  e.preventDefault();
  e.currentTarget.requestSubmit();
};
export const SEND_KEYS = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac') ? '⌘ Enter' : 'Ctrl Enter';

/** What happens when a check fails: it waits for the person, or goes back to the agent a few times first. */
export const FixRounds = ({ value, disabled, onChange }: { value: number; disabled?: boolean; onChange(rounds: number): void }) => (
  <label className="fixes">If the check fails
    <span><select value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))} aria-describedby="fixes-help">
      {Array.from({ length: FIX_LIMIT + 1 }, (_, n) => <option key={n} value={n}>{n === 0 ? 'Leave it to me' : `Let the agent try to fix it, ${n === 1 ? 'once' : `up to ${n} times`}`}</option>)}
    </select><Icon name="chevron" /></span>
    <small className="quiet" id="fixes-help">Each try is a run of its own, with the same spending limit.</small>
  </label>
);

/** The browser's own dialog, which handles focus, Escape and the page behind it. */
export function Dialog({ title, intro, className, onClose, children }: { title: string; intro?: string; className?: string; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    // The browser starts on the first thing that can take focus, which is the Close button: typing a title did
    // nothing, and Space closed the dialog. Start on the first field, or on whatever the dialog marks as the safe choice.
    d.querySelector<HTMLElement>('[data-start], input:not([type=radio]), textarea')?.focus();
    return () => d.close();
  }, []);
  return (
    <dialog ref={ref} className={className} aria-label={title} onCancel={(e) => { e.preventDefault(); onClose(); }} onMouseDown={(e) => { if (e.target === ref.current && className) onClose(); }}>
      {!className && <header><h2>{title}</h2>{intro && <p>{intro}</p>}<button type="button" className="icon-button" aria-label="Close" onClick={onClose}><Icon name="close" /></button></header>}
      {children}
    </dialog>
  );
}
