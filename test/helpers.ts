import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { NewTask, Status, Task } from '../shared/types.ts';
import type { Agent, AgentContext, AgentOutcome } from '../server/agents/agent.ts';
import { Engine } from '../server/engine.ts';
import { Store } from '../server/store.ts';

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

type Behaviour = (context: AgentContext) => Promise<AgentOutcome | void>;
export class FakeAgent implements Agent {
  readonly prompts: { prompt: string; resume: boolean }[] = [];
  behaviour: Record<string, Behaviour> = {};
  async run(context: AgentContext): Promise<AgentOutcome> {
    this.prompts.push({ prompt: context.prompt, resume: context.resume });
    context.report({ kind: 'say', text: 'working' });
    return await this.behaviour[context.task.model]!(context) ?? { ok: true, costUsd: 0.01 };
  }
}
export const write = (file: string, text: string): Behaviour => async ({ task }) => { await fs.writeFile(path.join(task.worktree, file), text); };
export const hang: Behaviour = ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: false, costUsd: 0 })));

export async function setup(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'switchyard-test-')));
  const repo = path.join(root, 'repo');
  const dataDir = path.join(root, 'data');
  await fs.mkdir(repo);
  await fs.mkdir(path.join(dataDir, 'worktrees'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  await fs.writeFile(path.join(repo, 'b.txt'), 'bee\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'start');
  const store = new Store(path.join(dataDir, 'db.sqlite'));
  const agent = new FakeAgent();
  const engine = new Engine({ store, dataDir, agents: { claude: agent, demo: agent } });
  /** Things to end before the database closes. */
  const closing: (() => Promise<void>)[] = [];
  const first = (end: () => Promise<void>): void => { closing.push(end); };
  t.after(async () => { for (const end of closing) await end(); await engine.shutdown(); store.close(); await fs.rm(root, { recursive: true, force: true }); });
  const project = await engine.addProject(repo);
  const add = (behaviour: Behaviour, over: Partial<NewTask> = {}): Task => {
    const model = `m${Object.keys(agent.behaviour).length}`;
    agent.behaviour[model] = behaviour;
    return engine.addTask({ projectId: project.id, title: `Task ${model}`, prompt: 'do it', agent: 'demo', model, check: '', budgetUsd: 1, ...over });
  };
  const until = (id: string, ...statuses: Status[]): Promise<Task> => new Promise((resolve, reject) => {
    let stop = (): void => {};
    const timer = setTimeout(() => { stop(); reject(new Error(`still ${store.task(id)!.status}, wanted ${statuses}: ${store.task(id)!.note}`)); }, 15_000);
    const look = (): boolean => {
      const task = store.task(id)!;
      if (!statuses.includes(task.status)) return false;
      clearTimeout(timer);
      queueMicrotask(() => stop());
      resolve(task);
      return true;
    };
    if (!look()) stop = store.subscribe(store.lastSeq(), () => { look(); });
  });
  /** A task counts as running while its copy of the code is still being made. This waits for the agent itself. */
  const started = async (id: string, runs = 1): Promise<void> => {
    for (const end = Date.now() + 15_000; store.task(id)!.runs < runs;) {
      if (Date.now() > end) throw new Error(`The agent did not start: ${store.task(id)!.note}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return { root, repo, dataDir, store, engine, agent, project, add, until, started, first };
}
