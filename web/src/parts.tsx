import { useEffect, useRef, type ReactNode } from 'react';
import type { Status } from '../../shared/types.ts';

export const money = (usd: number): string => (usd === 0 ? '$0' : usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`);

export const STATUS: Record<Status, string> = {
  queued: 'Waiting', running: 'Working', checking: 'Checking', review: 'Ready for review', merging: 'Merging',
  merged: 'Merged', failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Stopped', discarded: 'Discarded',
};

/** Each state has its own shape as well as its own colour. */
export function Signal({ status, failedCheck }: { status: Status; failedCheck?: boolean }) {
  const look = status === 'running' || status === 'checking' || status === 'merging' ? 'busy'
    : status === 'failed' || (status === 'review' && failedCheck) ? 'bad'
    : status === 'review' ? 'ready' : status === 'merged' ? 'done' : status === 'interrupted' ? 'paused' : 'idle';
  const shape = {
    busy: <circle cx="8" cy="8" r="5" strokeDasharray="20 12" />,
    bad: <path d="M4 4l8 8M12 4l-8 8" />,
    ready: <circle cx="8" cy="8" r="5" fill="currentColor" />,
    done: <path d="M3 8.5l3.5 3.5L13 4.5" />,
    paused: <path d="M5.5 3.5v9M10.5 3.5v9" />,
    idle: <circle cx="8" cy="8" r="5" />,
  }[look];
  return <svg className={`signal ${look}`} viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{shape}</svg>;
}

/** The browser's own dialog, which handles focus, Escape and the page behind it. */
export function Dialog({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); return () => d.close(); }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <h2>{title}</h2>
      {children}
    </dialog>
  );
}
