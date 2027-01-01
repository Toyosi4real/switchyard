import { useEffect, useRef, useState } from 'react';
import { isConflicted, type Clash, type Status, type Task } from '../../shared/types.ts';
import { STATUS, lookOf } from './parts.tsx';

/** How far along the line each state has travelled. */
const REACH: Record<Status, number> = { queued: 0.05, running: 0.34, checking: 0.55, failed: 0.42, interrupted: 0.34, cancelled: 0.2, review: 0.76, merging: 0.88, merged: 1, discarded: 0 };
/** Stopped work has got somewhere, but it goes below everything that is still on its way, and is the first to be left out when there is no room. */
const place = ({ status }: Task): number => (status === 'cancelled' ? 0 : REACH[status]);
const STOPS = [['Work', 0.34], ['Check', 0.55], ['Review', 0.76]] as const;
const LANE = 58;
const MAIN = 54;
const STEP = 13;
const BEND = 11;

/** Every task as a track that leaves the main line, and joins it again once it is merged. */
export function YardMap({ tasks, target, clashes, onSelect }: { tasks: Task[]; target: string; clashes: Clash[]; onSelect(id: string): void }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const watcher = new ResizeObserver(([e]) => setWidth(Math.round(e!.contentRect.width)));
    watcher.observe(box.current!);
    return () => watcher.disconnect();
  }, []);

  // Merged tracks sit nearest the main line, in the order they joined it, so no two tracks ever cross.
  const merged = tasks.filter((t) => t.status === 'merged').sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0)).slice(-3);
  const open = tasks.filter((t) => t.status !== 'merged' && t.status !== 'discarded').sort((a, b) => place(b) - place(a));
  const shown = [...merged, ...open.slice(0, 9)];
  const start = 26 + shown.length * STEP + 16;
  const end = width - 34;
  const x = (reach: number): number => start + (end - start - merged.length * 26) * reach;
  // On a phone the three stop names would run into each other, so only the last one is drawn.
  const stops = x(0.55) - x(0.34) < 60 ? STOPS.slice(-1) : STOPS;
  const lanes = shown.map((task, i) => {
    const y = MAIN + (i + 1) * LANE;
    const leaves = 26 + (shown.length - 1 - i) * STEP;
    const isMerged = task.status === 'merged';
    const stops = isMerged ? x(1) + i * 26 : x(REACH[task.status]);
    const out = `M${leaves} ${MAIN}V${y - BEND}q0 ${BEND} ${BEND} ${BEND}H${isMerged ? stops - BEND : stops}`;
    return { task, y, stops, look: lookOf(task), path: isMerged ? `${out}q${BEND} 0 ${BEND} ${-BEND}V${MAIN}` : out };
  });
  const height = MAIN + shown.length * LANE + 26;
  const yOf = (id: string): number | undefined => lanes.find((l) => l.task.id === id)?.y;

  return (
    <div className="yard" ref={box} style={{ height }}>
      {width > 0 && (
        <svg width={width} height={height} aria-hidden="true">
          {stops.map(([name, reach]) => <g key={name} className="stop"><line x1={x(reach)} x2={x(reach)} y1={MAIN + 16} y2={height - 14} /><text x={x(reach)} y={24}>{name}</text></g>)}
          <line className="mainline" x1={8} x2={width - 8} y1={MAIN} y2={MAIN} />
          {lanes.map(({ task, y, stops, look, path }) => (
            <g key={task.id} className={`lane ${look}`}>
              <path d={path} className="rail" />
              {look === 'busy' && <path d={path} className="flow" />}
              {task.status !== 'merged' && task.status !== 'queued' && <path d={`M${stops + 9} ${y}H${x(1)}`} className="ahead" />}
              <circle cx={stops} cy={task.status === 'merged' ? MAIN : y} r="6.500" className="node" />
              {look === 'busy' && <circle cx={stops} cy={y} r="6.500" className="pulse" />}
            </g>
          ))}
          {clashes.map((c, i) => {
            const [a, b] = [yOf(c.a), yOf(c.b)];
            if (a === undefined || b === undefined) return null;
            const cx = x(0.76) - 22 - i * 12;
            return <g key={c.a + c.b} className="clash"><path d={`M${cx + 8} ${a}q-8 0 -8 ${a < b ? 8 : -8}V${a < b ? b - 8 : b + 8}q0 ${a < b ? 8 : -8} 8 ${a < b ? 8 : -8}`} /><path className="cross" d={`M${cx - 4} ${(a + b) / 2 - 4}l8 8m0 -8l-8 8`} /></g>;
          })}
          <text className="branch" x={width - 8} y={24} textAnchor="end">{target}</text>
        </svg>
      )}
      <ul>{lanes.map(({ task, y, stops }) => (
        <li key={task.id}><button style={{ top: y - 27, left: start - 6, width: Math.max(120, width - start - 2 - merged.length * 26) }} onClick={() => onSelect(task.id)}>
          <span className="title">{task.title}</span>
          {task.status !== 'merged' && <span className={`stage ${lookOf(task)}`} style={{ left: stops - start + 24 }}>{task.status === 'review' ? (isConflicted(task) ? 'Conflict' : task.checkResult?.ok === false ? 'Check failed' : 'Ready') : STATUS[task.status]}</span>}
        </button></li>
      ))}</ul>
      {open.length > 9 && <p className="quiet">{open.length - 9} more in the list</p>}
    </div>
  );
}
