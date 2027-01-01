import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Activity } from '../../shared/types.ts';
import { killGroup } from '../process.ts';
import type { Agent, AgentContext, AgentOutcome } from './agent.ts';

const RULES = `You are one of several agents working on this repository at the same time, each in a private copy. A person will review your changes as a diff before anything is merged.
Make only the changes the task asks for. You can read and edit files but cannot run commands; the task's check runs automatically when you finish. Do not touch the .git file.
End with a short summary: what you changed, and anything the reviewer should look at closely.`;

interface Block { type: string; text?: string; name?: string; input?: Record<string, unknown>; content?: unknown; is_error?: boolean }
interface Line { type: string; message?: { content?: Block[] | string }; is_error?: boolean; subtype?: string; result?: string; total_cost_usd?: number }

const clip = (text: string, max = 4000): string => (text.length > max ? `${text.slice(0, max)}\n[...]` : text);
const plain = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: Block) => c.text ?? '').join('\n') : '';

/** Turn one line of the CLI's output into activity. Unknown lines are ignored, so new kinds cannot break a run. */
export function interpret(line: Line, worktree: string): Pick<Activity, 'kind' | 'text' | 'tool' | 'file'>[] {
  const blocks = Array.isArray(line.message?.content) ? line.message.content : [];
  // Where its copy is kept means nothing to the person, and is long enough to hide the part that does.
  const near = (text: string): string => text.replaceAll(worktree + path.sep, '');
  if (line.type === 'assistant') {
    return blocks.flatMap((b): Pick<Activity, 'kind' | 'text' | 'tool' | 'file'>[] => {
      if (b.type === 'text' && b.text?.trim()) return [{ kind: 'say', text: clip(near(b.text)) }];
      if (b.type !== 'tool_use' || !b.name) return [];
      const { file_path: file, pattern, path: folder, glob } = (b.input ?? {}) as { file_path?: string; pattern?: string; path?: string; glob?: string };
      const relative = file ? path.relative(worktree, file) : undefined;
      // A search is only as telling as where it looked.
      const where = [folder && path.relative(worktree, folder), glob].filter(Boolean).join('/');
      return [{ kind: 'tool', tool: b.name, text: [pattern, where && `in ${where}`].filter(Boolean).join(' '), ...(relative ? { file: relative } : {}) }];
    });
  }
  // Successful results repeat file contents the person can already see, so only failures are shown.
  if (line.type === 'user') return blocks.filter((b) => b.type === 'tool_result' && b.is_error).map((b) => ({ kind: 'error', text: clip(near(plain(b.content).replace(/^<tool_use_error>([\s\S]*)<\/tool_use_error>$/, '$1')), 600) }));
  return [];
}

export function claudeArgs({ task, resume }: Pick<AgentContext, 'task' | 'resume'>): string[] {
  return [
    '-p', '--output-format', 'stream-json', '--verbose', '--model', task.model,
    ...(resume ? ['--resume', task.sessionId] : ['--session-id', task.sessionId]),
    // File tools only, confined to the working copy. No shell, no web, none of the user's own settings.
    '--restricted', '--safe-mode', '--strict-mcp-config', '--tools', 'Read,Edit,Write,Glob,Grep', '--permission-mode', 'acceptEdits',
    '--append-system-prompt', RULES, '--max-budget-usd', task.budgetUsd.toFixed(2),
  ];
}

export class ClaudeAgent implements Agent {
  readonly #binary: string;
  constructor(binary = 'claude') { this.#binary = binary; }

  async run(context: AgentContext): Promise<AgentOutcome> {
    const { task, signal } = context;
    const child = spawn(this.#binary, claudeArgs(context), { cwd: task.worktree, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (child.pid) context.started(child.pid);
    const stop = (): void => { if (child.pid) killGroup(child.pid, 'SIGTERM'); setTimeout(() => { if (child.pid && child.exitCode === null) killGroup(child.pid); }, 2000).unref(); };
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', () => { /* it exited before reading the prompt */ });
    child.stdin.end(context.prompt);

    let stderr = '';
    child.stderr.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-2000); });
    const closed = new Promise<{ code: number | null; error?: string }>((resolve) => {
      child.on('error', (e) => resolve({ code: null, error: e.message }));
      child.on('close', (code) => resolve({ code }));
    });
    let final: Line | null = null;
    for await (const text of createInterface({ input: child.stdout })) {
      let line: Line;
      try { line = JSON.parse(text) as Line; } catch { continue; }
      if (line.type === 'result') final = line;
      for (const item of interpret(line, task.worktree)) context.report(item);
    }
    const { code, error } = await closed;
    signal.removeEventListener('abort', stop);
    // A resumed session reports its running total, which includes what the task has already paid for.
    const costUsd = Math.max(0, (final?.total_cost_usd ?? 0) - (context.resume ? task.costUsd - (task.earlierCostUsd ?? 0) : 0));
    if (final && !final.is_error && (final.subtype ?? 'success') === 'success') return { ok: true, costUsd };
    const why = final?.subtype === 'error_max_budget_usd' ? 'The agent reached its spending limit'
      : error?.includes('ENOENT') ? 'Claude Code is not installed'
      : final?.result || error || stderr.trim() || `Claude Code stopped with code ${code}`;
    return { ok: false, costUsd, error: clip(why, 600), ...(context.resume && why.includes('No conversation found') ? { lost: true } : {}) };
  }
}

export const claudeVersion = (binary = 'claude'): Promise<string | null> =>
  new Promise((resolve) => execFile(binary, ['--version'], { timeout: 10_000 }, (error, stdout) => resolve(error ? null : stdout.trim())));
