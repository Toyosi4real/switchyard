import type { Activity, Task } from '../../shared/types.ts';

export interface AgentContext {
  task: Task;
  prompt: string;
  /** True when the agent should continue its earlier conversation. */
  resume: boolean;
  signal: AbortSignal;
  report(activity: Pick<Activity, 'kind' | 'text' | 'tool' | 'file'>): void;
  started(pid: number): void;
}
/** `costUsd` is the cost of this run alone. */
export interface AgentOutcome { ok: boolean; costUsd: number; error?: string; /** The conversation it was asked to continue no longer exists. */ lost?: boolean }
export interface Agent { run(context: AgentContext): Promise<AgentOutcome> }
