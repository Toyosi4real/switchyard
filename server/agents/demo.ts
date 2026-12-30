import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { RESOLVED_TOTAL, SAMPLE_EDITS } from '../sample.ts';
import type { Agent, AgentContext, AgentOutcome } from './agent.ts';

/** Plays back prepared edits to the sample project. It uses no AI and costs nothing. */
export class DemoAgent implements Agent {
  readonly #pace: number;
  constructor(pace = 1) { this.#pace = pace; }

  async run({ task, prompt, resume, signal, report }: AgentContext): Promise<AgentOutcome> {
    const script = SAMPLE_EDITS[task.model];
    if (!script) return { ok: false, costUsd: 0, error: 'The demo agent only knows the sample tasks' };
    try {
      if (task.resolving.length > 0) return await this.#resolve(task.worktree, task.resolving, report, signal);
      report({ kind: 'say', text: resume ? `Demo agent: noted "${prompt.slice(0, 120)}".` : script.plan });
      let changed = 0;
      for (const edit of resume ? script.revision ?? [] : script.edits) {
        const file = path.join(task.worktree, edit.file);
        await sleep(700 * this.#pace, undefined, { signal });
        report({ kind: 'tool', tool: 'Read', file: edit.file, text: '' });
        await sleep(1100 * this.#pace, undefined, { signal });
        const before = await fs.readFile(file, 'utf8').catch(() => '');
        // The one prepared revision was made by an earlier request, or by the one before a restart.
        if (resume && before.includes(edit.replace)) continue;
        if (edit.find && !before.includes(edit.find)) { report({ kind: 'error', text: `Could not find the text to change in ${edit.file}` }); continue; }
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, edit.find ? before.replace(edit.find, () => edit.replace) : edit.replace);
        changed++;
        report({ kind: 'tool', tool: edit.find ? 'Edit' : 'Write', file: edit.file, text: '' });
      }
      await sleep(600 * this.#pace, undefined, { signal });
      report({ kind: 'say', text: resume ? (changed ? 'Done. Please take another look.' : 'I only play back prepared edits and have none left for this task, so nothing changed. A real agent would work on your request.') : script.summary });
      return { ok: true, costUsd: 0 };
    } catch (error) {
      if (signal.aborted) return { ok: false, costUsd: 0, error: 'Stopped' };
      throw error;
    }
  }

  /** The sample's only conflict is in `total`, the last function of its file. */
  async #resolve(root: string, files: string[], report: AgentContext['report'], signal: AbortSignal): Promise<AgentOutcome> {
    for (const name of files) {
      await sleep(900 * this.#pace, undefined, { signal });
      const file = path.join(root, name);
      await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(/^<{7} [\s\S]*$/m, () => RESOLVED_TOTAL));
      report({ kind: 'tool', tool: 'Edit', file: name, text: '' });
    }
    report({ kind: 'say', text: 'total() now takes both options. The discount comes off first, and shipping is free if the discounted goods reach $50.' });
    return { ok: true, costUsd: 0 };
  }
}
