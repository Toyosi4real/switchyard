import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Engine } from '../server/engine.ts';
import { createServer } from '../server/http.ts';
import { Store } from '../server/store.ts';
import { findBreaker } from '../server/train.ts';
import { isApproved, trainOrder, type Snapshot, type Train } from '../shared/types.ts';
import { git, setup, write } from './helpers.ts';

const read = (dir: string, file: string): Promise<string> => fs.readFile(path.join(dir, file), 'utf8');
const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);
const states = (train: Train): string[] => train.cars.map((c) => c.state);
/** Only inside the copy where a train checks its combinations. */
const SLOW = 'case "$PWD" in *train-*) sleep 30;; esac';

test('finds the change that breaks a combination in as few checks as halving allows', async () => {
  for (let count = 1; count <= 17; count++) {
    for (let breaker = 1; breaker <= count; breaker++) {
      let checks = 0;
      const found = await findBreaker(count, { ok: false, size: count }, async (size) => { checks++; return { ok: size < breaker, size }; });
      assert.deepEqual(found, { passing: breaker - 1, failed: { ok: false, size: breaker } }, `${breaker} of ${count}`);
      assert.ok(checks <= Math.ceil(Math.log2(count)), `${checks} checks for ${count} changes`);
    }
  }
  assert.equal(await findBreaker(8, { ok: false }, async () => null), null, 'an interrupted check ends the search');
  // A later change can repair what an earlier one broke. The answer is still a real pass followed by a real failure.
  const broken = new Set([2, 3]);
  const found = await findBreaker(6, { ok: false, size: 6 }, async (size) => ({ ok: !broken.has(size), size }));
  assert.equal(found!.passing + 1, found!.failed.size);
});

test('a train takes changes that clash with nothing first, oldest first', () => {
  const tasks = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id, createdAt: i }));
  assert.deepEqual(trainOrder(tasks, []), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(trainOrder(tasks, [{ a: 'a', b: 'c', files: ['x'] }, { a: 'a', b: 'd', files: ['x'] }]), ['b', 'e', 'c', 'd', 'a']);
  assert.deepEqual(trainOrder(tasks.slice(0, 2), [{ a: 'a', b: 'z', files: ['x'] }]), ['a', 'b'], 'a clash with a task that is not aboard does not count');
});

test('a train holds back the one change that breaks the combination and merges the rest', async (t) => {
  const { repo, dataDir, engine, store, project, add, until } = await setup(t);
  const check = 'test ! -e x.txt || test ! -e y.txt';
  const tasks = ['w.txt', 'x.txt', 'y.txt', 'z.txt', 'v.txt'].map((file) => add(write(file, ''), { check }));
  for (const task of tasks) assert.equal((await until(task.id, 'review')).checkResult!.ok, true);
  const [w, x, y, z, v] = tasks.map((task) => task.id) as [string, string, string, string, string];
  const tips: string[] = [];
  const stop = store.subscribe(store.lastSeq(), () => { const tip = git(repo, 'rev-parse', 'main'); if (tips.at(-1) !== tip) tips.push(tip); });
  const started = await engine.startTrain(project.id, [v, z, y, x, w]);
  assert.deepEqual(started.cars.map((c) => c.taskId), [w, x, y, z, v]);
  for (const id of [w, x, y, z, v]) assert.equal(store.task(id)!.status, 'merging');
  await engine.idle(project.id);
  stop();

  const train = store.train(started.id)!;
  assert.equal(train.status, 'arrived');
  assert.deepEqual(states(train), ['merged', 'merged', 'held', 'merged', 'merged']);
  assert.match(train.cars[2]!.reason, /fails once it is combined with "Task m0" and "Task m1"/);
  assert.deepEqual(train.checking, []);
  for (const id of [w, x, z, v]) assert.equal(store.task(id)!.status, 'merged');
  const held = store.task(y)!;
  assert.equal(held.status, 'review');
  assert.match(held.note, /works alone, but the check fails once it is combined with "Task m0" and "Task m1"/);
  assert.deepEqual({ ok: held.checkResult!.ok, where: held.checkResult!.where }, { ok: false, where: 'merged' });
  assert.equal(held.mergeCommit, '');
  assert.ok(store.activity(y).some((a) => /Held back by the merge train/.test(a.text)));

  // Five together, then the first two, the first three, and what was left behind the breaker.
  assert.deepEqual(train.log.map((s) => [s.text, s.ok]), [
    ['The check failed on 5 changes together', false],
    ['The check passed on the first 2 changes', true],
    ['The check failed on the first 3 changes', false],
    ['Merged 2 changes into main', true],
    ['"Task m2" breaks the combination and was held back', false],
    ['The check passed on 2 changes together', true],
    ['Merged 2 changes into main', true],
  ]);
  // The branch stopped only at combinations that had passed, and never held the breaker.
  assert.equal(tips.length, 3);
  for (const tip of tips) assert.equal(git(repo, 'ls-tree', '--name-only', tip).split('\n').includes('y.txt'), false);
  for (const file of ['w.txt', 'x.txt', 'z.txt', 'v.txt']) assert.equal(await exists(path.join(repo, file)), true, file);
  assert.equal(await exists(path.join(repo, 'y.txt')), false);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal((await engine.diff(x)).map((f) => f.path).join(), 'x.txt', 'each change keeps a merge commit of its own');
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 2, 'only the held task keeps its copy');
  assert.equal(await exists(path.join(dataDir, 'worktrees', `train-${train.id}`)), false);

  // The agent is shown how the combination failed, and gets the merged work in its copy.
  await engine.act(y, 'resolve');
  await until(y, 'review');
  assert.equal(store.task(y)!.checkResult!.ok, false, 'its copy now holds both files, so its own check fails too');
});

test('a train needs no check when a lone change is exactly what its own check passed', async (t) => {
  const { repo, engine, store, project, add, until } = await setup(t);
  const check = 'test ! -e x.txt || test ! -e y.txt';
  const [x, y] = [add(write('x.txt', ''), { check }), add(write('y.txt', ''), { check })];
  await until(x.id, 'review');
  await until(y.id, 'review');
  const { id } = await engine.startTrain(project.id, [x.id, y.id]);
  await engine.idle(project.id);
  assert.deepEqual(store.train(id)!.log.map((s) => s.text), [
    'The check failed on 2 changes together', '"Task m0" is exactly what its own check passed', 'Merged "Task m0" into main', '"Task m1" breaks the combination and was held back',
  ]);
  assert.equal(await exists(path.join(repo, 'x.txt')), true);
  assert.equal(await exists(path.join(repo, 'y.txt')), false);
});

test('a train holds back the later of two changes that clash and names the other', async (t) => {
  const { repo, engine, store, project, add, until } = await setup(t);
  const a = add(write('a.txt', 'ONE\ntwo\nthree\n'), { check: 'true' });
  const b = add(write('a.txt', 'uno\ntwo\nthree\n'), { check: 'true' });
  const c = add(write('b.txt', 'changed\n'), { check: 'true' });
  for (const task of [a, b, c]) await until(task.id, 'review');
  const { id } = await engine.startTrain(project.id, [a.id, b.id, c.id]);
  await engine.idle(project.id);
  const train = store.train(id)!;
  assert.deepEqual(train.cars.map((car) => [car.taskId, car.state]), [[c.id, 'merged'], [a.id, 'merged'], [b.id, 'held']]);
  assert.equal(train.cars[2]!.reason, 'It conflicts with "Task m0" in a.txt');
  assert.match(store.task(b.id)!.note, /^This conflicts with main in a\.txt, now that "Task m0" is merged\. Ask the agent to resolve it\.$/);
  assert.equal(store.task(b.id)!.checkResult!.ok, true, 'its own check result is kept');
  assert.equal(await read(repo, 'a.txt'), 'ONE\ntwo\nthree\n');
  assert.equal(await read(repo, 'b.txt'), 'changed\n');
});

test('a train gives a held change another turn when what it clashed with is left behind', async (t) => {
  const { repo, engine, store, project, add, until } = await setup(t);
  // The first change breaks the check on its own once merged, so the second, which clashes with it, can go in instead.
  const check = 'case "$PWD" in *train-*) ! grep -q BREAK a.txt;; esac';
  const first = add(write('a.txt', 'BREAK\ntwo\nthree\n'), { check });
  const second = add(write('a.txt', 'fine\ntwo\nthree\n'), { check });
  const third = add(write('b.txt', 'changed\n'), { check });
  for (const task of [first, second, third]) assert.equal((await until(task.id, 'review')).checkResult!.ok, true);
  const { id } = await engine.startTrain(project.id, [first.id, second.id, third.id]);
  await engine.idle(project.id);
  assert.deepEqual(store.train(id)!.cars.map((car) => [car.taskId, car.state]), [[third.id, 'merged'], [first.id, 'held'], [second.id, 'merged']]);
  assert.match(store.task(first.id)!.note, /combined with "Task m2"/);
  assert.equal(await read(repo, 'a.txt'), 'fine\ntwo\nthree\n');
});

test('a train refuses to start when it could not finish safely', async (t) => {
  const { repo, engine, store, project, add, until } = await setup(t);
  const good = add(write('b.txt', 'changed\n'), { check: 'true' });
  const bad = add(write('c.txt', ''), { check: 'false' });
  const slow = add(write('d.txt', ''), { check: SLOW });
  for (const task of [good, bad, slow]) await until(task.id, 'review');
  await assert.rejects(engine.startTrain(project.id, []), /at least one/);
  await assert.rejects(engine.startTrain('nowhere', [good.id]), /Unknown project/);
  await assert.rejects(engine.startTrain(project.id, [good.id, 'nothing']), /Unknown task/);
  await assert.rejects(engine.startTrain(project.id, [good.id, bad.id]), /The check failed on "Task m1"/);
  store.update(good.id, { note: 'This conflicts with main in b.txt. Ask the agent to resolve it.' });
  await assert.rejects(engine.startTrain(project.id, [good.id]), /"Task m0" conflicts with main\. Ask its agent to resolve that first/);
  store.update(good.id, { note: '' });
  await fs.writeFile(path.join(repo, 'a.txt'), 'mine\n');
  await assert.rejects(engine.startTrain(project.id, [good.id]), /uncommitted changes.*start the train again/);
  assert.equal(store.trains().length, 0);
  assert.equal(store.task(good.id)!.status, 'review');
  git(repo, 'checkout', '-q', 'a.txt');
  const { id } = await engine.startTrain(project.id, [slow.id, good.id]);
  await assert.rejects(engine.startTrain(project.id, [good.id]), /already running/);
  await assert.rejects(engine.act(good.id, 'discard'), /merging/);
  engine.stopTrain(id);
  await engine.idle(project.id);
  assert.throws(() => engine.stopTrain(id), /no longer running/);
});

test('a train never overwrites work the user started after it set off', async (t) => {
  const { repo, dataDir, engine, store, project, add, until } = await setup(t);
  const check = 'case "$PWD" in *train-*) sleep 1;; esac';
  const [p, q] = [add(write('p.txt', ''), { check }), add(write('q.txt', ''), { check })];
  await until(p.id, 'review');
  await until(q.id, 'review');
  const { id } = await engine.startTrain(project.id, [p.id, q.id]);
  while (!await exists(path.join(dataDir, 'worktrees', `train-${id}`, 'p.txt'))) await sleep(10);
  await fs.writeFile(path.join(repo, 'a.txt'), 'mine\n');
  await engine.idle(project.id);
  const train = store.train(id)!;
  assert.equal(train.status, 'aborted');
  assert.match(train.note, /uncommitted changes/);
  assert.deepEqual(states(train), ['left', 'left']);
  for (const task of [p, q]) {
    assert.equal(store.task(task.id)!.status, 'review');
    assert.match(store.task(task.id)!.note, /uncommitted changes/);
    assert.equal(store.task(task.id)!.mergeCommit, '');
  }
  assert.equal(await read(repo, 'a.txt'), 'mine\n');
  assert.equal(await exists(path.join(repo, 'p.txt')), false);
  // The same train goes through once the folder is clean again.
  git(repo, 'checkout', '-q', 'a.txt');
  await engine.startTrain(project.id, [p.id, q.id]);
  await engine.idle(project.id);
  assert.equal(await exists(path.join(repo, 'q.txt')), true);
});

test('a train stops when the branch moves under it', async (t) => {
  const { repo, dataDir, engine, store, project, add, until } = await setup(t);
  const check = 'case "$PWD" in *train-*) sleep 1;; esac';
  const [p, q] = [add(write('p.txt', ''), { check }), add(write('q.txt', ''), { check })];
  await until(p.id, 'review');
  await until(q.id, 'review');
  const { id } = await engine.startTrain(project.id, [p.id, q.id]);
  while (!await exists(path.join(dataDir, 'worktrees', `train-${id}`, 'p.txt'))) await sleep(10);
  await fs.writeFile(path.join(repo, 'mine.txt'), 'mine\n');
  git(repo, 'add', 'mine.txt');
  git(repo, 'commit', '-qm', 'my own commit');
  await engine.idle(project.id);
  assert.equal(store.train(id)!.status, 'aborted');
  assert.match(store.train(id)!.note, /main moved/);
  assert.equal(store.task(p.id)!.status, 'review');
  assert.equal(await exists(path.join(repo, 'p.txt')), false);
});

test('stopping a train keeps what merged and returns the rest to review', async (t) => {
  const { repo, dataDir, engine, store, project, add, until } = await setup(t);
  const fast = add(write('p.txt', ''), { check: 'true' });
  await until(fast.id, 'review');
  await engine.startTrain(project.id, [fast.id]);
  await engine.idle(project.id);
  assert.equal(store.task(fast.id)!.status, 'merged');

  const [q, r] = [add(write('q.txt', ''), { check: SLOW }), add(write('r.txt', ''), { check: SLOW })];
  await until(q.id, 'review');
  await until(r.id, 'review');
  const { id } = await engine.startTrain(project.id, [q.id, r.id]);
  const scratch = path.join(dataDir, 'worktrees', `train-${id}`);
  while (!await exists(path.join(scratch, 'q.txt'))) await sleep(10);
  assert.deepEqual(store.train(id)!.checking, [q.id, r.id]);
  assert.equal(store.train(id)!.doing, 'Checking 2 changes together');
  const started = Date.now();
  engine.stopTrain(id);
  await engine.idle(project.id);
  assert.ok(Date.now() - started < 5000);
  const train = store.train(id)!;
  assert.equal(train.status, 'stopped');
  assert.deepEqual(states(train), ['left', 'left']);
  for (const task of [q, r]) {
    assert.equal(store.task(task.id)!.status, 'review');
    assert.match(store.task(task.id)!.note, /stopped before this was checked/);
  }
  assert.equal(await exists(path.join(repo, 'p.txt')), true);
  assert.equal(await exists(path.join(repo, 'q.txt')), false);
  assert.equal(await exists(scratch), false);
});

test('closing Switchyard during a train leaves the branch alone and says so', async (t) => {
  const { repo, dataDir, engine, store, project, add, until } = await setup(t);
  const [q, r] = [add(write('q.txt', ''), { check: SLOW }), add(write('r.txt', ''), { check: SLOW })];
  await until(q.id, 'review');
  await until(r.id, 'review');
  const { id } = await engine.startTrain(project.id, [q.id, r.id]);
  while (!await exists(path.join(dataDir, 'worktrees', `train-${id}`, 'q.txt'))) await sleep(10);
  const started = Date.now();
  await engine.shutdown();
  assert.ok(Date.now() - started < 5000);
  assert.equal(store.train(id)!.status, 'aborted');
  assert.match(store.train(id)!.note, /closed/);
  assert.match(store.task(q.id)!.note, /closed during the merge train/);
  assert.equal(store.task(r.id)!.status, 'review');
  assert.equal(await exists(path.join(repo, 'q.txt')), false);
});

test('after a crash during a train, asks Git which cars landed and ends the train', async (t) => {
  const { repo, store, dataDir, agent, project, add, until } = await setup(t);
  const tasks = [add(write('a.txt', 'landed\n')), add(write('b.txt', 'lost\n')), add(write('c.txt', 'held\n'))];
  const [landed, lost, held] = await Promise.all(tasks.map((task) => until(task.id, 'review')));
  // The branch moved to a checked combination, but the crash came before the task was marked as merged.
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', landed!.head);
  store.update(landed!.id, { status: 'merging', mergeCommit: git(repo, 'rev-parse', 'HEAD') });
  // This one had a merge commit ready, and the branch never reached it.
  store.update(lost!.id, { status: 'merging', mergeCommit: lost!.head });
  const train: Train = {
    id: 'crashed', projectId: project.id, target: 'main', status: 'running', checks: [], checking: [lost!.id], doing: 'Checking "Task m1"', log: [], note: '', startedAt: Date.now(), finishedAt: null,
    cars: [{ taskId: landed!.id, title: landed!.title, state: 'waiting', reason: '' }, { taskId: lost!.id, title: lost!.title, state: 'waiting', reason: '' }, { taskId: held!.id, title: held!.title, state: 'held', reason: 'It broke' }],
  };
  store.saveTrain(train);
  const scratch = path.join(dataDir, 'worktrees', 'train-crashed');
  await fs.mkdir(scratch);
  await fs.writeFile(path.join(scratch, 'stale.txt'), 'x');
  const restarted = new Engine({ store, dataDir, agents: { claude: agent, demo: agent } });
  t.after(() => restarted.shutdown());
  restarted.recover();
  while (store.train('crashed')!.status === 'running') await sleep(10);
  const after = store.train('crashed')!;
  assert.equal(after.status, 'aborted');
  assert.match(after.note, /closed while this train was running/);
  assert.deepEqual(states(after), ['merged', 'left', 'held']);
  assert.deepEqual([after.checking, after.doing], [[], '']);
  assert.equal(store.task(landed!.id)!.status, 'merged');
  assert.equal(store.task(lost!.id)!.status, 'review');
  assert.match(store.task(lost!.id)!.note, /had not reached the branch\. Start the train again/);
  assert.equal(store.task(held!.id)!.status, 'review');
  assert.equal(await read(repo, 'b.txt'), 'bee\n');
  assert.equal(await exists(scratch), false);
  // Nothing is stuck: the lost car can board a new train straight away.
  await restarted.startTrain(project.id, [lost!.id]);
  await restarted.idle(project.id);
  assert.equal(await read(repo, 'b.txt'), 'lost\n');
});

test('a train and a single merge in the same project take turns', async (t) => {
  const { repo, engine, store, project, add, until } = await setup(t);
  const check = 'test ! -e x.txt || test ! -e y.txt';
  const [x, y, z] = [add(write('x.txt', ''), { check }), add(write('y.txt', ''), { check }), add(write('z.txt', ''), { check })];
  for (const task of [x, y, z]) await until(task.id, 'review');
  const { id } = await engine.startTrain(project.id, [x.id, z.id]);
  await engine.act(y.id, 'approve');
  assert.equal(store.train(id)!.status, 'arrived');
  assert.equal(store.task(y.id)!.status, 'review');
  assert.match(store.task(y.id)!.note, /works alone/);
  assert.equal(await exists(path.join(repo, 'y.txt')), false);
});

test('an approval is stored with the version it is for, and dropped when that changes', async (t) => {
  const { dataDir, store, engine, project, add, until } = await setup(t);
  const task = add(async (c) => { await write('a.txt', c.prompt.includes('nothing') ? 'one\n' : c.resume ? 'two\n' : 'one\n')(c); });
  const other = add(write('b.txt', 'x\n'));
  const failing = add(write('c.txt', 'x\n'), { check: 'false' });
  const seen = await until(task.id, 'review');
  const { head } = await until(other.id, 'review');
  const bad = await until(failing.id, 'review');
  const approved = (): (string | undefined)[] => [task, other].map(({ id }) => store.task(id)!.approved);
  assert.throws(() => engine.setApprovals({ [other.id]: head, [failing.id]: bad.head }), /not ready for the merge train/);
  assert.throws(() => engine.setApprovals({ [other.id]: head, nobody: 'x' }), /Unknown task/);
  assert.deepEqual(approved(), [undefined, undefined], 'all or none');
  engine.setApprovals({ [task.id]: seen.head, [other.id]: head });
  const reopened = new Store(path.join(dataDir, 'db.sqlite'));
  assert.ok(isApproved(reopened.task(task.id)!), 'it outlives Switchyard itself');
  reopened.close();

  // Sent back, it is no longer approved, even if the agent then changes nothing.
  await engine.act(task.id, 'revise', 'change nothing');
  assert.equal((await until(task.id, 'review')).head, seen.head);
  assert.deepEqual(approved(), [undefined, head]);
  engine.setApprovals({ [task.id]: seen.head });
  // Whatever it is that changes the work.
  store.update(task.id, { head });
  assert.equal(store.task(task.id)!.approved, undefined);
  store.update(task.id, { head: seen.head });
  await engine.act(task.id, 'revise', 'again');
  const now = await until(task.id, 'review');
  assert.notEqual(now.head, seen.head);
  assert.throws(() => engine.setApprovals({ [task.id]: seen.head }), /has changed since you looked at it/);
  assert.ok(!isApproved(now));

  engine.setApprovals({ [task.id]: now.head, [other.id]: '' });
  assert.deepEqual(approved(), [now.head, undefined]);
  await engine.startTrain(project.id, [task.id]);
  assert.deepEqual(approved(), [undefined, undefined], 'the train uses it up');
  await engine.idle(project.id);
});

test('trains are started, followed and stopped over the API', async (t) => {
  const { root, store, engine, project, add, until } = await setup(t);
  const server = createServer({ store, engine, staticDir: path.join(root, 'dist'), claudeVersion: null });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (url: string, body: unknown) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const [a, b] = [add(write('a.txt', 'changed\n'), { check: SLOW }), add(write('b.txt', 'changed\n'), { check: SLOW })];
  await until(a.id, 'review');
  await until(b.id, 'review');
  for (const heads of [null, ['x'], { [a.id]: 1 }]) assert.equal((await post('/api/approvals', { heads })).status, 400);
  const { head } = store.task(a.id)!;
  assert.equal((await post('/api/approvals', { heads: { [a.id]: 'older' } })).status, 400);
  assert.equal((await post('/api/approvals', { heads: { [a.id]: head } })).status, 200);
  assert.equal((await (await fetch(`${base}/api/state`)).json() as Snapshot).tasks.find((x) => x.id === a.id)!.approved, head);
  const empty = await post('/api/trains', { projectId: project.id, taskIds: 'all' });
  assert.equal(empty.status, 400);
  assert.match((await empty.json() as { error: string }).error, /at least one/);
  const made = await post('/api/trains', { projectId: project.id, taskIds: [a.id, b.id] });
  assert.equal(made.status, 200);
  const train = await made.json() as Train;
  assert.deepEqual(train.cars.map((c) => c.taskId), [a.id, b.id]);
  const snapshot = await (await fetch(`${base}/api/state`)).json() as Snapshot;
  assert.equal(snapshot.trains[0]!.status, 'running');
  assert.equal((await post(`/api/trains/${train.id}/stop`, {})).status, 200);
  await engine.idle(project.id);
  assert.equal((await post(`/api/trains/${train.id}/stop`, {})).status, 400);
  const events: string[] = [];
  store.subscribe(0, (event) => { if (event.type === 'train') events.push(event.train.status); });
  assert.equal(events[0], 'running');
  assert.equal(events.at(-1), 'stopped');
});

test('the sample project shows a train with a change that only fails in combination', async (t) => {
  const { DemoAgent } = await import('../server/agents/demo.ts');
  const { store, dataDir, until } = await setup(t);
  const demo = new DemoAgent(0);
  const engine = new Engine({ store, dataDir, agents: { claude: demo, demo } });
  t.after(() => engine.shutdown());
  const project = await engine.addSample();
  const tasks = store.tasks().filter((x) => x.projectId === project.id);
  const [quantities, discounts, shipping, formatting, receipt] = tasks.map((x) => x.id) as [string, string, string, string, string];
  for (const x of tasks) assert.equal((await until(x.id, 'review')).checkResult!.ok, true, x.title);
  const { id } = await engine.startTrain(project.id, tasks.map((x) => x.id));
  await engine.idle(project.id);
  const train = store.train(id)!;
  assert.equal(train.status, 'arrived');
  assert.deepEqual(train.cars.map((c) => [c.taskId, c.state]), [[quantities, 'merged'], [formatting, 'merged'], [receipt, 'held'], [discounts, 'merged'], [shipping, 'held']]);
  assert.match(store.task(receipt)!.note, /works alone, but the check fails once it is combined with "Count item quantities" and "Show prices with two decimals"/);
  assert.match(store.task(receipt)!.checkResult!.output, /\$3\.50/);
  assert.match(store.task(shipping)!.note, /^This conflicts with main in src\/order\.js, now that "Add percentage discounts" is merged/);
  execFileSync(process.execPath, ['--test'], { cwd: project.path, env: { PATH: process.env.PATH } });

  // Both held changes are finished by their agents and follow on a second train.
  await engine.act(receipt, 'resolve');
  await engine.act(shipping, 'resolve');
  assert.equal((await until(receipt, 'review')).checkResult!.ok, true);
  assert.equal((await until(shipping, 'review')).checkResult!.ok, true);
  await engine.startTrain(project.id, [receipt, shipping]);
  await engine.idle(project.id);
  for (const x of tasks) assert.equal(store.task(x.id)!.status, 'merged', x.title);
  execFileSync(process.execPath, ['--test'], { cwd: project.path, env: { PATH: process.env.PATH } });
});
