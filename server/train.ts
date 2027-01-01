import fs from 'node:fs/promises';
import type { CheckResult, Clash, Project, Train, TrainCar } from '../shared/types.ts';
import type { Repo } from './git.ts';
import type { Store } from './store.ts';

type Result = Omit<CheckResult, 'where'>;
interface Link { id: string; commit: string }

export interface TrainContext {
  store: Store;
  repo: Repo;
  project: Project;
  /** The clashes predicted when the train set off, used to name what a held car conflicts with. */
  clashes: Clash[];
  /** A folder of our own in which combinations are checked. Never the user's. */
  scratch: string;
  check(command: string, cwd: string, signal: AbortSignal): Promise<Result>;
  /** The person stopped the train. */
  stop: AbortSignal;
  /** Switchyard is closing. */
  closing: AbortSignal;
}

const AGAIN = 'start the train again';
export const listOf = (names: string[]): string => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/**
 * A combination of `count` changes fails. Find the one that breaks it: the first whose arrival
 * turns a passing combination into a failing one. Every step halves what is left to search, and
 * `check(size)` tests the first `size` changes together, answering null if it was interrupted.
 * Answers how many changes still pass together, and the failing result of adding one more.
 */
export async function findBreaker<R extends { ok: boolean }>(count: number, failed: R, check: (size: number) => Promise<R | null>): Promise<{ passing: number; failed: R } | null> {
  let passing = 0;
  let failing = count;
  while (failing - passing > 1) {
    const middle = (passing + failing) >> 1;
    const result = await check(middle);
    if (!result) return null;
    if (result.ok) passing = middle;
    else { failing = middle; failed = result; }
  }
  return { passing, failed };
}

/**
 * Merge every car that can be merged, in order. All of them are stacked up and checked together
 * first. If that fails, the breaker is found, left in review with the failing output, and the
 * rest go round again. The branch only ever moves to a combination whose check passed.
 */
export async function runTrain(c: TrainContext, id: string): Promise<void> {
  const { store, repo, project } = c;
  let train = store.train(id)!;
  const save = (patch: Partial<Train>): void => { train = { ...train, ...patch }; store.saveTrain(train); };
  const setCar = (taskId: string, patch: Partial<TrainCar>): void => save({ cars: train.cars.map((x) => (x.taskId === taskId ? { ...x, ...patch } : x)) });
  const say = (text: string, ok: boolean | null = null): void => save({ log: [...train.log, { at: Date.now(), text, ok }] });
  const title = (taskId: string): string => `"${train.cars.find((x) => x.taskId === taskId)!.title}"`;
  const interrupted = (): boolean => c.stop.aborted || c.closing.aborted;
  const signal = AbortSignal.any([c.stop, c.closing]);
  const merged: string[] = [];
  let failure = '';

  const hold = (taskId: string, reason: string, note: string, result?: Result): void => {
    store.log({ taskId, kind: 'system', text: `Held back by the merge train. ${reason}.` });
    store.update(taskId, { status: 'review', mergeCommit: '', note, ...(result ? { checkResult: { ...result, where: 'merged' as const } } : {}) });
    setCar(taskId, { state: 'held', reason });
  };

  const holdClashing = (taskId: string, files: string[]): void => {
    const partners = c.clashes.filter((p) => p.a === taskId || p.b === taskId).map((p) => (p.a === taskId ? p.b : p.a)).filter((other) => merged.includes(other)).map(title);
    const where = files.join(', ');
    hold(taskId, `It conflicts with ${partners.length ? listOf(partners) : project.target} in ${where}`,
      `This conflicts with ${project.target} in ${where}${partners.length ? `, now that ${listOf(partners)} ${partners.length > 1 ? 'are' : 'is'} merged` : ''}. Ask the agent to resolve it.`);
    say(`${title(taskId)} conflicts with ${partners.length ? listOf(partners) : project.target} and was held back`, false);
  };

  /** Check the first `size` links together, in the scratch copy. Null means the train was interrupted. */
  const checkAt = async (chain: Link[], size: number, base: string, narrowing: boolean): Promise<Result | null> => {
    const ids = chain.slice(0, size).map((l) => l.id);
    const what = size === 1 ? title(ids[0]!) : narrowing ? `the first ${size} changes` : `${size} changes together`;
    const first = store.task(ids[0]!)!;
    // A lone change that already starts from the branch's tip is exactly what its own check tested.
    if (size === 1 && train.checks.length === 1 && first.check === train.checks[0] && first.checkResult?.ok && first.checkResult.where === 'branch' && await repo.mergeBase(base, first.head) === base) {
      say(`${what} is exactly what its own check passed`, true);
      return { ok: true, output: '', ms: 0 };
    }
    save({ checking: ids, doing: narrowing ? `Finding the change that broke it: checking ${what}` : `Checking ${what}` });
    let result: Result = { ok: true, output: '', ms: 0 };
    if (train.checks.length > 0) {
      // A crash during an earlier train can leave this copy behind, and Git will not reuse the folder.
      await repo.removeWorktree(c.scratch);
      await fs.rm(c.scratch, { recursive: true, force: true });
      await repo.addDetached(c.scratch, chain[size - 1]!.commit);
      try {
        const outputs: string[] = [];
        for (const command of train.checks) {
          const one = await c.check(command, c.scratch, signal);
          outputs.push(train.checks.length > 1 ? `$ ${command}\n${one.output}` : one.output);
          result = { ...one, output: outputs.join('\n\n'), ms: result.ms + one.ms };
          if (!one.ok) break;
        }
      } finally {
        await repo.removeWorktree(c.scratch);
      }
    }
    save({ checking: [], hosts: result.hosts });
    if (interrupted()) return null;
    say(`The check ${result.ok ? 'passed' : 'failed'} on ${what}`, result.ok);
    return result;
  };

  try {
    let accepted = await repo.resolve(`refs/heads/${project.target}`);
    /** Move the branch to the first `count` links, which were checked together and passed. */
    const land = async (chain: Link[], count: number): Promise<void> => {
      if (count === 0) return;
      const links = chain.slice(0, count);
      // Written down first, so that a crash right after the branch moves can still be understood.
      for (const link of links) store.update(link.id, { mergeCommit: link.commit });
      await repo.advance(project.target, accepted, links.at(-1)!.commit, AGAIN);
      accepted = links.at(-1)!.commit;
      for (const link of links) {
        store.log({ taskId: link.id, kind: 'system', text: `Merged into ${project.target} by the merge train` });
        store.update(link.id, { status: 'merged', note: '', finishedAt: Date.now() });
        merged.push(link.id);
        setCar(link.id, { state: 'merged', reason: '' });
      }
      say(count === 1 ? `Merged ${title(links[0]!.id)} into ${project.target}` : `Merged ${count} changes into ${project.target}`, true);
      for (const link of links) { const task = store.task(link.id)!; await repo.removeWorktree(task.worktree, task.branch); }
    };

    let pending = train.cars.map((x) => x.taskId);
    while (pending.length > 0 && !interrupted()) {
      // Stack every change that still merges cleanly on top of the one before it. Nothing is checked out.
      const chain: Link[] = [];
      const clashing = new Map<string, string[]>();
      let tip = accepted;
      for (const taskId of pending) {
        const task = store.task(taskId)!;
        const { tree, conflicts } = await repo.tryMerge(tip, task.head);
        if (conflicts.length > 0) { clashing.set(taskId, conflicts); continue; }
        tip = await repo.commitTree(tree, [tip, task.head], `Merge "${task.title}"`);
        chain.push({ id: taskId, commit: tip });
      }
      if (chain.length === 0) {
        for (const [taskId, files] of clashing) holdClashing(taskId, files);
        break;
      }
      const base = accepted;
      const whole = await checkAt(chain, chain.length, base, false);
      if (!whole) break;
      if (whole.ok) {
        await land(chain, chain.length);
        // What clashed did so with changes that are now on the branch.
        for (const [taskId, files] of clashing) holdClashing(taskId, files);
        break;
      }
      const found = await findBreaker(chain.length, whole, (size) => checkAt(chain, size, base, true));
      if (!found) break;
      await land(chain, found.passing);
      const breaker = chain[found.passing]!.id;
      hold(breaker, `The check fails once it is combined with ${merged.length ? listOf(merged.map(title)) : project.target}`,
        `This works alone, but the check fails once it is combined with ${merged.length ? `${listOf(merged.map(title))}, merged just before it` : project.target}. The merge train left it behind and carried on.`, found.failed);
      say(`${title(breaker)} breaks the combination and was held back`, false);
      // Everything behind the breaker goes round again without it, and so does what clashed with the stack it was part of.
      const rest = new Set([...chain.slice(found.passing + 1).map((l) => l.id), ...clashing.keys()]);
      pending = pending.filter((taskId) => rest.has(taskId));
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }

  const undecided = train.cars.filter((x) => x.state === 'waiting');
  const reason = failure ? 'The train could not go on' : c.closing.aborted ? 'Switchyard was closed first' : 'The train was stopped first';
  const note = failure || (c.closing.aborted ? `Switchyard was closed during the merge train. ${AGAIN[0]!.toUpperCase()}${AGAIN.slice(1)}.` : 'The merge train was stopped before this was checked.');
  for (const car of undecided) {
    if (store.task(car.taskId)!.status === 'merging') store.update(car.taskId, { status: 'review', mergeCommit: '', note });
    setCar(car.taskId, { state: 'left', reason });
  }
  save({
    status: undecided.length === 0 ? 'arrived' : failure || c.closing.aborted ? 'aborted' : 'stopped', checking: [], doing: '', finishedAt: Date.now(),
    note: undecided.length === 0 ? '' : failure || (c.closing.aborted ? 'Switchyard was closed while the train was running.' : 'You stopped the train.'),
  });
}
