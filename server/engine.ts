import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canDo, isActive, FORCE, type Action, type AgentKind, type Clash, type FileDiff, type NewTask, type Project, type Task } from '../shared/types.ts';
import type { Agent } from './agents/agent.ts';
import { GitError, Repo, type Worktree } from './git.ts';
import { isOurProcess, killGroup, runCheck } from './process.ts';
import { createSample, sampleTasks } from './sample.ts';
import type { Store } from './store.ts';

/** A mistake the person can fix. Its message is shown to them as it is. */
export class UserError extends Error {}

// Trimmed after shortening, because the cut can land just after a hyphen.
const slug = (title: string): string => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, 40).replace(/-$/, '') || 'task';
const CHECK_TIMEOUT_MS = 5 * 60_000;
const MARKER = /^(<{7}|>{7}) /m;

export interface EngineOptions { store: Store; dataDir: string; agents: Record<AgentKind, Agent> }

export class Engine {
  readonly #store: Store;
  readonly #dataDir: string;
  readonly #agents: Record<AgentKind, Agent>;
  readonly #running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  /** One merge at a time per project, so each is checked against the result of the last. */
  readonly #mergeQueues = new Map<string, Promise<unknown>>();
  readonly #clashCache = new Map<string, string[]>();
  #stopping = false;
  /** Stops checks on merged results, which belong to no single run. */
  readonly #closing = new AbortController();

  constructor({ store, dataDir, agents }: EngineOptions) {
    this.#store = store;
    this.#dataDir = dataDir;
    this.#agents = agents;
  }

  /** After a crash, stop agents that outlived us and hand their tasks back to the person. */
  recover(): void {
    for (const task of this.#store.withStatus('running', 'checking')) {
      if (task.pid && isOurProcess(task.pid, task.sessionId)) killGroup(task.pid);
      this.#store.update(task.id, { status: 'interrupted', pid: null, note: 'Switchyard closed while this was running. Continue to pick up where it stopped.' });
    }
    for (const task of this.#store.withStatus('merging')) {
      // The merge may have finished just before the crash, so ask Git rather than guess.
      void this.#settleMerge(task).catch(() => this.#store.update(task.id, { status: 'review', note: 'The merge was interrupted. Approve again.' }));
    }
    this.pump();
  }

  async #settleMerge(task: Task): Promise<void> {
    const { project, repo } = await this.#open(task);
    const landed = task.mergeCommit !== '' && await repo.mergeBase(project.target, task.mergeCommit) === task.mergeCommit;
    if (!landed) throw new GitError('Not merged');
    this.#store.update(task.id, { status: 'merged', note: '', finishedAt: Date.now() });
    await repo.removeWorktree(task.worktree, task.branch);
  }

  async shutdown(): Promise<void> {
    this.#stopping = true;
    this.#closing.abort();
    for (const { controller } of this.#running.values()) controller.abort();
    await Promise.allSettled([...this.#running.values()].map((r) => r.done));
    await Promise.allSettled(this.#mergeQueues.values());
  }

  async addProject(dir: string, target?: string): Promise<Project> {
    const typed = dir.trim();
    // Only a shell turns ~ into the home folder, and this path was typed into a form.
    const repo = await Repo.open(typed === '~' || typed.startsWith('~/') ? path.join(os.homedir(), typed.slice(1)) : typed);
    const branch = target?.trim() || await repo.currentBranch();
    if (!branch) throw new UserError('Check out a branch in that repository first');
    await repo.resolve(`refs/heads/${branch}`).catch(() => { throw new UserError(`Branch ${branch} has no commits yet`); });
    const existing = this.#store.projects().find((p) => p.path === repo.path && p.target === branch);
    if (existing) return existing;
    const project = { id: randomUUID(), name: path.basename(repo.path), path: repo.path, target: branch };
    this.#store.saveProject(project);
    return project;
  }

  async addSample(): Promise<Project> {
    const dir = path.join(this.#dataDir, 'samples', `corner-shop-${Date.now().toString(36)}`);
    await fs.mkdir(dir, { recursive: true });
    await createSample(dir);
    const project = await this.addProject(dir);
    for (const task of sampleTasks(project.id)) this.addTask(task);
    return project;
  }

  addTask(input: NewTask): Task {
    if (!this.#store.project(input.projectId)) throw new UserError('Unknown project');
    if (!input.title.trim() || !input.prompt.trim()) throw new UserError('A task needs a title and instructions');
    if (input.title.trim().length > 120) throw new UserError('A title can be at most 120 characters');
    // Claude Code is given the limit in whole cents, so anything smaller would reach it as $0.00.
    if (!(input.budgetUsd >= 0.01 && input.budgetUsd <= 100)) throw new UserError('The spending limit must be between $0.01 and $100');
    const id = randomUUID();
    const task: Task = {
      id, projectId: input.projectId, title: input.title.trim(), prompt: input.prompt.trim(), agent: input.agent, model: input.model, check: input.check.trim(), budgetUsd: input.budgetUsd,
      status: 'queued', note: '', branch: `switchyard/${slug(input.title)}-${id.slice(0, 6)}`, worktree: path.join(this.#dataDir, 'worktrees', id), head: '', mergeCommit: '',
      sessionId: randomUUID(), followUp: '', resolving: [], pid: null, runs: 0, costUsd: 0, checkResult: null, stats: null, createdAt: Date.now(), startedAt: null, finishedAt: null,
    };
    this.#store.addTask(task);
    this.pump();
    return task;
  }

  setParallel(maxParallel: number): void {
    if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 12) throw new UserError('Choose between 1 and 12 agents');
    this.#store.saveSettings({ maxParallel });
    this.pump();
  }

  /** Start queued tasks, oldest first, while there is room. Safe to call at any time. */
  pump(): void {
    if (this.#stopping) return;
    for (const task of this.#store.withStatus('queued')) {
      if (this.#running.size >= this.#store.settings().maxParallel) return;
      if (this.#running.has(task.id)) continue; // cancelled and retried, but the old run is still ending
      const controller = new AbortController();
      const done = this.#run(task.id, controller.signal).finally(() => {
        this.#running.delete(task.id);
        this.pump();
      });
      this.#running.set(task.id, { controller, done });
    }
  }

  async #open(task: Task): Promise<{ project: Project; repo: Repo }> {
    const project = this.#store.project(task.projectId);
    if (!project) throw new GitError('The project no longer exists');
    return { project, repo: await Repo.open(project.path) };
  }

  async #run(id: string, signal: AbortSignal): Promise<void> {
    const store = this.#store;
    let task = store.update(id, { status: 'running', note: '', startedAt: Date.now(), finishedAt: null, checkResult: null });
    const stopped = (): boolean => {
      if (!signal.aborted) return false;
      // `cancel` has already changed the status. Otherwise we are shutting down.
      if (isActive(store.task(id)!.status)) store.update(id, { status: 'interrupted', pid: null, note: 'Switchyard was closed. Continue to pick up where it stopped.' });
      return true;
    };
    try {
      const { project, repo } = await this.#open(task);
      const exists = await fs.access(task.worktree).then(() => true, () => false);
      const tree = exists ? await repo.worktree(task.worktree) : await repo.addWorktree(task.worktree, task.branch, await repo.resolve(`refs/heads/${project.target}`));
      if (stopped()) return;

      const resume = task.runs > 0;
      const prompt = task.followUp || (resume ? 'You were interrupted. Check the current state of the files, then finish the task.' : task.prompt);
      if (resume) store.log({ taskId: id, kind: 'you', text: prompt });
      else task = store.update(id, { sessionId: randomUUID() }); // an earlier start may have used up the old one
      // A run counts once the agent has said or done something: only then is there a conversation to resume.
      const count = (): void => { if (store.task(id)!.runs === task.runs) store.update(id, { runs: task.runs + 1 }); };
      const outcome = await this.#agents[task.agent].run({
        task, prompt, resume, signal,
        report: (activity) => { count(); store.log({ taskId: id, ...activity }); },
        started: (pid) => { store.update(id, { pid }); },
      });
      task = store.update(id, { pid: null, costUsd: task.costUsd + outcome.costUsd });
      if (stopped()) return;
      if (!outcome.ok) {
        store.log({ taskId: id, kind: 'error', text: outcome.error ?? 'The agent failed' });
        store.update(id, { status: 'failed', note: outcome.error ?? 'The agent failed', finishedAt: Date.now() });
        return;
      }

      const unresolved = await this.#stillConflicted(task);
      if (unresolved.length > 0) {
        store.update(id, { status: 'failed', note: `Conflict markers are still in ${unresolved.join(', ')}`, finishedAt: Date.now() });
        return;
      }
      const head = await tree.commitAll(`${task.title}\n\nWritten by ${task.agent === 'demo' ? 'the demo agent' : task.model} in Switchyard.`);
      const stats = await repo.diffStats(await repo.mergeBase(`refs/heads/${project.target}`, head), head);
      if (stats.files === 0) {
        store.update(id, { status: 'failed', head, stats, note: 'The agent finished without changing any files', finishedAt: Date.now() });
        return;
      }
      task = store.update(id, { head, stats, followUp: '', resolving: [] });
      if (task.check) {
        store.update(id, { status: 'checking' });
        const result = await this.#check(task.check, task.worktree, project, signal);
        if (stopped()) return;
        store.log({ taskId: id, kind: 'system', text: result.ok ? 'The check passed' : 'The check failed' });
        store.update(id, { checkResult: { ...result, where: 'branch' } });
      }
      store.update(id, { status: 'review', finishedAt: Date.now() });
    } catch (error) {
      if (stopped()) return;
      store.update(id, { status: 'failed', pid: null, note: error instanceof Error ? error.message : String(error), finishedAt: Date.now() });
    }
  }

  async #stillConflicted(task: Task): Promise<string[]> {
    const found = await Promise.all(task.resolving.map(async (file) => MARKER.test(await fs.readFile(path.join(task.worktree, file), 'utf8').catch(() => ''))));
    return task.resolving.filter((_, i) => found[i]);
  }

  /** Dependencies are not in Git, so the project's own node_modules is lent to the check, read-only. */
  async #check(command: string, cwd: string, project: Project, signal: AbortSignal): Promise<{ ok: boolean; output: string; ms: number }> {
    const tmp = await fs.mkdtemp(path.join(this.#dataDir, 'check-'));
    const modules = path.join(project.path, 'node_modules');
    const link = path.join(cwd, 'node_modules');
    const lent = await fs.access(modules).then(() => fs.symlink(modules, link)).then(() => true, () => false);
    try {
      return await runCheck(command, { cwd, tmp, readable: lent ? [modules] : [], timeoutMs: CHECK_TIMEOUT_MS, signal });
    } finally {
      if (lent) await fs.unlink(link).catch(() => { /* the check removed it */ });
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }

  async act(id: string, action: Action, message = ''): Promise<void> {
    const task = this.#store.task(id);
    if (!task) throw new UserError('Unknown task');
    if (!canDo(action, task.status)) throw new UserError(`This task is ${task.status}, so that is no longer possible`);
    switch (action) {
      case 'cancel':
        this.#store.update(id, { status: 'cancelled', pid: null, note: 'You stopped this task', finishedAt: Date.now() });
        this.#running.get(id)?.controller.abort();
        return;
      case 'retry':
        this.#store.update(id, { status: 'queued', note: '' });
        return this.pump();
      case 'revise':
        if (!message.trim()) throw new UserError('Say what should change');
        this.#store.update(id, { status: 'queued', note: '', followUp: message.trim() });
        return this.pump();
      case 'discard': {
        this.#store.update(id, { status: 'discarded', note: '' });
        await this.#running.get(id)?.done;
        const { repo } = await this.#open(task);
        return await repo.removeWorktree(task.worktree, task.branch);
      }
      case 'resolve': return await this.#resolve(task);
      case 'approve':
        if (task.checkResult?.ok === false && message !== FORCE) throw new UserError('The check failed. Ask the agent to fix it, or choose to merge anyway.');
        return await this.#approve(task, message === FORCE);
    }
  }

  async #resolve(task: Task): Promise<void> {
    const { project, repo } = await this.#open(task);
    const tree: Worktree = await repo.worktree(task.worktree);
    const files = await tree.startMerge(await repo.resolve(`refs/heads/${project.target}`));
    this.#store.update(task.id, {
      status: 'queued', note: '', resolving: files,
      followUp: files.length > 0
        ? `Other work was merged into ${project.target} and it conflicts with yours. These files now contain conflict markers: ${files.join(', ')}. Combine both sides so that both changes keep working, and remove every marker.`
        : `Other work was merged into ${project.target} and has been added to your copy without conflicts. Check that your change still fits, and fix it if it does not.`,
    });
    this.pump();
  }

  async #approve(task: Task, force: boolean): Promise<void> {
    this.#store.update(task.id, { status: 'merging', note: '' });
    const previous = this.#mergeQueues.get(task.projectId) ?? Promise.resolve();
    const merge = previous.catch(() => {}).then(() => this.#merge(task, force));
    this.#mergeQueues.set(task.projectId, merge);
    await merge;
  }

  /**
   * Build the merged result first, check that, and only then move the branch. Two changes
   * that each pass alone can still break each other, and this is where that shows.
   */
  async #merge(task: Task, force: boolean): Promise<void> {
    const store = this.#store;
    const back = (note: string, extra: Partial<Task> = {}): void => { store.update(task.id, { status: 'review', note, mergeCommit: '', ...extra }); };
    const trial = path.join(this.#dataDir, 'worktrees', `merge-${task.id}`);
    try {
      const { project, repo } = await this.#open(task);
      const tip = await repo.resolve(`refs/heads/${project.target}`);
      const { tree, conflicts } = await repo.tryMerge(tip, task.head);
      if (conflicts.length > 0) return back(`This conflicts with ${project.target} in ${conflicts.join(', ')}. Ask the agent to resolve it.`);
      const commit = await repo.commitTree(tree, [tip, task.head], `Merge "${task.title}"`);
      if (task.check && !force && await repo.mergeBase(tip, task.head) !== tip) {
        // A crash during an earlier attempt can leave this copy behind, and Git will not reuse the folder.
        await repo.removeWorktree(trial);
        await fs.rm(trial, { recursive: true, force: true });
        await repo.addDetached(trial, commit);
        const result = await this.#check(task.check, trial, project, this.#closing.signal);
        if (this.#closing.signal.aborted) return back('Switchyard was closed during the merge. Approve again.');
        if (!result.ok) return back(`This works alone, but the check fails once it is combined with ${project.target}.`, { checkResult: { ...result, where: 'merged' } });
      }
      store.update(task.id, { mergeCommit: commit });
      await repo.advance(project.target, tip, commit);
      store.log({ taskId: task.id, kind: 'system', text: `Merged into ${project.target}${force ? ', although the check failed' : ''}` });
      store.update(task.id, { status: 'merged', note: '', finishedAt: Date.now() });
      await repo.removeWorktree(task.worktree, task.branch);
    } catch (error) {
      if (store.task(task.id)!.status === 'merging') back(error instanceof Error ? error.message : String(error));
    } finally {
      await fs.access(trial).then(async () => (await this.#open(task)).repo.removeWorktree(trial), () => {});
    }
  }

  async diff(id: string): Promise<FileDiff[]> {
    const task = this.#store.task(id);
    if (!task?.head) return [];
    const { project, repo } = await this.#open(task);
    if (task.status === 'merged') return await repo.diff(`${task.mergeCommit}^1`, task.mergeCommit);
    if (task.status === 'discarded') return [];
    return await repo.diff(await repo.mergeBase(`refs/heads/${project.target}`, task.head), task.head);
  }

  /** Which finished tasks could not both be merged, worked out before anyone tries. */
  async clashes(projectId: string): Promise<Clash[]> {
    const project = this.#store.project(projectId);
    if (!project) throw new UserError('Unknown project');
    const repo = await Repo.open(project.path);
    const tasks = this.#store.withStatus('review').filter((t) => t.projectId === projectId && t.head);
    const result: Clash[] = [];
    for (const [i, a] of tasks.entries()) {
      for (const b of tasks.slice(i + 1)) {
        const key = `${a.head}:${b.head}`; // commits never change, so neither does the answer
        let files = this.#clashCache.get(key);
        if (!files) this.#clashCache.set(key, files = (await repo.tryMerge(a.head, b.head)).conflicts);
        if (files.length > 0) result.push({ a: a.id, b: b.id, files });
      }
    }
    return result;
  }
}
