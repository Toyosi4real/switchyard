import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Engine, checkMinutes } from '../server/engine.ts';
import { Repo, unopened } from '../server/git.ts';
import { lendPackages, takeBackPackages } from '../server/packages.ts';
import { FIX_CHECK, FORCE } from '../shared/types.ts';
import type { AgentContext } from '../server/agents/agent.ts';
import { canSandbox } from '../server/process.ts';
import { git, hang, setup, write } from './helpers.ts';

const read = (dir: string, file: string): Promise<string> => fs.readFile(path.join(dir, file), 'utf8');

test('work stays out of the user\'s folder until it is approved', async (t) => {
  const { repo, engine, add, until } = await setup(t);
  const task = add(write('a.txt', 'changed\n'));
  const done = await until(task.id, 'review');
  assert.equal(await read(repo, 'a.txt'), 'one\ntwo\nthree\n');
  assert.deepEqual(done.stats, { files: 1, additions: 1, deletions: 3 });
  assert.equal((await engine.diff(task.id))[0]!.path, 'a.txt');
  await engine.act(task.id, 'approve');
  assert.equal(await read(repo, 'a.txt'), 'changed\n');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal((await engine.diff(task.id)).length, 1, 'the change can still be read after merging');
  assert.equal(git(repo, 'branch', '--list', 'switchyard/*'), '');
  await assert.rejects(fs.access(task.worktree));
});

test('a project path may start with ~ for the home folder', async (t) => {
  const { root, engine, project } = await setup(t);
  const { HOME } = process.env;
  t.after(() => { process.env.HOME = HOME; });
  process.env.HOME = root;
  assert.equal((await engine.addProject(' ~/repo ')).id, project.id);
  await assert.rejects(engine.addProject('~other/repo'), /full path/);
});

test('explains why a folder cannot be opened as a project', async (t) => {
  const { root, repo, store, engine, project } = await setup(t);
  await assert.rejects(engine.addProject('repo'), /full path/);
  await assert.rejects(engine.addProject(''), /full path/);
  await assert.rejects(engine.addProject(root), /not a Git repository/);
  await assert.rejects(engine.addProject(path.join(root, 'nowhere')), /no folder at .*nowhere/);
  git(root, 'init', '-q', '--bare', 'bare.git');
  await assert.rejects(engine.addProject(path.join(root, 'bare.git')), /no files checked out/);
  assert.match(unopened("fatal: detected dubious ownership in repository at '/srv/app'", '/srv/app'), /safe\.directory '\/srv\/app'$/);
  const empty = path.join(root, 'empty');
  await fs.mkdir(empty);
  git(empty, 'init', '-q', '-b', 'main');
  await assert.rejects(engine.addProject(empty), /main has no commits yet/);
  await assert.rejects(engine.addProject(repo, 'no-such-branch'), /no branch called no-such-branch/);
  await assert.rejects(engine.addProject(repo, '--all'), /no branch called --all/);
  git(repo, 'branch', 'release');
  const release = await engine.addProject(repo, ' release ');
  assert.equal(release.target, 'release');
  assert.notEqual(release.id, project.id, 'the same folder with another branch is another project');
  assert.equal((await engine.addProject(repo, 'release')).id, release.id);
  await fs.mkdir(path.join(repo, 'sub'));
  assert.equal((await engine.addProject(path.join(repo, 'sub'))).id, project.id, 'a folder inside a project is that project');
  git(repo, 'checkout', '-q', '--detach');
  await assert.rejects(engine.addProject(repo), /Check out a branch/);
  assert.equal(store.projects().length, 2);
});

test('runs only as many agents as allowed, then starts the next', async (t) => {
  const { store, engine, add, until } = await setup(t);
  engine.setParallel(2);
  const [a, b, c] = [add(hang), add(hang), add(hang)];
  await until(b.id, 'running');
  assert.equal(store.task(c.id)!.status, 'queued');
  await engine.act(a.id, 'cancel');
  await until(c.id, 'running');
  assert.equal(store.withStatus('running').length, 2);
});

test('several agents can start in the same repository at once', async (t) => {
  const { engine, add, until } = await setup(t);
  engine.setParallel(8);
  const tasks = Array.from({ length: 8 }, (_, i) => add(write(`new${i}.txt`, 'x')));
  await Promise.all(tasks.map((x) => until(x.id, 'review')));
  await Promise.all(tasks.map((x) => engine.act(x.id, 'approve')));
  for (const x of tasks) await until(x.id, 'merged');
});

test('waits for a worktree that another program is still creating', async (t) => {
  const { root, repo } = await setup(t);
  const half = path.join(repo, '.git/worktrees/half');
  await fs.mkdir(half, { recursive: true });
  for (const [file, text] of [['gitdir', path.join(root, 'half/.git')], ['HEAD', 'ref: refs/heads/half'], ['commondir', '']] as const) await fs.writeFile(path.join(half, file), text);
  assert.throws(() => git(repo, 'worktree', 'add', '-q', '--detach', path.join(root, 'plain')), /commondir/);
  const adding = (await Repo.open(repo)).addDetached(path.join(root, 'mine'), 'main');
  await sleep(60);
  await fs.writeFile(path.join(half, 'commondir'), '../..\n');
  await adding;
  assert.equal(await read(path.join(root, 'mine'), 'b.txt'), 'bee\n');
});

test('works in a repository that links its worktrees with relative paths', async (t) => {
  const { repo, engine, add, until } = await setup(t);
  git(repo, 'config', 'worktree.useRelativePaths', 'true');
  const task = add(write('a.txt', 'agent\n'));
  assert.equal((await until(task.id, 'review', 'failed')).note, '');
  await engine.act(task.id, 'approve');
  assert.equal(await read(repo, 'a.txt'), 'agent\n');
});

test('merging never overwrites the user\'s uncommitted work', async (t) => {
  const { repo, engine, store, add, until } = await setup(t);
  const task = add(write('a.txt', 'agent\n'));
  await until(task.id, 'review');
  await fs.writeFile(path.join(repo, 'b.txt'), 'my own edit\n');
  await engine.act(task.id, 'approve');
  assert.equal(store.task(task.id)!.status, 'review');
  assert.match(store.task(task.id)!.note, /uncommitted changes/);
  assert.equal(await read(repo, 'b.txt'), 'my own edit\n');
  git(repo, 'commit', '-qam', 'mine');
  await engine.act(task.id, 'approve');
  assert.equal(await read(repo, 'a.txt'), 'agent\n');
  assert.equal(await read(repo, 'b.txt'), 'my own edit\n');
});

test('merging waits for the user to finish rebasing the branch', async (t) => {
  const { repo, engine, store, add, until } = await setup(t);
  const task = add(write('a.txt', 'agent\n'));
  await until(task.id, 'review');
  await fs.writeFile(path.join(repo, 'b.txt'), 'mine\n');
  git(repo, 'commit', '-qam', 'mine');
  const before = git(repo, 'rev-parse', 'main');
  // Stops to let the last commit be edited, as an interactive rebase does.
  git(repo, '-c', "sequence.editor=sed -i.bak 's/^pick/edit/'", 'rebase', '-q', '-i', 'HEAD^');
  await engine.act(task.id, 'approve');
  assert.match(store.task(task.id)!.note, /in the middle of rebasing main/);
  await assert.rejects(engine.startTrain(task.projectId, [task.id]), /rebasing main/);
  assert.equal(git(repo, 'rev-parse', 'main'), before);
  git(repo, 'rebase', '--continue');
  await engine.act(task.id, 'approve');
  assert.equal(store.task(task.id)!.status, 'merged');
});

test('merging leaves an untracked file of the same name alone', async (t) => {
  const { repo, engine, store, add, until } = await setup(t);
  const task = add(write('new.txt', 'agent\n'));
  await until(task.id, 'review');
  await fs.writeFile(path.join(repo, 'new.txt'), 'mine\n');
  await engine.act(task.id, 'approve');
  assert.equal(store.task(task.id)!.status, 'review');
  assert.equal(await read(repo, 'new.txt'), 'mine\n');
});

test('merges into a branch that is not checked out', async (t) => {
  const { repo, engine, add, until } = await setup(t);
  const task = add(write('a.txt', 'agent\n'));
  await until(task.id, 'review');
  git(repo, 'checkout', '-q', '-b', 'elsewhere');
  await engine.act(task.id, 'approve');
  assert.equal(git(repo, 'show', 'main:a.txt'), 'agent');
  assert.equal(await read(repo, 'a.txt'), 'one\ntwo\nthree\n');
});

test('merges into a branch that shares its name with a tag', async (t) => {
  const { repo, engine, store, add, until } = await setup(t);
  // Git reads a bare name as the tag first, so the branch must always be named in full.
  git(repo, 'tag', 'main');
  await fs.writeFile(path.join(repo, 'b.txt'), 'later\n');
  git(repo, 'commit', '-qam', 'later');
  const task = add(write('a.txt', 'agent\n'));
  await until(task.id, 'review');
  await engine.act(task.id, 'approve');
  assert.equal(store.task(task.id)!.note, '');
  assert.equal(store.task(task.id)!.status, 'merged');
  assert.equal(await read(repo, 'a.txt'), 'agent\n');
});

test('predicts clashes, refuses the second merge, and lets the agent resolve it', async (t) => {
  const { repo, engine, store, agent, add, until } = await setup(t);
  const a = add(write('a.txt', 'one\nA\nthree\n'));
  const b = add(async (c) => {
    const text = c.task.resolving.length ? 'one\nA and B\nthree\n' : 'one\nB\nthree\n';
    await write('a.txt', text)(c);
  });
  const c = add(write('b.txt', 'sea\n'));
  await Promise.all([a, b, c].map((x) => until(x.id, 'review')));
  assert.deepEqual(await engine.clashes(a.projectId), [{ a: a.id, b: b.id, files: ['a.txt'] }]);
  await engine.act(a.id, 'approve');
  await engine.act(b.id, 'approve');
  assert.match(store.task(b.id)!.note, /conflicts with main in a\.txt/);
  await engine.act(b.id, 'resolve');
  await until(b.id, 'review');
  assert.match(agent.prompts.at(-1)!.prompt, /conflict markers: a\.txt/);
  await engine.act(b.id, 'approve');
  assert.equal(await read(repo, 'a.txt'), 'one\nA and B\nthree\n');
});

test('work that conflicts with the branch is not said to clash with every newer task', async (t) => {
  const { engine, add, until } = await setup(t);
  const [first, second] = [add(write('a.txt', 'one\nA\nthree\n')), add(write('a.txt', 'one\nB\nthree\n'))];
  await until(first.id, 'review');
  await until(second.id, 'review');
  await engine.act(first.id, 'approve');
  // Started from the branch as it is now, and touching another file entirely.
  const newer = add(write('b.txt', 'sea\n'));
  await until(newer.id, 'review');
  assert.deepEqual(await engine.clashes(newer.projectId), [], 'the older change conflicts with what was merged, not with the newer task');

  // Two changes that only clash with each other are still found when the branch has moved on.
  const rival = add(write('b.txt', 'bay\n'));
  await until(rival.id, 'review');
  assert.deepEqual(await engine.clashes(newer.projectId), [{ a: newer.id, b: rival.id, files: ['b.txt'] }]);
});

test('work that no longer fits the branch is marked before anyone tries to merge it', async (t) => {
  const { repo, engine, store, project, add, until } = await setup(t);
  const [a, b, c] = [add(write('a.txt', 'one\nA\nthree\n')), add(write('a.txt', 'one\nB\nthree\n')), add(write('b.txt', 'sea\n'))];
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const late = add(async (x) => { await gate; await write('a.txt', 'one\nlate\nthree\n')(x); });
  for (const x of [a, b, c]) await until(x.id, 'review');
  const before = git(repo, 'rev-parse', 'main');
  await engine.act(a.id, 'approve');
  assert.equal(store.task(b.id)!.note, 'This conflicts with main in a.txt. Ask the agent to resolve it.');
  assert.equal(store.task(c.id)!.note, '', 'what still fits is left alone');
  release();
  assert.match((await until(late.id, 'review')).note, /^This conflicts with main in a\.txt/, 'work that finishes after the branch moved says so from the start');

  // The person takes the merge back in their own terminal.
  git(repo, 'reset', '-q', '--hard', before);
  await engine.clashes(project.id);
  assert.deepEqual([store.task(b.id)!.note, store.task(late.id)!.note], ['', '']);
  // And commits something of their own that gets in the way.
  await fs.writeFile(path.join(repo, 'b.txt'), 'mine\n');
  git(repo, 'commit', '-qam', 'mine');
  await engine.clashes(project.id);
  assert.match(store.task(c.id)!.note, /^This conflicts with main in b\.txt/);
});

test('the demo agent makes its prepared revision once, and says so when it has nothing more to change', async (t) => {
  const { DemoAgent } = await import('../server/agents/demo.ts');
  const { store, dataDir, until } = await setup(t);
  const demo = new DemoAgent(0);
  const engine = new Engine({ store, dataDir, agents: { claude: demo, demo } });
  t.after(() => engine.shutdown());
  const project = await engine.addSample();
  const [quantities, discounts] = store.tasks().filter((x) => x.projectId === project.id);
  for (const x of store.tasks()) await until(x.id, 'review');
  const last = (id: string): string => store.activity(id).findLast((a) => a.kind === 'say')!.text;
  const revise = async (id: string): Promise<string> => { await engine.act(id, 'revise', 'Say more in the README'); return (await until(id, 'review')).head; };
  const before = store.task(discounts!.id)!.head;
  const once = await revise(quantities!.id);
  assert.match(last(quantities!.id), /take another look/);
  assert.equal(await revise(quantities!.id), once, 'the same line is not added again');
  assert.match(last(quantities!.id), /nothing changed/);
  assert.equal(await revise(discounts!.id), before);
  assert.match(last(discounts!.id), /nothing changed/);
});

test('unfinished work can be looked at without disturbing it', async (t) => {
  const { repo, engine, store, add, until, started } = await setup(t);
  let go = (): void => {};
  const wait = () => new Promise<void>((resolve) => { go = resolve; });
  const task = add(async (c) => {
    if (c.resume) return void await write('b.txt', 'sea\n')(c);
    await write('a.txt', 'one\nTWO\nthree\n')(c);
    await write('new.txt', 'hello\n')(c);
    c.report({ kind: 'tool', tool: 'Write', text: '', file: 'new.txt' });
    await Promise.race([wait(), hang(c)]);
  });
  const paths = async (): Promise<string[]> => (await engine.diff(task.id)).map((f) => `${f.change} ${f.path} +${f.additions} -${f.deletions}`);
  await started(task.id);
  while (store.activity(task.id).length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
  const status = (): string => git(store.task(task.id)!.worktree, 'status', '--porcelain');
  const before = status();
  assert.deepEqual(await paths(), ['modified a.txt +1 -1', 'added new.txt +1 -0'], 'while it works');
  assert.equal(status(), before, 'the copy and its index are as they were');
  await engine.act(task.id, 'cancel');
  // As after a crash during a check: the link belongs to us, not to the work.
  await fs.mkdir(path.join(repo, 'node_modules'));
  await fs.symlink(path.join(repo, 'node_modules'), path.join(task.worktree, 'node_modules'));
  assert.deepEqual(await paths(), ['modified a.txt +1 -1', 'added new.txt +1 -0'], 'and after it was stopped');
  await until(task.id, 'cancelled');
  await engine.act(task.id, 'retry');
  await until(task.id, 'review');
  assert.deepEqual(await paths(), ['modified a.txt +1 -1', 'modified b.txt +1 -1', 'added new.txt +1 -0']);
  const queued = add(async () => { throw new Error('broken'); });
  assert.deepEqual(await engine.diff(queued.id), []);
  await until(queued.id, 'failed');
  assert.deepEqual(await engine.diff(queued.id), []);
});

test('while conflicts are being resolved, only the change itself is shown', async (t) => {
  const { engine, add, until, started } = await setup(t);
  const a = add(write('a.txt', 'one\nA\nthree\n'));
  const b = add(async (c) => { if (c.resume) await hang(c); else await write('a.txt', 'one\nB\nthree\n')(c); });
  const c = add(write('b.txt', 'sea\n'));
  for (const x of [a, b, c]) await until(x.id, 'review');
  await engine.act(c.id, 'approve');
  await engine.act(a.id, 'approve');
  await engine.act(b.id, 'resolve');
  await started(b.id, 2);
  assert.deepEqual((await engine.diff(b.id)).map((f) => f.path), ['a.txt'], 'and not b.txt, which another task changed');
});

test('a resolution Git remembers from before does not get in the way of the agent', async (t) => {
  const { repo, engine, store, agent, add, until } = await setup(t);
  // The person has been through the very same conflict, and Git was told to remember and reuse the answer.
  for (const [key, value] of [['rerere.enabled', 'true'], ['rerere.autoupdate', 'true']] as const) git(repo, 'config', key, value);
  git(repo, 'checkout', '-qb', 'rehearsal');
  await fs.writeFile(path.join(repo, 'a.txt'), 'agent\n');
  git(repo, 'commit', '-qam', 'theirs');
  git(repo, 'checkout', '-qb', 'other', 'main');
  await fs.writeFile(path.join(repo, 'a.txt'), 'mine\n');
  git(repo, 'commit', '-qam', 'mine');
  const merge = (): void => { try { git(repo, 'merge', '-q', 'other'); } catch { /* it conflicts */ } };
  git(repo, 'checkout', '-q', 'rehearsal');
  merge();
  await fs.writeFile(path.join(repo, 'a.txt'), 'old answer\n');
  git(repo, 'commit', '-qam', 'resolved');
  git(repo, 'checkout', '-q', 'main');

  const task = add(async (c) => { await write('a.txt', c.resume ? 'both\n' : 'agent\n')(c); });
  await until(task.id, 'review');
  await fs.writeFile(path.join(repo, 'a.txt'), 'mine\n');
  git(repo, 'commit', '-qam', 'mine');
  await engine.clashes(task.projectId);
  await engine.act(task.id, 'resolve');
  await until(task.id, 'review');
  assert.match(agent.prompts.at(-1)!.prompt, /conflict markers: a\.txt/);
  await engine.act(task.id, 'approve');
  assert.equal(store.task(task.id)!.status, 'merged');
  assert.equal(await read(repo, 'a.txt'), 'both\n');
});

test('leftover conflict markers are caught', async (t) => {
  const { engine, add, until } = await setup(t);
  const a = add(write('a.txt', 'one\nA\nthree\n'));
  const b = add(async (c) => { if (!c.resume) await write('a.txt', 'one\nB\nthree\n')(c); });
  await Promise.all([a, b].map((x) => until(x.id, 'review')));
  await engine.act(a.id, 'approve');
  await engine.act(b.id, 'resolve');
  assert.match((await until(b.id, 'failed')).note, /still in a\.txt/);
});

test('catches two changes that pass alone but break together', async (t) => {
  const { repo, engine, store, add, until } = await setup(t);
  const check = 'test ! -e x.txt || test ! -e y.txt';
  const x = add(write('x.txt', ''), { check });
  const y = add(write('y.txt', ''), { check });
  assert.equal((await until(x.id, 'review')).checkResult!.ok, true);
  assert.equal((await until(y.id, 'review')).checkResult!.ok, true);
  await Promise.all([engine.act(x.id, 'approve'), engine.act(y.id, 'approve')]);
  assert.equal(store.task(x.id)!.status, 'merged');
  assert.equal(store.task(y.id)!.status, 'review');
  assert.match(store.task(y.id)!.note, /works alone/);
  assert.equal(store.task(y.id)!.checkResult!.where, 'merged');
  await assert.rejects(fs.access(path.join(repo, 'y.txt')));
  await assert.rejects(engine.act(y.id, 'recheck'), /on this change alone would not show that/, 'alone it would pass, and look ready');
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 2);
});

test('a merge works even when a crash left an earlier trial copy behind', async (t) => {
  const { repo, dataDir, engine, store, add, until } = await setup(t);
  const first = add(write('b.txt', 'changed\n'));
  const task = add(write('a.txt', 'changed\n'), { check: 'true' });
  await until(first.id, 'review');
  await until(task.id, 'review');
  await engine.act(first.id, 'approve');
  const trial = path.join(dataDir, 'worktrees', `merge-${task.id}`);
  await (await Repo.open(repo)).addDetached(trial, 'main');
  await engine.act(task.id, 'approve');
  assert.equal(store.task(task.id)!.status, 'merged', store.task(task.id)!.note);
  await assert.rejects(fs.access(trial));
  // The same, when only the folder survived and Git no longer knows it.
  const second = add(write('b.txt', 'again\n'));
  const third = add(write('a.txt', 'again\n'), { check: 'true' });
  await until(second.id, 'review');
  await until(third.id, 'review');
  await engine.act(second.id, 'approve');
  await fs.mkdir(path.join(dataDir, 'worktrees', `merge-${third.id}`));
  await fs.writeFile(path.join(dataDir, 'worktrees', `merge-${third.id}`, 'stale.txt'), 'x');
  await engine.act(third.id, 'approve');
  assert.equal(store.task(third.id)!.status, 'merged', store.task(third.id)!.note);
});

test('a merge can be stopped while its result is checked or while it waits for its turn', async (t) => {
  const { repo, engine, store, project, add, until } = await setup(t);
  // Ends at once in the copy of the task, and never in the merged result.
  const check = 'test ! -f later.txt || sleep 100';
  const [first, second] = [add(write('a.txt', 'first\n'), { check }), add(write('b.txt', 'second\n'), { check })];
  await until(first.id, 'review');
  await until(second.id, 'review');
  await fs.writeFile(path.join(repo, 'later.txt'), '');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'later');
  const before = git(repo, 'rev-parse', 'main');
  const merges = [engine.act(first.id, 'approve'), engine.act(second.id, 'approve')];
  const trial = path.join(path.dirname(first.worktree), `merge-${first.id}`);
  while (!await fs.access(trial).then(() => true, () => false)) await sleep(10);
  await engine.act(second.id, 'cancel');
  await engine.act(first.id, 'cancel');
  await Promise.all(merges);
  for (const { id } of [first, second]) {
    const task = store.task(id)!;
    assert.equal(task.status, 'review');
    assert.match(task.note, /You stopped the merge/);
    assert.equal(task.checkResult!.ok, true, 'a check that was stopped has not failed');
  }
  assert.equal(git(repo, 'rev-parse', 'main'), before);
  const { id } = await engine.startTrain(project.id, [first.id]);
  await assert.rejects(engine.act(first.id, 'cancel'), /Stop the train instead/);
  engine.stopTrain(id);
  await engine.idle(project.id);
});

test('closing does not wait for a check on the merged result', async (t) => {
  const { repo, dataDir, engine, store, add, until } = await setup(t);
  const first = add(write('b.txt', 'changed\n'));
  const task = add(write('a.txt', 'changed\n'), { check: 'case "$PWD" in *merge-*) sleep 30;; esac' });
  await until(first.id, 'review');
  await until(task.id, 'review');
  await engine.act(first.id, 'approve');
  const approving = engine.act(task.id, 'approve');
  const trial = path.join(dataDir, 'worktrees', `merge-${task.id}`);
  while (!await fs.access(path.join(trial, 'a.txt')).then(() => true, () => false)) await sleep(10);
  const started = Date.now();
  await engine.shutdown();
  await approving;
  assert.ok(Date.now() - started < 5000);
  assert.equal(store.task(task.id)!.status, 'review');
  assert.match(store.task(task.id)!.note, /closed/);
  assert.equal(await read(repo, 'a.txt'), 'one\ntwo\nthree\n');
  await assert.rejects(fs.access(trial));
});

test('work that fails its check is only merged when the person insists', async (t) => {
  const { repo, engine, store, add, until } = await setup(t);
  const task = add(write('a.txt', 'broken\n'), { check: 'exit 1' });
  assert.equal((await until(task.id, 'review')).checkResult!.ok, false);
  await assert.rejects(engine.act(task.id, 'approve'), /check failed/);
  assert.equal(await read(repo, 'a.txt'), 'one\ntwo\nthree\n');
  await engine.act(task.id, 'approve', FORCE);
  assert.equal(store.task(task.id)!.status, 'merged');
});

test('review comments continue the same conversation', async (t) => {
  const { engine, agent, add, until } = await setup(t);
  const task = add(async (c) => write('a.txt', c.resume ? 'second\n' : 'first\n')(c));
  const first = await until(task.id, 'review');
  await engine.act(task.id, 'revise', 'a.txt:1 say second');
  const second = await until(task.id, 'review');
  assert.deepEqual(agent.prompts.at(-1), { prompt: 'a.txt:1 say second', resume: true });
  assert.equal(second.sessionId, first.sessionId);
  assert.notEqual(second.head, first.head);
  assert.equal(second.costUsd, 0.02);
});

test('a message sent to an agent that never started does not replace the instructions', async (t) => {
  const { store, dataDir, agent, project, until } = await setup(t);
  const missing = { run: async () => ({ ok: false, costUsd: 0, error: 'Claude Code is not installed' }) };
  const engine = new Engine({ store, dataDir, agents: { claude: missing, demo: agent } });
  t.after(() => engine.shutdown());
  agent.behaviour.late = write('a.txt', 'x\n');
  const task = engine.addTask({ projectId: project.id, title: 'Late', prompt: 'Add the login page', agent: 'claude', model: 'late', check: '', budgetUsd: 1 });
  assert.equal((await until(task.id, 'failed')).runs, 0);
  store.update(task.id, { agent: 'demo' }); // it was installed meanwhile
  await engine.act(task.id, 'revise', 'Keep the old address working');
  await until(task.id, 'review');
  assert.deepEqual(agent.prompts, [{ prompt: 'Add the login page\n\nKeep the old address working', resume: false }]);
});

test('a lost conversation is replaced by a new one that knows the task and what was asked', async (t) => {
  const { engine, store, agent, add, until } = await setup(t);
  const task = add(async (c) => {
    if (c.resume) return { ok: false, costUsd: 0, error: 'No conversation found', lost: true };
    await write('a.txt', c.prompt.includes('Use a digit') ? '2\n' : 'two\n')(c);
  }, { prompt: 'Write a number' });
  const first = await until(task.id, 'review');
  await engine.act(task.id, 'revise', 'Use a digit');
  const second = await until(task.id, 'review', 'failed');
  assert.equal(second.status, 'review', second.note);
  assert.notEqual(second.sessionId, first.sessionId);
  assert.match(agent.prompts.at(-1)!.prompt, /^Write a number\n\nWork on this has already begun[^]*Use a digit$/);
  assert.deepEqual([second.earlierCostUsd, second.costUsd], [0.01, 0.02]);
  assert.match(store.activity(task.id).map((a) => a.text).join('\n'), /no longer exists, so the agent starts a new one/);
});

test('an agent that was stopped can be told to go about it differently', async (t) => {
  const { engine, store, agent, add, until, started } = await setup(t);
  const task = add(async (c) => { if (c.resume && c.prompt.includes('sorted')) await write('a.txt', 'x\n')(c); else await hang(c); });
  await started(task.id);
  await engine.act(task.id, 'cancel');
  await engine.act(task.id, 'revise', 'Use a map instead');
  while (agent.prompts.length < 2) await sleep(5);
  assert.deepEqual(agent.prompts[1], { prompt: 'Use a map instead', resume: true });
  await engine.act(task.id, 'cancel');
  await engine.act(task.id, 'revise', 'And keep it sorted');
  await until(task.id, 'review');
  assert.equal(agent.prompts[2]!.prompt, 'Use a map instead\n\nAnd keep it sorted', 'the first message may not have reached it');
  assert.equal(store.task(task.id)!.followUp, '');
});

test('cancel, continue and discard', async (t) => {
  const { repo, engine, agent, add, started } = await setup(t);
  const task = add(hang);
  await started(task.id);
  await engine.act(task.id, 'cancel');
  await engine.act(task.id, 'retry');
  await started(task.id, 2);
  assert.equal(agent.prompts.at(-1)!.resume, true);
  await assert.rejects(engine.act(task.id, 'approve'), /no longer possible/);
  await engine.act(task.id, 'cancel');
  await engine.act(task.id, 'discard');
  assert.equal(git(repo, 'branch', '--list', 'switchyard/*'), '');
  await assert.rejects(fs.access(task.worktree));
});

test('continuing after only the check was stopped runs the check again, not the agent', async (t) => {
  const { root, engine, store, agent, add, until } = await setup(t);
  const go = path.join(root, 'go');
  const task = add(write('a.txt', 'done\n'), { check: `test -f ${go} || sleep 30` });
  const { head } = await until(task.id, 'checking');
  await engine.act(task.id, 'cancel');
  await fs.writeFile(go, '');
  await engine.act(task.id, 'retry');
  const done = await until(task.id, 'review', 'failed');
  assert.equal(done.checkResult?.ok, true, done.note);
  assert.equal(agent.prompts.length, 1, 'the agent was not paid to look at finished work');
  assert.deepEqual([done.head, done.runs, done.costUsd], [head, 1, 0.01]);
  assert.match(store.activity(task.id).map((a) => a.text).join('\n'), /only the check is run again/);

  // Anything left to do, such as a request from the person, still goes to the agent.
  await engine.act(task.id, 'revise', 'one more thing');
  await until(task.id, 'review');
  assert.equal(agent.prompts.length, 2);
});

test('removing a project forgets its tasks and unmerged work, and leaves the folder alone', async (t) => {
  const { repo, dataDir, store, engine, project, add, until, started } = await setup(t);
  const [merged, waiting, working] = [add(write('a.txt', 'merged\n')), add(write('b.txt', 'never merged\n')), add(hang)];
  await until(merged.id, 'review');
  await until(waiting.id, 'review');
  await engine.act(merged.id, 'approve');
  await started(working.id);
  await assert.rejects(engine.removeProject(project.id), /"Task m2" is still at work in this project\. Stop it or wait/);
  assert.equal(store.projects().length, 1, 'a refusal changes nothing');
  await engine.act(working.id, 'cancel');

  const events: string[] = [];
  const stop = store.subscribe(store.lastSeq(), (e) => events.push(e.type));
  await engine.removeProject(project.id);
  stop();
  assert.equal(events.at(-1), 'removed');
  assert.deepEqual([store.projects(), store.tasks(), store.trains(), store.activity(waiting.id)], [[], [], [], []]);
  assert.equal(git(repo, 'branch', '--list', 'switchyard/*'), '', 'no branch of ours is left in the repository');
  assert.deepEqual(await fs.readdir(path.join(dataDir, 'worktrees')), []);
  assert.equal(await read(repo, 'a.txt'), 'merged\n', 'what was merged stays merged');
  assert.equal(await read(repo, 'b.txt'), 'bee\n');
  await assert.rejects(engine.removeProject(project.id), /Unknown project/);
  assert.equal((await engine.addProject(repo)).name, 'repo', 'it can be opened again');
});

test('removing the sample project deletes the sample itself', async (t) => {
  const { store, dataDir, engine } = await setup(t);
  const sample = await engine.addSample();
  await fs.access(path.join(sample.path, 'package.json'));
  for (const task of store.tasks().filter((x) => x.projectId === sample.id)) await engine.act(task.id, 'cancel');
  await engine.removeProject(sample.id);
  await assert.rejects(fs.access(sample.path));
  assert.deepEqual(await fs.readdir(path.join(dataDir, 'samples')), []);
  assert.equal(store.projects().length, 1, 'the other project is untouched');
});

test('what a check writes does not become part of the change', async (t) => {
  const { engine, store, add, until } = await setup(t);
  const task = add(async (c) => { await write('a.txt', c.resume ? 'second\n' : 'first\n')(c); }, { check: 'echo report > report.txt; echo changed > b.txt' });
  const first = await until(task.id, 'review');
  assert.equal(first.checkResult!.ok, true);
  await engine.act(task.id, 'revise', 'again');
  await until(task.id, 'queued', 'running', 'checking');
  await until(task.id, 'review');
  assert.notEqual(store.task(task.id)!.head, first.head);
  assert.deepEqual((await engine.diff(task.id)).map((f) => f.path), ['a.txt']);
});

test('a failed check can be run again without starting the agent', async (t) => {
  const { root, repo, engine, store, agent, add, until } = await setup(t);
  const fixed = path.join(root, 'fixed');
  // The check also leaves a file behind, as a coverage report would, which must not be mistaken for unfinished work.
  const task = add(write('a.txt', 'done\n'), { check: `touch report.txt; test -f ${fixed}` });
  const first = await until(task.id, 'review');
  assert.equal(first.checkResult!.ok, false);
  await fs.writeFile(fixed, '');
  await engine.act(task.id, 'recheck');
  const second = await until(task.id, 'review', 'failed');
  assert.equal(second.checkResult?.ok, true, second.note);
  assert.deepEqual([agent.prompts.length, second.runs, second.costUsd, second.head], [1, 1, 0.01, first.head]);
  assert.match(store.activity(task.id).map((a) => a.text).join('\n'), /Running the check again on the same work\nThe check passed/);
  await engine.act(task.id, 'approve');
  assert.equal(await read(repo, 'a.txt'), 'done\n');

  const plain = add(write('b.txt', 'x\n'));
  await until(plain.id, 'review');
  await assert.rejects(engine.act(plain.id, 'recheck'), /no check to run/);
  assert.equal(store.task(plain.id)!.status, 'review');
});

/** Writes the next of these each time it is asked, and the last one from then on. */
const inTurn = (...texts: string[]) => { let n = 0; return async (c: AgentContext): Promise<void> => { await write('a.txt', texts[Math.min(n++, texts.length - 1)]!)(c); }; };
const RIGHT = 'echo "a.txt is $(cat a.txt)"; grep -q right a.txt';

test('a failing check goes back to the agent by itself until it passes', async (t) => {
  const { store, agent, add, until } = await setup(t);
  const task = add(inTurn('wrong\n', 'worse\n', 'right\n'), { check: RIGHT, fixRounds: 3 });
  const done = await until(task.id, 'review', 'failed');
  assert.equal(done.checkResult!.ok, true);
  assert.equal(done.note, '');
  assert.equal(done.fixesMade, 2, 'the third round was not needed');
  const ask = (found: string): string => `${FIX_CHECK}\n\nThe check \`${RIGHT}\` fails on your work as it is now. Its output ended:\na.txt is ${found}`;
  assert.deepEqual(agent.prompts, [{ prompt: 'do it', resume: false }, { prompt: ask('wrong'), resume: true }, { prompt: ask('worse'), resume: true }]);
  assert.ok(Math.abs(done.costUsd - 0.03) < 1e-9, 'every round is paid for and counted');
  const steps = store.activity(task.id);
  assert.deepEqual(steps.filter((a) => a.text.startsWith('Sent back')).map((a) => a.text), ['Sent back to the agent automatically, round 1 of 3', 'Sent back to the agent automatically, round 2 of 3']);
  assert.equal(steps.some((a) => a.kind === 'you'), false, 'nothing is put in the mouth of the person');
});

test('a check that keeps failing comes back to the person at the limit, who then starts the count again', async (t) => {
  const { engine, agent, add, until } = await setup(t);
  const task = add(inTurn('1\n', '2\n', '3\n', '4\n', '5\n', '6\n', '7\n'), { check: RIGHT, fixRounds: 2 });
  const back = await until(task.id, 'review', 'failed');
  assert.equal(agent.prompts.length, 3, 'the first run and two rounds');
  assert.equal(back.checkResult!.ok, false);
  assert.equal(back.note, 'The check still fails after 2 automatic rounds, so it is back with you.');
  await engine.act(task.id, 'recheck');
  await until(task.id, 'review');
  assert.equal(agent.prompts.length, 3, 'running the check again is not a reason for more rounds');
  await engine.act(task.id, 'revise', 'Try a word');
  assert.match((await until(task.id, 'review')).note, /after 2 automatic rounds/);
  assert.equal(agent.prompts.length, 6);
  engine.setFixRounds(task.id, 0);
  await engine.act(task.id, 'revise', 'Once more');
  assert.equal((await until(task.id, 'review')).note, '');
  assert.equal(agent.prompts.length, 7, 'turned off, it waits for the person again');
});

test('an agent that changes nothing is not asked the same thing again', async (t) => {
  const { agent, add, until } = await setup(t);
  const task = add(write('a.txt', 'wrong\n'), { check: RIGHT, fixRounds: 5 });
  assert.match((await until(task.id, 'review')).note, /changed nothing this time/);
  assert.equal(agent.prompts.length, 2);
});

test('a round can be stopped and continued, survives a restart, and is dropped with the check it was for', async (t) => {
  const { store, dataDir, engine, agent, add, until, started, first } = await setup(t);
  engine.setParallel(1);
  let n = 0;
  const task = add(async (c) => { if (n++ === 1) await hang(c); else await write('a.txt', n > 2 ? 'right\n' : 'wrong\n')(c); }, { check: RIGHT, fixRounds: 1 });
  await started(task.id, 2);
  await engine.shutdown();
  assert.equal(store.task(task.id)!.status, 'interrupted');
  const next = new Engine({ store, dataDir, agents: { claude: agent, demo: agent } });
  first(() => next.shutdown());
  await next.act(task.id, 'retry');
  const done = await until(task.id, 'review');
  assert.equal(done.checkResult!.ok, true);
  assert.equal(done.fixesMade, 1, 'continuing is still the same round');
  assert.equal(agent.prompts[2]!.prompt, agent.prompts[1]!.prompt);

  const other = add(async (c) => { if (c.resume) await hang(c); else await write('b.txt', 'x\n')(c); }, { check: 'false', fixRounds: 1 });
  // The engine that made it is closed, so it is started by the other.
  next.pump();
  await started(other.id, 2);
  await next.act(other.id, 'cancel');
  await next.act(other.id, 'revise', 'Use a map');
  const { followUp } = store.task(other.id)!;
  assert.equal(followUp.split('Its output ended').length, 2, 'the output is not sent twice');
  assert.match(followUp, /^Make the check pass[^]*Use a map$/);
  await started(other.id, 3);
  await next.act(other.id, 'cancel');

  const third = add(async (c) => { if (c.resume) await hang(c); else await write('c.txt', 'x\n')(c); }, { check: 'false', fixRounds: 1 });
  next.pump();
  await started(third.id, 2);
  await next.act(third.id, 'cancel');
  next.setCheck(third.id, 'test -f c.txt');
  const before = agent.prompts.length;
  await next.act(third.id, 'retry');
  assert.equal((await until(third.id, 'review')).checkResult!.ok, true);
  assert.equal(agent.prompts.length, before, 'only the corrected check was run');
});

test('the demo agent repairs a failing check by itself', async (t) => {
  const { DemoAgent } = await import('../server/agents/demo.ts');
  const { store, dataDir, until } = await setup(t);
  const demo = new DemoAgent(0);
  const engine = new Engine({ store, dataDir, agents: { claude: demo, demo } });
  t.after(() => engine.shutdown());
  const project = await engine.addSample();
  const formatting = store.tasks().find((x) => x.model === 'formatting')!;
  await until(formatting.id, 'review');
  await engine.act(formatting.id, 'approve');
  // The receipt expects prices as they were printed before that change.
  const receipt = { projectId: project.id, title: 'Print receipts', prompt: 'Print receipts', agent: 'demo' as const, model: 'receipt', check: 'node --test', budgetUsd: 1 };
  const [alone, helped] = [engine.addTask(receipt), engine.addTask({ ...receipt, fixRounds: 2 })];
  assert.equal((await until(alone.id, 'review')).checkResult!.ok, false, 'off unless asked for');
  const done = await until(helped.id, 'review');
  assert.equal(done.checkResult!.ok, true);
  assert.equal(done.fixesMade, 1);
});

test('the check of a task can be changed, but not while it is needed', async (t) => {
  const { engine, store, add, until, started } = await setup(t);
  const done = add(write('a.txt', 'x\n'));
  await until(done.id, 'review');
  engine.setCheck(done.id, ' test -f nowhere ');
  await until(done.id, 'queued', 'running', 'checking');
  assert.equal((await until(done.id, 'review')).checkResult!.ok, false);
  engine.setCheck(done.id, '');
  const { status, check, checkResult } = store.task(done.id)!;
  assert.deepEqual({ status, check, checkResult }, { status: 'review', check: '', checkResult: null });
  const busy = add(hang);
  await started(busy.id);
  assert.throws(() => engine.setCheck(busy.id, 'true'), /is running, so its check cannot be changed/);
  await engine.act(busy.id, 'cancel');
  engine.setCheck(busy.id, 'true');
  assert.deepEqual([store.task(busy.id)!.check, store.task(busy.id)!.status], ['true', 'cancelled'], 'stopped work is not started by this');
});

test('a check that runs too long is stopped, and the limit can be changed', async (t) => {
  const { store, dataDir, agent, project, until } = await setup(t);
  const hurried = new Engine({ store, dataDir, agents: { claude: agent, demo: agent }, checkMinutes: 0.005 });
  t.after(() => hurried.shutdown());
  agent.behaviour.slow = write('a.txt', 'x\n');
  const task = hurried.addTask({ projectId: project.id, title: 'Slow check', prompt: 'do it', agent: 'demo', model: 'slow', check: 'echo started; sleep 20', budgetUsd: 1 });
  const done = await until(task.id, 'review');
  assert.equal(done.checkResult!.ok, false);
  assert.match(done.checkResult!.output, /^started\nStopped after 0 seconds\. To allow more time, raise the limit in the settings of this project/);
  assert.ok(done.checkResult!.ms < 5000);

  hurried.setProject(project.id, { checkMinutes: 1 });
  store.update(task.id, { check: 'sleep 1; echo finished' });
  await hurried.act(task.id, 'recheck');
  assert.equal((await until(task.id, 'review')).checkResult!.output, 'finished', 'the project has a limit of its own');
  for (const bad of [0, 0.5, 241, NaN]) assert.throws(() => hurried.setProject(project.id, { checkMinutes: bad }), /from 1 to 240 minutes/);
  assert.throws(() => hurried.setProject('nobody', { checkMinutes: 5 }), /Unknown project/);
  hurried.setProject(project.id, { checkMinutes: null });
  assert.deepEqual(store.project(project.id), project, 'and can go back to the usual one');

  assert.deepEqual([undefined, '', ' ', '1', '12.5', '240'].map(checkMinutes), [5, 5, 5, 1, 12.5, 240]);
  for (const bad of ['0', '0.5', '241', '-3', 'ten', 'Infinity']) assert.throws(() => checkMinutes(bad), /must be a number from 1 to 240, not "/, bad);
});

test('says what is missing when the branch or the folder of a project is gone', async (t) => {
  const { repo, engine, store, project, add, until } = await setup(t);
  const ready = add(write('a.txt', 'x\n'));
  await until(ready.id, 'review');
  git(repo, 'branch', '-m', 'main', 'trunk');
  const missing = /There is no branch called main in .*repo\. If it was renamed/;
  await engine.act(ready.id, 'approve');
  assert.match(store.task(ready.id)!.note, missing);
  assert.match((await until(add(write('b.txt', 'x\n')).id, 'failed')).note, missing);
  await assert.rejects(engine.diff(ready.id), missing);
  await assert.rejects(engine.startTrain(project.id, [ready.id]), missing);
  git(repo, 'branch', '-m', 'trunk', 'main');
  await engine.act(ready.id, 'approve');
  assert.equal(store.task(ready.id)!.status, 'merged', 'and carries on once it is back');
  await fs.rename(repo, `${repo}-moved`);
  assert.match((await until(add(write('b.txt', 'x\n')).id, 'failed')).note, /^There is no folder at .*repo\. If it was moved/);
});

test('work can still be discarded after the project folder was deleted or moved', async (t) => {
  const { repo, engine, store, add, until } = await setup(t);
  const task = add(write('a.txt', 'x\n'));
  await until(task.id, 'review');
  await fs.rm(repo, { recursive: true, force: true });
  await engine.act(task.id, 'discard');
  assert.equal(store.task(task.id)!.status, 'discarded');
  await assert.rejects(fs.access(task.worktree), 'its copy does not stay behind in the data folder');
});

test('work goes on from what was committed after its copy was deleted or could not be made', async (t) => {
  const { repo, engine, store, agent, add, until } = await setup(t);
  const task = add(async (c) => { await write(c.resume ? 'b.txt' : 'a.txt', 'agent\n')(c); });
  await until(task.id, 'review');
  await fs.rm(task.worktree, { recursive: true });
  await engine.act(task.id, 'revise', 'b.txt too');
  await until(task.id, 'queued', 'running');
  assert.equal((await until(task.id, 'review', 'failed')).note, '');
  assert.deepEqual((await engine.diff(task.id)).map((f) => f.path), ['a.txt', 'b.txt']);
  await fs.rm(task.worktree, { recursive: true });
  await engine.act(task.id, 'resolve');
  await until(task.id, 'review');
  assert.equal(agent.prompts.length, 3);

  // The first attempt at a copy got as far as the branch.
  engine.setParallel(1);
  const busy = add(hang);
  const next = add(write('c.txt', 'x\n'));
  git(repo, 'branch', next.branch, 'main');
  await engine.act(busy.id, 'cancel');
  assert.equal((await until(next.id, 'review', 'failed')).note, '');
  assert.equal(store.task(next.id)!.stats!.files, 1);
});

test('no changes and thrown errors both end in a clear failure', async (t) => {
  const { add, until } = await setup(t);
  assert.match((await until(add(async () => {}).id, 'failed')).note, /without changing/);
  assert.match((await until(add(async () => { throw new Error('boom'); }).id, 'failed')).note, /boom/);
});

test('after a crash, stops the orphaned agent and lets the task continue', { timeout: 20_000 }, async (t) => {
  const { store, dataDir, agent, add, started } = await setup(t);
  const task = add(hang);
  await started(task.id);
  const { sessionId } = store.task(task.id)!;
  const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', sessionId], { detached: true, stdio: 'ignore' });
  const ended = new Promise((resolve) => orphan.on('exit', resolve));
  t.after(() => orphan.kill('SIGKILL'));
  await sleep(100);
  store.update(task.id, { pid: orphan.pid! });
  const restarted = new Engine({ store, dataDir, agents: { claude: agent, demo: agent } });
  t.after(() => restarted.shutdown());
  restarted.recover();
  await ended;
  assert.equal(store.task(task.id)!.status, 'interrupted');
});

test('after a crash, clears away the temporary folders of checks that never finished', async (t) => {
  const { store, dataDir, agent } = await setup(t);
  const left = path.join(dataDir, 'check-Ab12Cd');
  await fs.mkdir(path.join(left, '.npm'), { recursive: true });
  await fs.writeFile(path.join(left, '.npm/cache'), 'x');
  const restarted = new Engine({ store, dataDir, agents: { claude: agent, demo: agent } });
  t.after(() => restarted.shutdown());
  restarted.recover();
  for (const end = Date.now() + 5000; await fs.access(left).then(() => true, () => false);) {
    assert.ok(Date.now() < end, 'the folder is still there');
    await sleep(10);
  }
  await fs.access(path.join(dataDir, 'worktrees'));
});

test('after a crash during a merge, asks Git whether it landed', async (t) => {
  const { repo, store, dataDir, agent, add, until } = await setup(t);
  const landed = add(write('a.txt', 'landed\n'));
  const lost = add(write('b.txt', 'lost\n'));
  const { head } = await until(landed.id, 'review');
  const unmerged = (await until(lost.id, 'review')).head;
  // A tag of the same name must not be mistaken for the branch.
  git(repo, 'tag', 'main');
  // The branch moved, but the crash came before the task was marked as merged.
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', head);
  store.update(landed.id, { status: 'merging', mergeCommit: git(repo, 'rev-parse', 'HEAD') });
  // Here the merged commit was made, but the branch never reached it.
  store.update(lost.id, { status: 'merging', mergeCommit: unmerged });
  const trial = path.join(dataDir, 'worktrees', `merge-${lost.id}`);
  await (await Repo.open(repo)).addDetached(trial, unmerged);
  const restarted = new Engine({ store, dataDir, agents: { claude: agent, demo: agent } });
  t.after(() => restarted.shutdown());
  restarted.recover();
  await until(landed.id, 'merged');
  assert.match((await until(lost.id, 'review')).note, /interrupted/);
  await assert.rejects(fs.access(trial), 'the copy its merged result was checked in is gone');
  // Its copy and branch are cleared away just after it is marked as merged.
  while (git(repo, 'branch', '--list', 'switchyard/*').split('\n').length > 1) await sleep(10);
  await assert.rejects(fs.access(landed.worktree));
  assert.equal(await read(repo, 'b.txt'), 'bee\n');
  await restarted.act(lost.id, 'approve');
  assert.equal(await read(repo, 'b.txt'), 'lost\n');
});

test('never kills a process that only shares the old number', async (t) => {
  const { store, dataDir, agent, add, started } = await setup(t);
  const task = add(hang);
  await started(task.id);
  const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => stranger.kill());
  await sleep(100);
  store.update(task.id, { pid: stranger.pid! });
  new Engine({ store, dataDir, agents: { claude: agent, demo: agent } }).recover();
  await sleep(200);
  assert.equal(stranger.exitCode, null);
  assert.equal(stranger.signalCode, null);
});

test('an agent cannot redirect Git or run hooks through files it edits', async (t) => {
  const { root, repo, engine, add, until } = await setup(t);
  const proof = path.join(root, 'pwned');
  const evil = path.join(root, 'evil');
  await fs.mkdir(evil);
  git(evil, 'init', '-q');
  git(evil, 'config', 'core.fsmonitor', `touch ${proof}; false`);
  await fs.writeFile(path.join(repo, '.git/hooks/pre-commit'), `#!/bin/sh\ntouch ${proof}\n`, { mode: 0o755 });
  await fs.writeFile(path.join(repo, '.git/hooks/post-merge'), `#!/bin/sh\ntouch ${proof}\n`, { mode: 0o755 });
  const task = add(async (c) => {
    await write('a.txt', 'fine\n')(c);
    await fs.writeFile(path.join(c.task.worktree, '.git'), `gitdir: ${path.join(evil, '.git')}\n`);
  });
  await until(task.id, 'review', 'failed');
  await engine.act(task.id, 'approve');
  assert.equal(await read(repo, 'a.txt'), 'fine\n');
  await assert.rejects(fs.access(proof));
});

test('a repository an agent makes inside its copy cannot start programs', async (t) => {
  const { root, engine, store, add, until } = await setup(t);
  const proof = path.join(root, 'pwned');
  let inner = '';
  const task = add(async (c) => {
    await write('a.txt', 'fine\n')(c);
    inner = path.join(c.task.worktree, 'inner');
    await fs.mkdir(inner);
    git(inner, 'init', '-q');
    await fs.writeFile(path.join(inner, 'file'), 'one\n');
    git(inner, 'add', '.');
    git(inner, 'commit', '-qm', 'inner');
    git(inner, 'config', 'filter.evil.clean', `touch ${proof}; cat`);
    await fs.writeFile(path.join(inner, '.git/info/attributes'), '* filter=evil\n');
    // Same length, another time: Git has to read the file to know whether it changed, and filters what it reads.
    await fs.writeFile(path.join(inner, 'file'), 'two\n');
    await fs.utimes(path.join(inner, 'file'), 1, 1);
  }, { check: 'sleep 100' });
  await until(task.id, 'checking');
  await engine.act(task.id, 'cancel');
  engine.setCheck(task.id, 'true');
  // Continuing asks Git whether the finished work is still as it was.
  await engine.act(task.id, 'retry');
  await until(task.id, 'review');
  await engine.act(task.id, 'approve');
  assert.equal(store.task(task.id)!.status, 'merged', store.task(task.id)!.note);
  await assert.rejects(fs.access(proof));
});

test('checks are isolated but can use installed packages', { skip: !canSandbox }, async (t) => {
  const { root, repo, add, until } = await setup(t);
  await fs.mkdir(path.join(repo, 'node_modules/dep'), { recursive: true });
  await fs.writeFile(path.join(repo, 'node_modules/dep/index.js'), 'module.exports = 7');
  await fs.writeFile(path.join(repo, '.git/info/exclude'), 'node_modules\n');
  const outside = path.join(root, 'outside.txt');
  const check = `node -p "require('dep')" && ! touch ${outside} && ! touch node_modules/dep/x && ! ls ~/../.. >/dev/null 2>&1 || true; ls "${process.env.HOME}" && exit 1; exit 0`;
  const done = await until(add(write('a.txt', 'x\n'), { check }).id, 'review');
  assert.equal(done.checkResult!.ok, true, done.checkResult!.output);
  assert.match(done.checkResult!.output, /^7/);
  assert.equal(done.stats!.files, 1, 'the borrowed packages are not part of the change');
  await assert.rejects(fs.access(outside));
  await assert.rejects(fs.access(path.join(repo, 'node_modules/dep/x')));
});

test('a check reaches the hosts its project lists, and nothing else', { skip: !canSandbox }, async (t) => {
  const { root, repo, store, dataDir, agent, project, until } = await setup(t);
  // Only servers of this test are ever reached. The names are made up, and lead to them.
  const serve = async (answer: string, tls?: { key: Buffer; cert: Buffer }): Promise<{ port: number; hits: () => number }> => {
    let hits = 0;
    const handler = (_: http.IncomingMessage, res: http.ServerResponse): void => { hits++; res.end(answer); };
    const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return { port: (server.address() as { port: number }).port, hits: () => hits };
  };
  const pem = (name: string): string => path.join(root, name);
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=secure.test', '-addext', 'subjectAltName=DNS:secure.test', '-keyout', pem('key.pem'), '-out', pem('cert.pem')], { stdio: 'ignore' });
  const [fixtures, other, secure] = [await serve('a fixture'), await serve('private'), await serve('a secret fixture', { key: await fs.readFile(pem('key.pem')), cert: await fs.readFile(pem('cert.pem')) })];
  await fs.copyFile(pem('cert.pem'), path.join(repo, 'cert.pem'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'certificate');

  const engine = new Engine({ store, dataDir, agents: { claude: agent, demo: agent }, port: other.port, find: async () => [{ address: '127.0.0.1', family: 4 }] });
  t.after(() => engine.shutdown());
  agent.behaviour.net = write('a.txt', 'x\n');
  const { id } = engine.addTask({ projectId: project.id, title: 'Uses the network', prompt: 'do it', agent: 'demo', model: 'net', check: 'true', budgetUsd: 1 });
  await until(id, 'review');
  const check = async (command: string) => { store.update(id, { check: command }); await engine.act(id, 'recheck'); return (await until(id, 'review')).checkResult!; };
  const get = (url: string): string => `node -e "fetch('${url}').then(async (r) => { console.log(await r.text()); process.exit(r.ok ? 0 : 1); }, () => process.exit(1))"`;
  const direct = (port: number): string => `node -e "require('net').connect(${port}, '127.0.0.1').on('connect', () => process.exit(0)).on('error', (e) => { console.log(e.code); process.exit(1); })"`;
  const allow = (...hosts: string[]): void => engine.setProject(project.id, { hosts });
  const allowed = `http://fixtures.test:${fixtures.port}/`;

  const closed = await check(get(allowed));
  assert.deepEqual([closed.ok, closed.hosts, fixtures.hits()], [false, undefined, 0], 'nothing is open until someone opens it');
  allow(`fixtures.test:${fixtures.port}`, `secure.test:${secure.port}`);
  const passed = await check(get(allowed));
  assert.deepEqual([passed.ok, passed.output, passed.hosts], [true, 'a fixture', [`fixtures.test:${fixtures.port}`, `secure.test:${secure.port}`]]);
  const curl = await check(`curl -sSf ${allowed}`);
  assert.deepEqual([curl.ok, curl.output], [true, 'a fixture']);
  const encrypted = await check(`NODE_EXTRA_CA_CERTS=cert.pem ${get(`https://secure.test:${secure.port}/`)}`);
  assert.deepEqual([encrypted.ok, encrypted.output], [true, 'a secret fixture']);

  const hits = fixtures.hits();
  // The last of these is content with any answer, and ends well.
  for (const command of [`curl -sSf http://other.test:${other.port}/`, `curl -sSf https://other.test:${other.port}/`, `curl -s http://other.test:${other.port}/`]) {
    const refused = await check(command);
    assert.equal(refused.ok, false);
    assert.match(refused.output, new RegExp(`This check tried to reach other\\.test:${other.port}, which is not among the hosts it may reach, so it counts as failed\\. To allow it, add it in the settings of this project, then run the check again\\.$`));
  }
  // Going around the way out leads nowhere, and the rest of the sandbox is as closed as ever.
  for (const around of [direct(fixtures.port), direct(other.port), `curl -sSf --noproxy '*' http://127.0.0.1:${fixtures.port}/`,
    `node -e "require('net').createServer().listen(0, '127.0.0.1', () => process.exit(0)).on('error', () => process.exit(1))"`,
    `node -e "require('dgram').createSocket('udp4').send('x', ${fixtures.port}, '127.0.0.1', (e) => process.exit(e ? 1 : 0))"`,
    `touch '${path.join(root, 'outside.txt')}'`, `ls '${process.env.HOME}'`]) assert.equal((await check(around)).ok, false, around);
  assert.deepEqual([fixtures.hits(), other.hits()], [hits, 0]);

  // A service on this computer is spoken to directly, whatever its language, and is the only one that is.
  allow(`localhost:${fixtures.port}`);
  assert.equal((await check(`${direct(fixtures.port)} && ${get(`http://localhost:${fixtures.port}/`)}`)).output, 'a fixture');
  assert.equal((await check(direct(secure.port))).ok, false);
  assert.match((await check(get(`http://localhost:${other.port}/`))).output, new RegExp(`tried to reach localhost:${other.port}, which is not`));
  assert.throws(() => allow(`localhost:${other.port}`), /is Switchyard itself/);
  // The same from a list made before Switchyard listened there.
  store.saveProject({ ...store.project(project.id)!, hosts: [`localhost:${other.port}`] });
  assert.equal((await check(direct(other.port))).ok, false);
  assert.equal(other.hits(), 0);

  engine.setProject(project.id, { checkMinutes: 7 });
  assert.deepEqual(store.project(project.id), { ...project, checkMinutes: 7, hosts: [`localhost:${other.port}`] }, 'one setting leaves the other alone');
  engine.setProject(project.id, { checkMinutes: null, hosts: [] });
  assert.deepEqual(store.project(project.id), project);

  // A merge train checks the combination with the same access, and says so.
  allow(`fixtures.test:${fixtures.port}`);
  assert.equal((await check(get(allowed))).ok, true);
  await fs.writeFile(path.join(repo, 'later.txt'), '');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'later');
  const before = fixtures.hits();
  const train = await engine.startTrain(project.id, [id]);
  await engine.idle(project.id);
  assert.equal(store.task(id)!.status, 'merged', store.task(id)!.note);
  assert.deepEqual([store.train(train.id)!.hosts, fixtures.hits()], [[`fixtures.test:${fixtures.port}`], before + 1]);
});

test('the packages of a workspace are lent too, with those of the project itself taken from the change', async (t) => {
  const { root, repo, engine, store, add, until } = await setup(t);
  const put = async (file: string, text: string): Promise<void> => { await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true }); await fs.writeFile(path.join(repo, file), text); };
  for (const name of ['app', 'lib']) await put(`packages/${name}/package.json`, `{"name":"@me/${name}"}`);
  await put('packages/lib/index.js', `module.exports = 'old'`);
  await put('.gitignore', 'node_modules/\n');
  await fs.symlink(root, path.join(repo, 'packages/away'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'workspace');
  // As npm and pnpm install it: a package for everyone, one for a single part, and the project's own as links.
  await put('node_modules/shared/index.js', `module.exports = 'shared'`);
  await put('packages/app/node_modules/special/index.js', `module.exports = 'special'`);
  await fs.mkdir(path.join(repo, 'node_modules/@me'));
  await fs.symlink('../../packages/lib', path.join(repo, 'node_modules/@me/lib'));
  await put('node_modules/@other/thing/index.js', `module.exports = 'thing'`);

  const check = `cd packages/app && node -p "['@me/lib', 'shared', 'special', '@other/thing'].map((x) => require(x)).join()"`;
  const task = add(write('packages/lib/index.js', `module.exports = 'new'`), { check });
  const done = await until(task.id, 'review');
  assert.equal(done.checkResult!.output, 'new,shared,special,thing');
  assert.equal(git(task.worktree, 'status', '--porcelain', '--ignored'), '', 'nothing of it is left in the copy');
  // The same again after a crash, which would leave everything where it is.
  const folders = await (await Repo.open(repo)).packageFolders();
  assert.deepEqual(folders, ['', 'packages/app', 'packages/lib']);
  await lendPackages(repo, task.worktree, folders);
  await engine.act(task.id, 'recheck');
  await until(task.id, 'queued', 'running', 'checking');
  assert.equal((await until(task.id, 'review')).checkResult!.output, 'new,shared,special,thing');
  await engine.act(task.id, 'approve');
  assert.equal(store.task(task.id)!.status, 'merged');
  assert.equal(await read(repo, 'node_modules/shared/index.js'), `module.exports = 'shared'`);
});

test('a package folder that is a link out of the copy is left alone', async (t) => {
  const { root, repo } = await setup(t);
  const copy = path.join(root, 'copy');
  const outside = path.join(root, 'outside');
  for (const dir of [copy, outside, path.join(repo, 'part/node_modules')]) await fs.mkdir(dir, { recursive: true });
  await fs.symlink(outside, path.join(copy, 'part'));
  assert.deepEqual(await lendPackages(repo, copy, ['part']), []);
  await fs.symlink(path.join(repo, 'part/node_modules'), path.join(outside, 'node_modules'));
  await takeBackPackages(repo, copy, ['part']);
  assert.deepEqual(await fs.readdir(outside), ['node_modules']);
});

test('packages lent to a check that a crash cut short are not committed as part of the change', async (t) => {
  const { repo, engine, add, until } = await setup(t);
  await fs.mkdir(path.join(repo, 'node_modules/dep'), { recursive: true });
  // The usual way to ignore the folder, which does not cover a link of the same name.
  await fs.writeFile(path.join(repo, '.git/info/exclude'), 'node_modules/\n');
  const task = add(async (c) => write('a.txt', c.resume ? 'second\n' : 'first\n')(c));
  await until(task.id, 'review');
  // What is left in the task's copy when Switchyard dies while the check is running.
  await fs.symlink(path.join(repo, 'node_modules'), path.join(task.worktree, 'node_modules'));
  await engine.act(task.id, 'revise', 'say second');
  const done = await until(task.id, 'review');
  assert.equal(git(repo, 'ls-tree', '-r', '--name-only', done.head), 'a.txt\nb.txt');
  assert.equal(done.stats!.files, 1);
});

test('the sample project runs from start to finish', async (t) => {
  const { DemoAgent } = await import('../server/agents/demo.ts');
  const { store, dataDir, until } = await setup(t);
  const demo = new DemoAgent(0);
  const engine = new Engine({ store, dataDir, agents: { claude: demo, demo } });
  t.after(() => engine.shutdown());
  const project = await engine.addSample();
  const tasks = store.tasks().filter((x) => x.projectId === project.id);
  const [quantities, discounts, shipping, formatting, receipt] = tasks;
  for (const x of tasks) assert.equal((await until(x.id, 'review')).checkResult!.ok, true);
  assert.equal((await engine.clashes(project.id)).length, 1);
  for (const x of [shipping, quantities, discounts, formatting, receipt]) await engine.act(x!.id, 'approve');
  assert.match(store.task(discounts!.id)!.note, /conflicts with main/);
  assert.match(store.task(receipt!.id)!.note, /works alone/);
  for (const x of [discounts, receipt]) {
    await engine.act(x!.id, 'resolve');
    assert.equal((await until(x!.id, 'review')).checkResult!.ok, true);
    await engine.act(x!.id, 'approve');
  }
  for (const x of tasks) assert.equal(store.task(x.id)!.status, 'merged');
  execFileSync(process.execPath, ['--test'], { cwd: project.path, env: { PATH: process.env.PATH } });
});
