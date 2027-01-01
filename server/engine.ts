import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CHECK_LIMIT, FIX_CHECK, FIX_LIMIT, canBoard, canDo, canSetCheck, conflictNote, isActive, isConflicted, trainOrder, FORCE, MERGE_STOPPED, ON_TRAIN, type Action, type AgentKind, type CheckResult, type Clash, type FileDiff, type NewTask, type Project, type Task, type Train } from '../shared/types.ts';
import type { Agent, AgentOutcome } from './agents/agent.ts';
import { openGate, readHosts, type Find, type Gate } from './gate.ts';
import { GitError, Repo, type Worktree } from './git.ts';
import { lendPackages, lentPackages, takeBackPackages } from './packages.ts';
import { canSandbox, isOurProcess, killGroup, runCheck } from './process.ts';
import { createSample, sampleTasks } from './sample.ts';
import type { Store } from './store.ts';
import { runTrain } from './train.ts';

/** A mistake the person can fix. Its message is shown to them as it is. */
export class UserError extends Error {}

// Accents are taken off their letters, which would otherwise be lost with them. Trimmed after shortening, because the cut can land just after a hyphen.
const slug = (title: string): string => title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, 40).replace(/-$/, '') || 'task';
const CHECK_MINUTES = 5;

/** How long a check may run, from the SWITCHYARD_CHECK_MINUTES setting. Throws a message for the person if it makes no sense. */
export function checkMinutes(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return CHECK_MINUTES;
  const minutes = Number(value);
  if (!(minutes >= CHECK_LIMIT.min && minutes <= CHECK_LIMIT.max)) throw new UserError(`SWITCHYARD_CHECK_MINUTES must be a number from ${CHECK_LIMIT.min} to ${CHECK_LIMIT.max}, not "${value}".`);
  return minutes;
}

/** An agent cannot run the check itself, so it is shown how it failed. Empty if it did not fail there. */
function failing({ check, checkResult: result }: Task, where: CheckResult['where']): string {
  if (result?.ok !== false || result.where !== where) return '';
  return `The check${check ? ` \`${check}\`` : ''} ${where === 'branch' ? 'fails on your work as it is now' : 'failed once your change was combined with that work'}. Its output ended:\n${result.output.slice(-3000)}`;
}

function assertFixRounds(rounds: number): void {
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > FIX_LIMIT) throw new UserError(`A failed check can go back to the agent from 0 to ${FIX_LIMIT} times`);
}
const MARKER = /^(<{7}|>{7}) /m;

export interface EngineOptions { store: Store; dataDir: string; agents: Record<AgentKind, Agent>; /** How long a check may run before it is stopped and counted as failed. */ checkMinutes?: number; /** The port Switchyard itself listens on, which no check may reach. */ port?: number; /** Finds the address of a host a check may reach. */ find?: Find }

export class Engine {
  readonly #store: Store;
  readonly #dataDir: string;
  readonly #agents: Record<AgentKind, Agent>;
  /** The limit for projects that do not set their own. */
  readonly checkMinutes: number;
  readonly #port: number | undefined;
  readonly #find: Find | undefined;
  readonly #running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  /** One merge at a time per project, so each is checked against the result of the last. */
  readonly #mergeQueues = new Map<string, Promise<unknown>>();
  readonly #clashCache = new Map<string, string[]>();
  /** How the person stops each merge that is under way or waiting for its turn, by task. */
  readonly #merges = new Map<string, AbortController>();
  /** What the check of each task has printed so far, while it runs. */
  readonly #output = new Map<string, () => string>();
  /** How the person stops each train that is running. */
  readonly #trains = new Map<string, AbortController>();
  #stopping = false;
  /** Stops checks on merged results, which belong to no single run. */
  readonly #closing = new AbortController();

  constructor({ store, dataDir, agents, checkMinutes: minutes = CHECK_MINUTES, port, find }: EngineOptions) {
    this.#port = port;
    this.#find = find;
    this.checkMinutes = minutes;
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
    const trains = this.#store.trains().filter((t) => t.status === 'running');
    const aboard = new Set(trains.flatMap((t) => t.cars.map((c) => c.taskId)));
    for (const task of this.#store.withStatus('merging')) {
      // The merge may have finished just before the crash, so ask Git rather than guess.
      if (!aboard.has(task.id)) void this.#clearTrial(task).then(() => this.#settleMerge(task)).catch(() => this.#store.update(task.id, { status: 'review', note: 'The merge was interrupted. Approve again.' }));
    }
    for (const train of trains) void this.#settleTrain(train);
    void this.#sweep();
    this.pump();
  }

  /** Each check gets a temporary home folder, and one cut short by a crash never removed its own. The check itself may still be running, too. */
  async #sweep(): Promise<void> {
    for (const name of await fs.readdir(this.#dataDir).catch(() => [])) {
      if (!name.startsWith('check-')) continue;
      if (name.endsWith('.pid')) {
        const pid = Number(await fs.readFile(path.join(this.#dataDir, name), 'utf8').catch(() => ''));
        if (pid > 0 && isOurProcess(pid, path.basename(name, '.pid'))) killGroup(pid);
      }
      await fs.rm(path.join(this.#dataDir, name), { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * A train that was running when Switchyard closed is not continued. Each car either reached the
   * branch as part of a checked combination or it did not, and Git knows which.
   */
  async #settleTrain(train: Train): Promise<void> {
    const cars = [];
    for (const car of train.cars) {
      const task = this.#store.task(car.taskId);
      if (car.state !== 'waiting' || task?.status !== 'merging') { cars.push(car); continue; }
      const landed = await this.#settleMerge(task).then(() => true, () => false);
      if (!landed) this.#store.update(task.id, { status: 'review', mergeCommit: '', note: 'Switchyard closed while the merge train was running. This had not reached the branch. Start the train again.' });
      cars.push({ ...car, state: landed ? 'merged' as const : 'left' as const, reason: landed ? '' : 'Switchyard closed first' });
    }
    const project = this.#store.project(train.projectId);
    const scratch = path.join(this.#dataDir, 'worktrees', `train-${train.id}`);
    if (project) await Repo.open(project.path).then((repo) => repo.removeWorktree(scratch), () => {});
    await fs.rm(scratch, { recursive: true, force: true });
    const left = cars.filter((c) => c.state === 'left').length;
    this.#store.saveTrain({
      ...train, cars, checking: [], doing: '', status: left ? 'aborted' : 'arrived', finishedAt: Date.now(),
      note: left ? 'Switchyard closed while this train was running. Only checked combinations had reached the branch, and the rest are back in review.' : '',
    });
  }

  async #settleMerge(task: Task): Promise<void> {
    const { project, repo } = await this.#open(task);
    const landed = task.mergeCommit !== '' && await repo.mergeBase(`refs/heads/${project.target}`, task.mergeCommit) === task.mergeCommit;
    if (!landed) throw new GitError('Not merged');
    this.#store.update(task.id, { status: 'merged', note: '', finishedAt: Date.now() });
    await repo.removeWorktree(task.worktree, task.branch);
  }

  #trialOf = (task: Task): string => path.join(this.#dataDir, 'worktrees', `merge-${task.id}`);

  /** Removes the copy in which the merged result of this task was checked. A crash can leave one behind, and Git will not reuse the folder. */
  async #clearTrial(task: Task): Promise<void> {
    const trial = this.#trialOf(task);
    if (!await fs.access(trial).then(() => true, () => false)) return;
    await this.#open(task).then(({ repo }) => repo.removeWorktree(trial), () => { /* without the repository there is only the folder */ });
    await fs.rm(trial, { recursive: true, force: true });
  }

  /** For when nothing can be written down any more. What is running is stopped at once, and the next start sorts out the rest. */
  abandon(): void {
    this.#stopping = true;
    this.#closing.abort();
    for (const { controller } of this.#running.values()) controller.abort();
  }

  async shutdown(): Promise<void> {
    this.abandon();
    await Promise.allSettled([...this.#running.values()].map((r) => r.done));
    await Promise.allSettled(this.#mergeQueues.values());
  }

  async addProject(dir: string, target?: string): Promise<Project> {
    const typed = dir.trim();
    // Only a shell turns ~ into the home folder, and this path was typed into a form.
    const repo = await Repo.open(typed === '~' || typed.startsWith('~/') ? path.join(os.homedir(), typed.slice(1)) : typed);
    const branch = target?.trim() || await repo.currentBranch();
    if (!branch) throw new UserError('Check out a branch in that repository first');
    // Only the branch that is checked out can exist without a commit. A name that was typed and is not found is a slip of the hand.
    await repo.resolve(`refs/heads/${branch}`).catch(() => { throw new UserError(target?.trim() ? `There is no branch called ${branch} in that repository` : `Branch ${branch} has no commits yet`); });
    const existing = this.#store.projects().find((p) => p.path === repo.path && p.target === branch);
    if (existing) return existing;
    const project = { id: randomUUID(), name: path.basename(repo.path), path: repo.path, target: branch };
    this.#store.saveProject(project);
    return project;
  }

  /**
   * Take a project off the list. The person's folder, and whatever was merged into it, stay exactly
   * as they are. Work that was never merged goes, along with its copy and its branch.
   */
  async removeProject(id: string): Promise<void> {
    const busy = (): Task[] => this.#store.tasks().filter((t) => t.projectId === id && (t.status === 'queued' || t.status === 'merging' || isActive(t.status)));
    const refuse = (): void => {
      if (!this.#store.project(id)) throw new UserError('Unknown project');
      const at = busy();
      if (at.length > 0) throw new UserError(`${at.length === 1 ? `"${at[0]!.title}" is` : `${at.length} tasks are`} still at work in this project. Stop ${at.length === 1 ? 'it' : 'them'} or wait, then remove the project.`);
    };
    refuse();
    // A task that was just stopped may still be ending, and it writes its last state when it does.
    await Promise.allSettled(this.#store.tasks().filter((t) => t.projectId === id).map((t) => this.#running.get(t.id)?.done));
    refuse();
    const project = this.#store.project(id)!;
    const tasks = this.#store.removeProject(id);
    const repo = await Repo.open(project.path).catch(() => null);
    for (const task of tasks) {
      if (task.status === 'merged' || task.status === 'discarded') continue;
      if (repo) await repo.removeWorktree(task.worktree, task.branch);
      await fs.rm(task.worktree, { recursive: true, force: true });
    }
    // A sample is ours from start to finish. Any other folder belongs to the person and is never touched.
    const samples = path.join(this.#dataDir, 'samples') + path.sep;
    if (project.path.startsWith(samples)) await fs.rm(project.path, { recursive: true, force: true });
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
    // The title becomes the first line of two commit messages, so it has to stay on one line.
    const title = input.title.replace(/\s+/g, ' ').trim();
    if (!title || !input.prompt.trim()) throw new UserError('A task needs a title and instructions');
    if (title.length > 120) throw new UserError('A title can be at most 120 characters');
    // Claude Code is given the limit in whole cents, so anything smaller would reach it as $0.00.
    if (!(input.budgetUsd >= 0.01 && input.budgetUsd <= 100)) throw new UserError('The spending limit must be between $0.01 and $100');
    const { fixRounds = 0 } = input;
    assertFixRounds(fixRounds);
    const id = randomUUID();
    const task: Task = {
      id, projectId: input.projectId, title, prompt: input.prompt.trim(), agent: input.agent, model: input.model, check: input.check.trim(), budgetUsd: input.budgetUsd,
      status: 'queued', note: '', branch: `switchyard/${slug(title)}-${id.slice(0, 6)}`, worktree: path.join(this.#dataDir, 'worktrees', id), head: '', mergeCommit: '',
      sessionId: randomUUID(), followUp: '', fixRounds, resolving: [], pid: null, runs: 0, costUsd: 0, checkResult: null, stats: null, createdAt: Date.now(), startedAt: null, finishedAt: null,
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

  /**
   * How long a check may run in this project, where null goes back to the usual limit, and which hosts it may reach.
   * What is left out stays as it is. A check already running keeps what it started with.
   */
  setProject(projectId: string, { checkMinutes: minutes, hosts: typed }: { checkMinutes?: number | null; hosts?: string[] }): void {
    const project = this.#store.project(projectId);
    if (!project) throw new UserError('Unknown project');
    if (typeof minutes === 'number' && !(minutes >= CHECK_LIMIT.min && minutes <= CHECK_LIMIT.max)) throw new UserError(`A check can be given from ${CHECK_LIMIT.min} to ${CHECK_LIMIT.max} minutes`);
    if (minutes === null) delete project.checkMinutes; else if (minutes !== undefined) project.checkMinutes = minutes;
    if (typed) {
      let hosts: string[];
      try { hosts = readHosts(typed, this.#port); } catch (error) { throw new UserError((error as Error).message); }
      if (hosts.length > 0) project.hosts = hosts; else delete project.hosts;
    }
    this.#store.saveProject(project);
  }

  /** Correct the command that must succeed, which may have been mistyped or left out. Finished work is checked with it right away. */
  setCheck(id: string, command: string): void {
    const task = this.#store.task(id);
    if (!task) throw new UserError('Unknown task');
    if (!canSetCheck(task.status)) throw new UserError(`This task is ${task.status}, so its check cannot be changed now`);
    const check = command.trim();
    if (check === task.check) return;
    this.#store.log({ taskId: id, kind: 'system', text: check ? `The check is now ${check}` : 'The check was taken away' });
    // A round that waits would have the agent fix what the old command complained about.
    const fresh: Partial<Task> = { check, fixesMade: 0, ...(task.sentBack ? { followUp: '', sentBack: false, checkResult: null } : {}) };
    if (task.status !== 'review') return void this.#store.update(id, fresh);
    // What the old command found says nothing about the new one.
    this.#store.update(id, { ...fresh, checkResult: null, note: isConflicted(task) ? task.note : '', ...(check ? { status: 'queued', recheck: true } : {}) });
    this.pump();
  }

  /** How many times in a row a failed check goes back to the agent by itself. A round that has begun is finished. */
  setFixRounds(id: string, rounds: number): void {
    const task = this.#store.task(id);
    if (!task) throw new UserError('Unknown task');
    if (task.status === 'merged' || task.status === 'discarded') throw new UserError(`This task is ${task.status}, so nothing goes back to its agent any more`);
    assertFixRounds(rounds);
    this.#store.update(id, { fixRounds: rounds });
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

  /** The agent's own copy. It is made for the first run, and made again from what was committed if someone deleted it. */
  async #copyOf(task: Task, project: Project, repo: Repo): Promise<Worktree> {
    const exists = await fs.access(task.worktree).then(() => true, () => false);
    return exists ? await repo.worktree(task.worktree) : await repo.addWorktree(task.worktree, task.branch, await repo.resolve(`refs/heads/${project.target}`));
  }

  async #run(id: string, signal: AbortSignal): Promise<void> {
    const store = this.#store;
    const { recheck = false } = store.task(id)!;
    let task = store.update(id, { status: 'running', note: '', startedAt: Date.now(), finishedAt: null, checkResult: null, recheck: false });
    const stopped = (): boolean => {
      if (!signal.aborted) return false;
      // `cancel` has already changed the status. Otherwise we are shutting down.
      if (isActive(store.task(id)!.status)) store.update(id, { status: 'interrupted', pid: null, note: 'Switchyard was closed. Continue to pick up where it stopped.' });
      return true;
    };
    const before = task.head;
    try {
      const { project, repo } = await this.#open(task);
      const tree = await this.#copyOf(task, project, repo);
      // A crash during a check leaves the lent packages linked into the copy, where the next commit would pick the link up.
      await takeBackPackages(project.path, task.worktree, await repo.packageFolders());
      if (stopped()) return;

      // Stopped or closed during the check, with the agent's work already committed: paying for another run would change nothing.
      const finished = recheck || task.head !== '' && !task.followUp && task.resolving.length === 0 && (task.stats?.files ?? 0) > 0 && await tree.isCleanAt(task.head);
      if (finished) {
        store.log({ taskId: id, kind: 'system', text: recheck ? 'Running the check again on the same work' : `The work was already finished${task.check ? ', so only the check is run again' : ''}` });
      } else {
        const resume = task.runs > 0;
        // An agent that never got going, because it was not installed or not signed in, has yet to hear what the task is.
        const prompt = resume ? task.followUp || 'You were interrupted. Check the current state of the files, then finish the task.' : [task.prompt, task.followUp].filter(Boolean).join('\n\n');
        if (resume) store.log({ taskId: id, kind: task.sentBack ? 'system' : 'you', text: prompt });
        else task = store.update(id, { sessionId: randomUUID() }); // an earlier start may have used up the old one
        // A run counts once the agent has said or done something: only then is there a conversation to resume.
        const count = (): void => { if (store.task(id)!.runs === task.runs) store.update(id, { runs: task.runs + 1 }); };
        const run = (prompt: string, resume: boolean): Promise<AgentOutcome> => this.#agents[task.agent].run({
          task, prompt, resume, signal,
          report: (activity) => { count(); store.log({ taskId: id, ...activity }); },
          started: (pid) => { store.update(id, { pid }); },
        });
        let outcome = await run(prompt, resume);
        if (outcome.lost && !signal.aborted) {
          // Claude Code clears old conversations away. The work is still in the copy, so a new one can take over from there.
          store.log({ taskId: id, kind: 'system', text: 'The earlier conversation no longer exists, so the agent starts a new one on the same files' });
          task = store.update(id, { sessionId: randomUUID(), pid: null, earlierCostUsd: task.costUsd });
          outcome = await run(`${task.prompt}\n\nWork on this has already begun and is in the files, but the conversation about it was lost. Look at what is there first.\n\n${prompt}`, false);
        }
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
        task = store.update(id, { head, stats, followUp: '', sentBack: false, resolving: [] });
      }
      let gaveUp = '';
      if (task.check) {
        store.update(id, { status: 'checking' });
        // Whatever the check wrote, such as a report or an updated snapshot, is not the agent's work and must not end up in its next commit.
        const result = await this.#check(task.check, task.worktree, project, signal, id).finally(() => tree.restore(task.head));
        if (stopped()) return;
        store.log({ taskId: id, kind: 'system', text: result.ok ? 'The check passed' : 'The check failed' });
        task = store.update(id, { checkResult: { ...result, where: 'branch' } });
        const { fixRounds = 0, fixesMade = 0 } = task;
        if (!result.ok && fixRounds > 0) {
          if (fixesMade >= fixRounds) gaveUp = `The check still fails after ${fixesMade} automatic ${fixesMade === 1 ? 'round' : 'rounds'}, so it is back with you.`;
          // Asking for the same thing once more would only cost money.
          else if (!finished && task.head === before) gaveUp = 'The check fails and the agent changed nothing this time, so it was not sent back again.';
          else {
            store.log({ taskId: id, kind: 'system', text: `Sent back to the agent automatically, round ${fixesMade + 1} of ${fixRounds}` });
            // It waits in the queue like any other, so a restart or a stop finds it in a state they already know.
            store.update(id, { status: 'queued', followUp: `${FIX_CHECK}\n\n${failing(task, 'branch')}`, sentBack: true, fixesMade: fixesMade + 1 });
            return;
          }
        }
      }
      // The branch may have moved on while the agent worked.
      const conflicts = await this.#withBranch(repo, project, task.head).catch(() => []);
      if (stopped()) return;
      store.update(id, { status: 'review', note: conflicts.length > 0 ? conflictNote(project.target, conflicts) : gaveUp, finishedAt: Date.now() });
    } catch (error) {
      if (stopped()) return;
      store.update(id, { status: 'failed', pid: null, note: error instanceof Error ? error.message : String(error), finishedAt: Date.now() });
    }
  }

  async #stillConflicted(task: Task): Promise<string[]> {
    const found = await Promise.all(task.resolving.map(async (file) => MARKER.test(await fs.readFile(path.join(task.worktree, file), 'utf8').catch(() => ''))));
    return task.resolving.filter((_, i) => found[i]);
  }

  /** Dependencies are not in Git, so the project's own packages are lent to the check, read-only. */
  async #check(command: string, cwd: string, project: Project, signal: AbortSignal, id = ''): Promise<Omit<CheckResult, 'where'>> {
    // Read now, because the settings may have been changed since this task or train set off.
    const { checkMinutes: minutes = this.checkMinutes, hosts = [] } = this.#store.project(project.id) ?? project;
    const folders = await (await Repo.open(project.path)).packageFolders();
    const tmp = await fs.mkdtemp(path.join(this.#dataDir, 'check-'));
    let gate: Gate | undefined;
    try {
      // Without the sandbox nothing is closed, so there is nothing to open either.
      if (canSandbox && hosts.length > 0) gate = await openGate(hosts, { own: this.#port, find: this.#find });
      const readable = await lendPackages(project.path, cwd, folders);
      const result = await runCheck(command, { cwd, tmp, readable, gate, timeoutMs: minutes * 60_000, timeoutHint: 'To allow more time, raise the limit in the settings of this project, then run the check again.', signal, mark: { text: path.basename(tmp), started: (pid) => writeFileSync(`${tmp}.pid`, String(pid)) }, watch: (read) => { if (id) this.#output.set(id, read); } });
      return gate ? { ...result, hosts } : result;
    } finally {
      gate?.close();
      this.#output.delete(id);
      await takeBackPackages(project.path, cwd, folders);
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.rm(`${tmp}.pid`, { force: true });
    }
  }

  async act(id: string, action: Action, message = ''): Promise<void> {
    const task = this.#store.task(id);
    if (!task) throw new UserError('Unknown task');
    if (!canDo(action, task.status)) throw new UserError(`This task is ${task.status}, so that is no longer possible`);
    switch (action) {
      case 'cancel':
        if (task.status === 'merging') {
          const merge = this.#merges.get(id);
          if (!merge) throw new UserError('This is on the merge train. Stop the train instead.');
          // It goes back to review by itself, unless the branch has already moved.
          return merge.abort();
        }
        this.#store.update(id, { status: 'cancelled', pid: null, note: 'You stopped this task', finishedAt: Date.now() });
        this.#running.get(id)?.controller.abort();
        return;
      case 'retry':
        this.#store.update(id, { status: 'queued', note: '' });
        return this.pump();
      case 'revise': {
        if (!message.trim()) throw new UserError('Say what should change');
        const earlier = task.status === 'review' ? '' : task.followUp;
        const broken = failing(task, 'branch');
        // What an agent was to be told when it was stopped may never have reached it, and a conflict it was asked to resolve is still there.
        this.#store.update(id, { status: 'queued', note: '', recheck: false, approved: undefined, sentBack: false, fixesMade: 0, followUp: [earlier, message.trim(), earlier.includes(broken) ? '' : broken].filter(Boolean).join('\n\n') });
        return this.pump();
      }
      case 'recheck':
        // For a check that failed for no fault of the change: a test that sometimes fails, or a tool that was missing.
        if (!task.check) throw new UserError('This task has no check to run');
        if (task.checkResult?.where === 'merged') throw new UserError('The check failed on the merged result, and running it on this change alone would not show that. Bring in the other work instead.');
        this.#store.update(id, { status: 'queued', note: '', recheck: true });
        return this.pump();
      case 'discard': {
        this.#store.update(id, { status: 'discarded', note: '' });
        await this.#running.get(id)?.done;
        // Without the repository there is no branch left to delete, but the copy is ours and must still go.
        const repo = await this.#open(task).then((found) => found.repo, () => null);
        if (repo) await repo.removeWorktree(task.worktree, task.branch);
        return await fs.rm(task.worktree, { recursive: true, force: true });
      }
      case 'resolve': return await this.#resolve(task);
      case 'approve':
        if (task.checkResult?.ok === false && message !== FORCE) throw new UserError('The check failed. Ask the agent to fix it, or choose to merge anyway.');
        return await this.#approve(task, message === FORCE);
    }
  }

  async #resolve(task: Task): Promise<void> {
    const { project, repo } = await this.#open(task);
    const tree = await this.#copyOf(task, project, repo);
    const files = await tree.startMerge(await repo.resolve(`refs/heads/${project.target}`));
    const broken = failing(task, 'merged');
    this.#store.update(task.id, {
      status: 'queued', note: '', approved: undefined, sentBack: false, fixesMade: 0, resolving: files,
      followUp: files.length > 0
        ? `Other work was merged into ${project.target} and it conflicts with yours. These files now contain conflict markers: ${files.join(', ')}. Combine both sides so that both changes keep working, and remove every marker.`
        : `Other work was merged into ${project.target} and has been added to your copy without conflicts. Check that your change still fits, and fix it if it does not.${broken && `\n\n${broken}`}`,
    });
    this.pump();
  }

  async #approve(task: Task, force: boolean): Promise<void> {
    this.#store.update(task.id, { status: 'merging', note: '' });
    const previous = this.#mergeQueues.get(task.projectId) ?? Promise.resolve();
    const stop = new AbortController();
    this.#merges.set(task.id, stop);
    const merge = previous.catch(() => {}).then(() => this.#merge(task, force, stop.signal)).finally(() => this.#merges.delete(task.id));
    this.#mergeQueues.set(task.projectId, merge);
    await merge;
  }

  /**
   * Build the merged result first, check that, and only then move the branch. Two changes
   * that each pass alone can still break each other, and this is where that shows.
   */
  async #merge(task: Task, force: boolean, stop: AbortSignal): Promise<void> {
    const store = this.#store;
    const back = (note: string, extra: Partial<Task> = {}): void => { store.update(task.id, { status: 'review', note, mergeCommit: '', ...extra }); };
    const trial = this.#trialOf(task);
    const stopped = `${MERGE_STOPPED} Nothing has reached the branch.`;
    if (stop.aborted) return back(stopped); // while it waited for its turn
    try {
      const { project, repo } = await this.#open(task);
      const tip = await repo.resolve(`refs/heads/${project.target}`);
      const { tree, conflicts } = await repo.tryMerge(tip, task.head);
      if (conflicts.length > 0) return back(conflictNote(project.target, conflicts));
      const commit = await repo.commitTree(tree, [tip, task.head], `Merge "${task.title}"`);
      if (task.check && !force && await repo.mergeBase(tip, task.head) !== tip) {
        await this.#clearTrial(task);
        await repo.addDetached(trial, commit);
        const result = await this.#check(task.check, trial, project, AbortSignal.any([stop, this.#closing.signal]), task.id);
        if (this.#closing.signal.aborted) return back('Switchyard was closed during the merge. Approve again.');
        if (!result.ok && !stop.aborted) return back(`This works alone, but the check fails once it is combined with ${project.target}.`, { checkResult: { ...result, where: 'merged' } });
      }
      if (stop.aborted) return back(stopped);
      store.update(task.id, { mergeCommit: commit });
      await repo.advance(project.target, tip, commit);
      store.log({ taskId: task.id, kind: 'system', text: `Merged into ${project.target}${force ? ', although the check failed' : ''}` });
      store.update(task.id, { status: 'merged', note: '', finishedAt: Date.now() });
      await repo.removeWorktree(task.worktree, task.branch);
      await this.#flagConflicts(project.id);
    } catch (error) {
      if (store.task(task.id)!.status === 'merging') back(error instanceof Error ? error.message : String(error));
    } finally {
      await this.#clearTrial(task);
    }
  }

  /**
   * Keep or take back approvals for the next train. Each names the version the person looked at, and an
   * empty one takes the approval back. Either all of them are kept or, if one cannot be, none.
   */
  setApprovals(heads: Record<string, string>): void {
    const changes = Object.entries(heads).map(([id, head]) => {
      const task = this.#store.task(id);
      if (!task) throw new UserError('Unknown task');
      if (head !== '' && task.head !== head) throw new UserError(`"${task.title}" has changed since you looked at it. Look at it again, then approve it.`);
      if (head !== '' && !canBoard(task)) throw new UserError(`"${task.title}" is not ready for the merge train, so it cannot be approved now`);
      return { id, head, same: (task.approved ?? '') === head };
    });
    for (const { id, head, same } of changes) if (!same) this.#store.update(id, { approved: head || undefined });
  }

  /**
   * Merge several approved tasks in one go. They are checked together before the branch moves,
   * and a task that breaks the combination is left in review while the others carry on.
   */
  async startTrain(projectId: string, taskIds: string[]): Promise<Train> {
    const project = this.#store.project(projectId);
    if (!project) throw new UserError('Unknown project');
    const ids = [...new Set(taskIds)];
    if (ids.length === 0) throw new UserError('Approve at least one task for the train');
    const validate = (): Task[] => {
      if (this.#store.trains().some((t) => t.projectId === projectId && t.status === 'running')) throw new UserError('A merge train is already running in this project');
      // In the order they were made, whatever order they were named in.
      const all = this.#store.tasks().filter((t) => t.projectId === projectId && ids.includes(t.id));
      if (all.length < ids.length) throw new UserError('Unknown task');
      for (const task of all) {
        if (task.status !== 'review') throw new UserError(`"${task.title}" is ${task.status}, so it cannot join the train`);
        if (isConflicted(task)) throw new UserError(`"${task.title}" conflicts with ${project.target}. Ask its agent to resolve that first.`);
        if (!canBoard(task)) throw new UserError(`The check failed on "${task.title}". Ask the agent to fix it, or merge it on its own.`);
      }
      return all;
    };
    validate();
    const repo = await Repo.open(project.path);
    // Better to refuse now than after every combination has been checked.
    await repo.assertClean(project.target, 'start the train again');
    const { clashes } = await this.#predict(projectId);
    // Everything may have changed while Git was being asked, and nothing below waits.
    const tasks = validate();
    const order = trainOrder(tasks, clashes);
    const train: Train = {
      id: randomUUID(), projectId, target: project.target, status: 'running',
      cars: order.map((id) => ({ taskId: id, title: tasks.find((t) => t.id === id)!.title, state: 'waiting', reason: '' })),
      checks: [...new Set(tasks.map((t) => t.check).filter(Boolean))], checking: [], doing: 'Waiting for its turn', log: [], note: '', startedAt: Date.now(), finishedAt: null,
    };
    this.#store.saveTrain(train);
    for (const task of tasks) {
      this.#store.update(task.id, { status: 'merging', note: ON_TRAIN, approved: undefined });
      this.#store.log({ taskId: task.id, kind: 'system', text: `Joined a merge train of ${tasks.length}` });
    }
    const stop = new AbortController();
    this.#trains.set(train.id, stop);
    const previous = this.#mergeQueues.get(projectId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => runTrain({
      store: this.#store, repo, project, clashes, scratch: path.join(this.#dataDir, 'worktrees', `train-${train.id}`),
      check: (command, cwd, signal) => this.#check(command, cwd, project, signal), stop: stop.signal, closing: this.#closing.signal,
    }, train.id)).finally(() => this.#trains.delete(train.id)).then(() => this.#flagConflicts(projectId));
    this.#mergeQueues.set(projectId, run);
    void run.catch((error: unknown) => console.error(error));
    return train;
  }

  /** What has merged stays merged. Everything not yet decided goes back to review. */
  stopTrain(id: string): void {
    const stop = this.#trains.get(id);
    if (!stop) throw new UserError('That train is no longer running');
    stop.abort();
  }

  /** Settles once no merge or train is under way in the project. */
  async idle(projectId: string): Promise<void> {
    await this.#mergeQueues.get(projectId)?.catch(() => {});
  }

  /** What the check of this task has printed until now. Null when none is running. */
  output(id: string): string | null { return this.#output.get(id)?.() ?? null; }

  async diff(id: string): Promise<FileDiff[]> {
    const task = this.#store.task(id);
    if (!task) return [];
    if (['running', 'failed', 'interrupted', 'cancelled'].includes(task.status)) return await this.#unfinished(task);
    if (!task.head) return [];
    const { project, repo } = await this.#open(task);
    if (task.status === 'merged') return await repo.diff(`${task.mergeCommit}^1`, task.mergeCommit);
    if (task.status === 'discarded') return [];
    return await repo.diff(await repo.mergeBase(`refs/heads/${project.target}`, task.head), task.head);
  }

  /** What an agent has changed so far, or had changed when it stopped. None of it is committed yet. */
  async #unfinished(task: Task): Promise<FileDiff[]> {
    if (!await fs.access(task.worktree).then(() => true, () => false)) return [];
    const { project, repo } = await this.#open(task);
    const tree = await repo.worktree(task.worktree);
    // While work is being combined with the branch, only what differs from the branch is this task's own.
    const base = await tree.merging() ?? await repo.mergeBase(`refs/heads/${project.target}`, await tree.head());
    return await repo.diff(base, await tree.snapshot(await lentPackages(project.path, task.worktree, await repo.packageFolders())));
  }

  /** Which finished tasks could not both be merged. Asking also brings the marks on conflicting work up to date. */
  async clashes(projectId: string): Promise<Clash[]> {
    return await this.#flagConflicts(projectId);
  }

  /**
   * Mark finished work that the branch has moved away from, so that nobody has to try a merge to find
   * out, and take the mark off again if the branch was moved back. Merging one change is what usually
   * puts another in conflict.
   */
  async #flagConflicts(projectId: string): Promise<Clash[]> {
    const { clashes, conflicts } = await this.#predict(projectId);
    const target = this.#store.project(projectId)?.target;
    for (const [id, { head, files }] of conflicts) {
      const task = this.#store.task(id);
      // Anything may have happened to it while Git was being asked.
      if (task?.status !== 'review' || task.head !== head || isConflicted(task) === files.length > 0) continue;
      // This one was held back with a longer story, and what is offered for it already brings the branch in.
      if (task.checkResult?.ok === false && task.checkResult.where === 'merged') continue;
      this.#store.update(id, { note: files.length > 0 ? conflictNote(target!, files) : '' });
    }
    return clashes;
  }

  // Commits never change, so neither do these answers.
  async #cached(key: string, work: () => Promise<string[]>): Promise<string[]> {
    let found = this.#clashCache.get(key);
    if (!found) this.#clashCache.set(key, found = await work());
    return found;
  }

  /** The files in which this commit conflicts with the branch as it is now. */
  async #withBranch(repo: Repo, project: Project, head: string): Promise<string[]> {
    const tip = await repo.resolve(`refs/heads/${project.target}`);
    return await this.#cached(`${tip}!${head}`, async () => (await repo.tryMerge(tip, head)).conflicts);
  }

  /**
   * What could not be merged, worked out before anyone tries: finished tasks that conflict with the
   * branch, and pairs that conflict with each other. Each pair is merged into the branch one after the
   * other, inside Git's object store. Merging the two with each other would not do: work begun before
   * the branch last moved would seem to clash with everything begun after it, when its quarrel is with
   * the branch.
   */
  async #predict(projectId: string): Promise<{ clashes: Clash[]; conflicts: Map<string, { head: string; files: string[] }> }> {
    const project = this.#store.project(projectId);
    if (!project) throw new UserError('Unknown project');
    const repo = await Repo.open(project.path);
    const tasks = this.#store.withStatus('review').filter((t) => t.projectId === projectId && t.head);
    const tip = await repo.resolve(`refs/heads/${project.target}`);
    const conflicts = new Map<string, { head: string; files: string[] }>();
    for (const { id, head } of tasks) conflicts.set(id, { head, files: await this.#withBranch(repo, project, head) });
    const fits = tasks.filter((t) => conflicts.get(t.id)!.files.length === 0);
    const clashes: Clash[] = [];
    for (const [i, a] of fits.entries()) {
      if (i === fits.length - 1) break;
      /** The branch with this task merged into it. */
      const [base] = await this.#cached(`${tip}+${a.head}`, async () => [await repo.commitTree((await repo.tryMerge(tip, a.head)).tree, [tip, a.head], 'Trial merge')]);
      for (const b of fits.slice(i + 1)) {
        const files = await this.#cached(`${base}:${b.head}`, async () => (await repo.tryMerge(base!, b.head)).conflicts);
        if (files.length > 0) clashes.push({ a: a.id, b: b.id, files });
      }
    }
    return { clashes, conflicts };
  }
}
