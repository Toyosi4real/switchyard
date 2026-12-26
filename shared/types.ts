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
}

export interface CheckResult { ok: boolean; output: string; ms: number; where: 'branch' | 'merged' }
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
  /** Files that held conflict markers when the agent was asked to resolve them. */
  resolving: string[];
  pid: number | null;
  runs: number;
  costUsd: number;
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
);

export interface Settings { maxParallel: number }

export interface Snapshot {
  seq: number;
  projects: Project[];
  tasks: Task[];
  settings: Settings;
  claudeVersion: string | null;
  sandboxed: boolean;
}

export type LineKind = 'same' | 'add' | 'del';
export interface DiffLine { kind: LineKind; text: string; oldLine: number | null; newLine: number | null }
export interface DiffHunk { header: string; lines: DiffLine[] }
export interface FileDiff { path: string; change: 'added' | 'deleted' | 'modified'; binary: boolean; additions: number; deletions: number; hunks: DiffHunk[]; tooLarge: boolean }

/** Two unmerged tasks that cannot both be merged as they are. */
export interface Clash { a: string; b: string; files: string[] }

export interface NewTask { projectId: string; title: string; prompt: string; agent: AgentKind; model: string; check: string; budgetUsd: number }

export type Action = 'cancel' | 'retry' | 'revise' | 'approve' | 'resolve' | 'discard';

/** Sent with `approve` when the person has seen that the check failed and wants to merge regardless. */
export const FORCE = 'merge-anyway';

const ALLOWED: Record<Action, readonly Status[]> = {
  cancel: ['queued', 'running', 'checking'],
  retry: ['failed', 'interrupted', 'cancelled'],
  revise: ['review', 'failed'],
  approve: ['review'],
  resolve: ['review'],
  discard: ['review', 'failed', 'interrupted', 'cancelled'],
};
/** Shared by the server, which enforces it, and the interface, which hides what cannot be done. */
export const canDo = (action: Action, status: Status): boolean => ALLOWED[action].includes(status);

const NEXT: Record<Status, readonly Status[]> = {
  queued: ['running', 'cancelled'],
  running: ['checking', 'review', 'failed', 'cancelled', 'interrupted'],
  checking: ['review', 'cancelled', 'interrupted', 'failed'],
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
