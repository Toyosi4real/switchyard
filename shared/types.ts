export type Status =
  | 'queued' | 'running' | 'checking' | 'review' | 'merging'
  | 'merged' | 'failed' | 'interrupted' | 'cancelled' | 'discarded';

export type AgentKind = 'claude' | 'demo';

export interface Project {
  id: string;
  name: string;
  /** Absolute path of the user's own checkout. Agents never work in it. */
  path: string;
  /** The branch that approved work is merged into. */
  target: string;
  /** How long a check may run here. Left out when the project follows the usual limit. */
  checkMinutes?: number;
  /** The hosts a check may reach here, such as registry.npmjs.org or localhost:5432. Left out when it has no network at all. */
  hosts?: string[];
}

export interface CheckResult { ok: boolean; output: string; ms: number; where: 'branch' | 'merged'; /** The hosts it could reach when it ran. Left out when there were none. */ hosts?: string[] }
export interface DiffStats { files: number; additions: number; deletions: number }

export interface Task {
  id: string;
  projectId: string;
  title: string;
  prompt: string;
  agent: AgentKind;
  model: string;
  /** Shell command that must succeed, for example `npm test`. Empty means no check. */
  check: string;
  budgetUsd: number;
  status: Status;
  /** Why the task is where it is, when that needs explaining. */
  note: string;
  branch: string;
  worktree: string;
  head: string;
  mergeCommit: string;
  sessionId: string;
  /** What to tell the agent on its next run. Empty on the first run. */
  followUp: string;
  /** The person asked for the check alone to be run again. The agent is not started. */
  recheck?: boolean;
  /** The version, by its `head`, that the person approved for the next merge train. Dropped as soon as the work changes. */
  approved?: string;
  /** How many times in a row a failed check goes back to the agent by itself. Left out or 0, it waits for the person. */
  fixRounds?: number;
  /** How many of those rounds were used since the person last had a say. */
  fixesMade?: number;
  /** What the agent is told next comes from a failed check, and not from the person. */
  sentBack?: boolean;
  /** Files that held conflict markers when the agent was asked to resolve them. */
  resolving: string[];
  pid: number | null;
  runs: number;
  costUsd: number;
  /** The part of the cost that was paid in conversations before the current one. */
  earlierCostUsd?: number;
  checkResult: CheckResult | null;
  stats: DiffStats | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export type ActivityKind = 'say' | 'tool' | 'result' | 'you' | 'system' | 'error';
export interface Activity {
  taskId: string;
  at: number;
  kind: ActivityKind;
  text: string;
  tool?: string;
  file?: string;
}

export type LoggedActivity = Activity & { seq: number };

/** Everything the interface learns arrives as one ordered stream of these. */
export type AppEvent = { seq: number } & (
  | { type: 'task'; task: Task }
  | { type: 'activity'; activity: Activity }
  | { type: 'project'; project: Project }
  | { type: 'settings'; settings: Settings }
  | { type: 'train'; train: Train }
  /** A project was removed, and with it its tasks and trains. */
  | { type: 'removed'; projectId: string }
);

export const CHECK_LIMIT = { min: 1, max: 240 } as const;

/** The most rounds a failed check can be given. Every one is a paid run. */
export const FIX_LIMIT = 5;

/** Sent together with the output of the check, which the server adds to whatever is asked of an agent whose check failed. */
export const FIX_CHECK = 'Make the check pass. Change a test only if the test itself is wrong.';

export interface Settings { maxParallel: number }

export interface Snapshot {
  seq: number;
  /** Which database this is. The event stream is asked for by the same name. */
  db: string;
  /** Which start of Switchyard this is from. The event stream begins by naming its own. */
  run: string;
  projects: Project[];
  tasks: Task[];
  settings: Settings;
  trains: Train[];
  claudeVersion: string | null;
  sandboxed: boolean;
  /** The limit on a check for projects that do not set their own. */
  checkMinutes: number;
}

export type LineKind = 'same' | 'add' | 'del';
export interface DiffLine { kind: LineKind; text: string; oldLine: number | null; newLine: number | null; /** The file ends right here, without the usual line break. */ unended?: true }
export interface DiffHunk { header: string; lines: DiffLine[] }
export interface FileDiff { path: string; change: 'added' | 'deleted' | 'modified'; binary: boolean; additions: number; deletions: number; hunks: DiffHunk[]; tooLarge: boolean; /** What is special about the kind of file it became, which no line of the diff would show. */ mode?: string }

/** Two unmerged tasks that cannot both be merged as they are. */
export interface Clash { a: string; b: string; files: string[] }

/** waiting: not decided yet. merged: on the target branch. held: left in review, with the reason. left: never checked, because the train ended first. */
export type CarState = 'waiting' | 'merged' | 'held' | 'left';
export interface TrainCar { taskId: string; title: string; state: CarState; reason: string }
export interface TrainStep { at: number; text: string; ok: boolean | null }

/** Several approved tasks merged in one go. The branch only moves to a combination whose check passed. */
export interface Train {
  id: string;
  projectId: string;
  target: string;
  /** arrived: every car was decided. stopped: the person ended it. aborted: it could not go on. */
  status: 'running' | 'arrived' | 'stopped' | 'aborted';
  /** In the order they are merged. */
  cars: TrainCar[];
  /** The commands run on every combination. */
  checks: string[];
  /** The hosts the latest check could reach. */
  hosts?: string[];
  /** The tasks whose combination is being checked right now. */
  checking: string[];
  /** One line on what is happening now. */
  doing: string;
  log: TrainStep[];
  note: string;
  startedAt: number;
  finishedAt: number | null;
}

/**
 * The order a train takes. Changes that clash with nothing go first, then the rest with the
 * fewest clashes first, oldest first within each. Of two that clash, the later one is held back.
 */
export function trainOrder(tasks: readonly Pick<Task, 'id' | 'createdAt'>[], clashes: readonly Clash[]): string[] {
  const ids = new Set(tasks.map((t) => t.id));
  const count = (id: string): number => clashes.filter((c) => ids.has(c.a) && ids.has(c.b) && (c.a === id || c.b === id)).length;
  return tasks.map((t, i) => ({ t, i, n: count(t.id) })).sort((x, y) => x.n - y.n || x.t.createdAt - y.t.createdAt || x.i - y.i).map((x) => x.t.id);
}

export const conflictNote = (target: string, files: readonly string[]): string => `This conflicts with ${target} in ${files.join(', ')}. Ask the agent to resolve it.`;

/** This task conflicts with the target branch, and its agent has not resolved that yet. */
export const isConflicted = (task: Pick<Task, 'status' | 'note'>): boolean => task.status === 'review' && task.note.startsWith('This conflicts with');

/** The note on a task while a train carries it. It is stopped with its train, not on its own. */
export const ON_TRAIN = 'On the merge train';

/** How the note on a task begins when the person stopped its merge. */
export const MERGE_STOPPED = 'You stopped the merge.';

/** A task can join a train when it is waiting for review, its own check did not fail and it is not known to conflict. */
export const canBoard = (task: Pick<Task, 'status' | 'checkResult' | 'head' | 'note'>): boolean =>
  task.status === 'review' && task.head !== '' && task.checkResult?.ok !== false && !isConflicted(task);

/** Approved for the next train, and still able to join it exactly as it was approved. */
export const isApproved = (task: Pick<Task, 'status' | 'checkResult' | 'head' | 'note' | 'approved'>): boolean => canBoard(task) && task.approved === task.head;

export interface NewTask { projectId: string; title: string; prompt: string; agent: AgentKind; model: string; check: string; budgetUsd: number; fixRounds?: number }

export type Action = 'cancel' | 'retry' | 'revise' | 'recheck' | 'approve' | 'resolve' | 'discard';

/** Sent with `approve` when the person has seen that the check failed and wants to merge regardless. */
export const FORCE = 'merge-anyway';

const ALLOWED: Record<Action, readonly Status[]> = {
  cancel: ['queued', 'running', 'checking', 'merging'],
  retry: ['failed', 'interrupted', 'cancelled'],
  revise: ['review', 'failed', 'interrupted', 'cancelled'],
  recheck: ['review'],
  approve: ['review'],
  resolve: ['review'],
  discard: ['review', 'failed', 'interrupted', 'cancelled'],
};
/** Shared by the server, which enforces it, and the interface, which hides what cannot be done. */
export const canDo = (action: Action, status: Status): boolean => ALLOWED[action].includes(status);

/** The check can be changed whenever it is not being run. */
export const canSetCheck = (status: Status): boolean => canDo('retry', status) || status === 'queued' || status === 'review';

const NEXT: Record<Status, readonly Status[]> = {
  queued: ['running', 'cancelled'],
  running: ['checking', 'review', 'failed', 'cancelled', 'interrupted'],
  checking: ['review', 'queued', 'cancelled', 'interrupted', 'failed'],
  review: ['queued', 'merging', 'discarded'],
  merging: ['merged', 'review'],
  failed: ['queued', 'discarded'],
  interrupted: ['queued', 'discarded'],
  cancelled: ['queued', 'discarded'],
  merged: [],
  discarded: [],
};
export const canMove = (from: Status, to: Status): boolean => NEXT[from].includes(to);
export const isActive = (s: Status): boolean => s === 'running' || s === 'checking';

/** How long something took, as a person would say it: 42s, 3m 05s, 1h 12m. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`;
}
