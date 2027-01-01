import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { MERGE_STOPPED, ON_TRAIN, conflictNote, duration, type AppEvent, type Status, type Task, type Train } from '../shared/types.ts';
import { ClaudeAgent, claudeArgs, interpret } from '../server/agents/claude.ts';
import { findOutside, openGate, readHosts } from '../server/gate.ts';
import { gitProblem, gitVersion, parseHunks } from '../server/git.ts';
import { createServer, isTrusted } from '../server/http.ts';
import { isOurProcess, runCheck, settled } from '../server/process.ts';
import { Store } from '../server/store.ts';
import { Feed, type FromFeed, type Port, type Source, type ToFeed } from '../web/src/feed.ts';
import { folderOf, nameOf } from '../web/src/names.ts';
import { newsBetween } from '../web/src/news.ts';
import { git, hang, setup, write } from './helpers.ts';

test('parses diffs, including lines that look like headers', () => {
  const [h] = parseHunks(['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -3,3 +3,3 @@ fn()', ' same', '--- old', '+++ new', ' end', '\\ No newline at end of file', ''].join('\n'));
  assert.equal(h!.header, 'fn()');
  assert.deepEqual(h!.lines, [
    { kind: 'same', text: 'same', oldLine: 3, newLine: 3 }, { kind: 'del', text: '-- old', oldLine: 4, newLine: null },
    { kind: 'add', text: '++ new', oldLine: null, newLine: 4 }, { kind: 'same', text: 'end', oldLine: 5, newLine: 5, unended: true },
  ]);
});

test('a diff shows what no line of it can: how a file ends, and that it became a program or a link', async (t) => {
  const { repo, engine, add, until } = await setup(t);
  await fs.writeFile(path.join(repo, 'run.sh'), 'echo hi\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'script');
  const task = add(async (c) => {
    const at = (name: string): string => path.join(c.task.worktree, name);
    await fs.writeFile(at('a.txt'), 'one\ntwo\nthree');
    await fs.chmod(at('run.sh'), 0o755);
    await fs.symlink('/etc/hosts', at('link'));
    await fs.writeFile(at('empty'), '');
  });
  await until(task.id, 'review');
  const files = Object.fromEntries((await engine.diff(task.id)).map((f) => [f.path, f]));
  assert.deepEqual(files['a.txt']!.hunks[0]!.lines.slice(-2), [{ kind: 'del', text: 'three', oldLine: 3, newLine: null }, { kind: 'add', text: 'three', oldLine: null, newLine: 3, unended: true }]);
  assert.deepEqual([files['a.txt']!.mode, files['run.sh']!.mode, files.link!.mode, files.empty!.mode], [undefined, 'executable', 'symbolic link', undefined]);
  assert.deepEqual([files['run.sh']!.change, files['run.sh']!.hunks, files.link!.change], ['modified', [], 'added']);
});

test('a file that became a link shows only its own lines', async (t) => {
  const { repo, engine, add, until } = await setup(t);
  const task = add(async (c) => {
    const at = (name: string): string => path.join(c.task.worktree, name);
    await fs.rm(at('b.txt'));
    await fs.symlink('a.txt', at('b.txt'));
  });
  await until(task.id, 'review');
  const [file] = await engine.diff(task.id);
  assert.equal(file!.mode, 'symbolic link');
  assert.deepEqual(file!.hunks.flatMap((h) => h.lines.map((l) => `${l.kind} ${l.text}`)), ['del bee', 'add a.txt']);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('a diff is numbered correctly whatever the person has told Git about blank lines', async (t) => {
  const { repo, engine, add, until } = await setup(t);
  git(repo, 'config', 'diff.suppressBlankEmpty', 'true');
  await fs.writeFile(path.join(repo, 'gaps.txt'), 'one\n\ntwo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'gaps');
  const task = add(write('gaps.txt', 'one\n\nTWO\n'));
  await until(task.id, 'review');
  const [file] = await engine.diff(task.id);
  assert.deepEqual(file!.hunks[0]!.lines.map((l) => [l.kind, l.text, l.newLine ?? l.oldLine]), [['same', 'one', 1], ['same', '', 2], ['del', 'two', 3], ['add', 'TWO', 3]]);
});

test('the files of a large change each keep their own lines', async (t) => {
  const { repo, engine, add, until } = await setup(t);
  const count = 60;
  for (let i = 0; i < count; i++) await fs.writeFile(path.join(repo, `f ${i}é.txt`), `old ${i}\n`);
  await fs.writeFile(path.join(repo, 'image.bin'), Buffer.from([0, 1, 2]));
  await fs.writeFile(path.join(repo, 'turns'), 'text\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'many');
  const task = add(async (c) => {
    const at = (name: string): string => path.join(c.task.worktree, name);
    for (let i = 0; i < count; i++) await fs.writeFile(at(`f ${i}é.txt`), `diff --git ${i}\n`);
    await fs.writeFile(at('image.bin'), Buffer.from([0, 9]));
    await fs.writeFile(at('huge.txt'), 'x\n'.repeat(3001));
    await fs.rm(at('turns'));
    await fs.symlink('a.txt', at('turns'));
  });
  await until(task.id, 'review');
  const files = new Map((await engine.diff(task.id)).map((f) => [f.path, f]));
  const lines = (name: string): string[] => files.get(name)!.hunks.flatMap((h) => h.lines.map((l) => `${l.kind} ${l.text}`));
  assert.equal(files.size, count + 3);
  for (let i = 0; i < count; i++) assert.deepEqual(lines(`f ${i}é.txt`), [`del old ${i}`, `add diff --git ${i}`]);
  assert.deepEqual(lines('turns'), ['del text', 'add a.txt']);
  assert.deepEqual([files.get('image.bin')!.binary, lines('image.bin'), files.get('huge.txt')!.tooLarge, lines('huge.txt')], [true, [], true, []]);
});

test('says so at the start when Git is missing or too old to merge without touching files', async () => {
  assert.match(gitProblem(null)!, /Git was not found/);
  assert.match(gitProblem('git version 2.39.5 (Apple Git-154)')!, /needs Git 2\.40 or newer, and this computer has 2\.39\.5/);
  assert.match(gitProblem('git version 1.9.0')!, /has 1\.9\.0/);
  for (const fine of ['git version 2.40.0', 'git version 2.52.0.windows.1', 'git version 3.0', 'git version 2.100.1', 'something else']) assert.equal(gitProblem(fine), null, fine);
  assert.equal(gitProblem(await gitVersion()), null, 'the Git these tests run with is new enough');
});

test('turns Claude Code output into activity', () => {
  assert.deepEqual(interpret({ type: 'assistant', message: { content: [{ type: 'text', text: 'Fixed /w/t/a.js' }, { type: 'tool_use', name: 'Edit', input: { file_path: '/w/t/src/a.js' } }, { type: 'thinking' }] } }, '/w/t'),
    [{ kind: 'say', text: 'Fixed a.js' }, { kind: 'tool', tool: 'Edit', text: '', file: 'src/a.js' }]);
  assert.deepEqual(interpret({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }, { type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'bad' }] }] } }, '/w/t'), [{ kind: 'error', text: 'bad' }]);
  assert.deepEqual(interpret({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: '<tool_use_error>There is no /w/t/src/b.js</tool_use_error>' }] } }, '/w/t'), [{ kind: 'error', text: 'There is no src/b.js' }]);
  const search = (input: Record<string, unknown>): string => interpret({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input }] } }, '/w/t')[0]!.text;
  assert.deepEqual([{}, { path: '/w/t' }, { path: '/w/t/src' }, { glob: '*.js' }, { path: '/w/t/src', glob: '*.js' }].map((x) => search({ pattern: 'total', ...x })), ['total', 'total', 'total in src', 'total in *.js', 'total in src/*.js']);
  assert.deepEqual(interpret({ type: 'something_new' }, '/w/t'), []);
});

test('Claude Code gets file tools only', () => {
  const args = claudeArgs({ task: { model: 'm', sessionId: 's', budgetUsd: 2 } as Task, resume: true });
  assert.ok(args.includes('--restricted'));
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Edit,Write,Glob,Grep');
  assert.equal(args[args.indexOf('--resume') + 1], 's');
  assert.equal(args[args.indexOf('--max-budget-usd') + 1], '2.00');
});

test('Claude Code runner reports results, limits, crashes and a missing program', async (t) => {
  const { root } = await setup(t);
  const run = async (script: string | null, signal = new AbortController().signal, spent = 0) => {
    const file = path.join(root, `fake-${Math.random()}`);
    if (script !== null) await fs.writeFile(file, `#!/bin/sh\ncat > /dev/null\n${script}\n`, { mode: 0o755 });
    const seen: string[] = [];
    const outcome = await new ClaudeAgent(file).run({ task: { worktree: root, model: 'm', sessionId: 's', budgetUsd: 1, costUsd: spent } as Task, prompt: 'p', resume: spent > 0, signal, report: (a) => seen.push(a.text), started: () => {} });
    return { ...outcome, seen };
  };
  assert.deepEqual(await run(`echo 'not json'; echo '{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}'; echo '{"type":"result","subtype":"success","total_cost_usd":0.5}'`), { ok: true, costUsd: 0.5, seen: ['hi'] });
  assert.equal((await run(`echo '{"type":"result","subtype":"success","total_cost_usd":0.75}'`, undefined, 0.5)).costUsd, 0.25, 'a resumed session reports its running total');
  assert.match((await run(`echo '{"type":"result","subtype":"error_max_budget_usd","is_error":true,"total_cost_usd":1}'`)).error!, /spending limit/);
  assert.match((await run('echo broken >&2; exit 3')).error!, /broken/);
  assert.equal((await run('echo "No conversation found with session ID: s" >&2; exit 1', undefined, 0.5)).lost, true);
  assert.match((await run(null)).error!, /not installed/);
  const started = Date.now();
  assert.equal((await run('sleep 30', AbortSignal.timeout(150))).ok, false);
  assert.ok(Date.now() - started < 4000);
});

test('events replay without gaps or repeats, even when more arrive meanwhile', async (t) => {
  const { store, add, until } = await setup(t);
  await until(add(write('a.txt', 'x\n')).id, 'review');
  const middle = Math.floor(store.lastSeq() / 2);
  const seen: AppEvent[] = [];
  const stop = store.subscribe(middle, (e) => seen.push(e));
  await until(add(write('b.txt', 'y\n')).id, 'review');
  stop();
  assert.deepEqual(seen.map((e) => e.seq), Array.from({ length: store.lastSeq() - middle }, (_, i) => middle + 1 + i));
  const latest = new Map(seen.flatMap((e) => (e.type === 'task' ? [[e.task.id, e.task]] : [])));
  for (const [id, task] of latest) assert.deepEqual(task, store.task(id));
});

test('pages that share a connection each get every event once, whenever they join', () => {
  type Hear = (m?: MessageEvent<string>) => void;
  const sources: { url: string; said: Record<string, Hear>; closed: boolean; readyState: number; onopen?: Hear; onerror?: Hear; onmessage?: Hear }[] = [];
  const feed = new Feed((url) => {
    const source = { url, said: {} as Record<string, Hear>, closed: false, readyState: 1, addEventListener(name: string, listener: Hear) { this.said[name] = listener; }, close() { this.closed = true; } };
    sources.push(source);
    return source as unknown as Source;
  });
  const message = (data: unknown): MessageEvent<string> => ({ data }) as MessageEvent<string>;
  const happen = (...seqs: number[]): void => { for (const seq of seqs) sources.at(-1)!.onmessage!(message(JSON.stringify({ seq }))); };
  const join = () => {
    const heard: FromFeed[] = [];
    const port: Port = { onmessage: null, postMessage: (m) => heard.push(m) };
    feed.join(port);
    const say = (data: ToFeed): void => port.onmessage!({ data } as MessageEvent<ToFeed>);
    return { heard, say, seqs: () => heard.flatMap((m) => ('event' in m ? [m.event.seq] : [])) };
  };
  const [a, b, c] = [join(), join(), join()];
  a.say({ seq: 10, db: 'x' });
  sources[0]!.onopen!();
  sources[0]!.said.run!(message('first'));
  happen(11, 12, 13);
  b.say({ seq: 12, db: 'x' });
  happen(14);
  assert.deepEqual([a.seqs(), b.seqs()], [[11, 12, 13, 14], [13, 14]]);
  assert.deepEqual(b.heard.filter((m) => !('event' in m)), [{ run: 'first' }, { connected: true }]);
  c.say({ seq: 9, db: 'x' });
  assert.deepEqual(c.heard, [{ reset: 'now' }], 'from before the connection began, something would be missing');
  happen(...Array.from({ length: 300 }, (_, i) => 15 + i));
  c.say({ seq: 20, db: 'x' });
  assert.deepEqual(c.heard, [{ reset: 'now' }, { reset: 'now' }], 'and so it would from further back than is kept');
  assert.deepEqual([sources.length, sources[0]!.url], [1, '/api/stream?after=10&db=x']);

  sources[0]!.onerror!();
  assert.deepEqual(b.heard.at(-1), { connected: false });
  c.say({ seq: 314, db: 'x' });
  assert.deepEqual([sources.length, sources[0]!.closed, sources[1]!.url], [2, true, '/api/stream?after=314&db=x'], 'a page that got through shows that it is worth trying now');
  sources[1]!.onopen!();
  happen(315);
  for (const page of [a, b, c]) assert.deepEqual(page.heard.slice(-2), [{ connected: true }, { event: { seq: 315 } }]);

  const d = join();
  d.say({ seq: 3, db: 'y' });
  assert.deepEqual(a.heard.at(-1), { reset: 'now' }, 'the others follow a database that is gone');
  assert.equal(sources[2]!.url, '/api/stream?after=3&db=y');
  happen(4);
  assert.deepEqual([a.heard.at(-1), d.seqs()], [{ reset: 'now' }, [4]], 'nothing of the new one reaches a page that has not loaded it');
  a.say({ seq: 4, db: 'y' });
  sources[2]!.said.reset!(message('{}'));
  assert.deepEqual([a.heard.at(-1), d.heard.at(-1), sources[2]!.closed], [{ reset: 'now' }, { reset: 'now' }, true]);

  a.say({ seq: 5, db: 'z' });
  d.say({ seq: 5, db: 'z' });
  a.say('leave');
  assert.equal(sources[3]!.closed, false);
  d.say('leave');
  assert.equal(sources[3]!.closed, true, 'nobody is left to follow it for');
  a.say({ seq: 6, db: 'z' });
  Object.assign(sources[4]!, { readyState: 2 }).onerror!();
  assert.deepEqual(a.heard.slice(-2), [{ connected: false }, { reset: 'soon' }], 'a wrong answer is not asked for again at once');
});

test('old state changes are cleared from the log, while history and the latest changes stay', async (t) => {
  const { root, store, add, until } = await setup(t);
  const task = add(write('a.txt', 'x\n'), { check: 'echo a long report' });
  await until(task.id, 'review');
  for (let i = 0; i < 40; i++) store.update(task.id, { note: `note ${i}` });
  const last = store.lastSeq();
  const history = store.activity(task.id);
  const count = (): number => { let n = 0; store.subscribe(0, () => n++)(); return n; };
  const before = count();

  store.compact(10);
  assert.equal(count(), history.length + 10, `${before} events before`);
  assert.equal(store.lastSeq(), last);
  assert.deepEqual(store.activity(task.id), history, 'what the agent did is history, and is kept');
  assert.equal(store.task(task.id)!.note, 'note 39', 'the state itself is untouched');
  assert.equal(store.canReplay(last - 10), true);
  assert.equal(store.canReplay(last - 11), false, 'a page that far behind has to load everything again');
  const seen: number[] = [];
  store.subscribe(last - 10, (e) => seen.push(e.seq))();
  assert.deepEqual(seen, Array.from({ length: 10 }, (_, i) => last - 9 + i), 'from the oldest place still allowed, nothing is missing');

  store.compact(10_000);
  assert.equal(store.canReplay(last - 10), true, 'keeping more later does not pretend the cleared part is back');
  assert.equal(store.canReplay(last - 11), false);
  const reopened = new Store(path.join(root, 'data/db.sqlite'));
  assert.equal(reopened.canReplay(last - 11), false, 'and a restart remembers');
  reopened.close();
  store.update(task.id, { note: 'next' });
  assert.equal(store.lastSeq(), last + 1);
});

test('time spent is written the way a person would say it', () => {
  const said = (seconds: number): string => duration(seconds * 1000);
  assert.deepEqual([0, 0.9, 42, 59.999, 60, 185, 3599, 3600, 4350, 90_000].map(said), ['0s', '0s', '42s', '59s', '1m 00s', '3m 05s', '59m 59s', '1h 00m', '1h 12m', '25h 00m']);
  assert.equal(duration(-500), '0s', 'a clock that is a little behind never shows a negative time');
});

test('projects that share a name can be told apart', () => {
  const at = (id: string, path: string, target: string) => ({ id, name: path.split('/').at(-1)!, path, target });
  const all = [at('1', '/code/shop/app', 'main'), at('2', '/code/bank/app', 'main'), at('3', '/code/bank/app', 'next'), at('4', '/code/site', 'main')];
  assert.deepEqual(all.map((p) => nameOf(p, all)), ['shop/app', 'bank/app (main)', 'bank/app (next)', 'site']);
  assert.deepEqual(all.map((p) => folderOf(p, all)), ['shop/app', 'bank/app', 'bank/app', 'site']);
});

test('news is what changed while nobody was looking, not what they did themselves', () => {
  const project = { id: 'p', name: 'shop', path: '/shop', target: 'main' };
  const task = (over: Partial<Task>): Task => ({ id: 't', projectId: 'p', title: 'Fix it', status: 'running', note: '', checkResult: null, ...over }) as Task;
  const train = (over: Partial<Train>): Train => ({ id: 'r', projectId: 'p', target: 'main', status: 'running', cars: [{ taskId: 't', title: 'Fix it', state: 'merged', reason: '' }, { taskId: 'u', title: 'Break it', state: 'held', reason: '' }], ...over }) as Train;
  const news = (from: Task[], to: Task[], trains: [Train[], Train[]] = [[], []]): string[] => newsBetween({ projects: [project], tasks: from, trains: trains[0] }, { projects: [project], tasks: to, trains: trains[1] }).map((n) => `${n.title}: ${n.text}`);
  assert.deepEqual(news([task({})], [task({ status: 'review' })]), ['Fix it: Ready for review (shop)']);
  assert.deepEqual(news([task({ status: 'checking' })], [task({ status: 'review', checkResult: { ok: false, output: '', ms: 1, where: 'branch' } })]), ['Fix it: Finished, but its check failed (shop)']);
  assert.deepEqual(news([task({})], [task({ status: 'review', note: conflictNote('main', ['a.txt']) })]), ['Fix it: Finished, but it conflicts with your branch (shop)']);
  assert.deepEqual(news([task({})], [task({ status: 'failed', note: 'Out of money' })]), ['Fix it: Stopped early: Out of money (shop)']);
  for (const [from, to] of [['running', 'cancelled'], ['review', 'merging'], ['review', 'review'], ['queued', 'running'], ['running', 'checking']] as const) assert.deepEqual(news([task({ status: from })], [task({ status: to })]), [], `${from} to ${to}`);
  assert.deepEqual(news([task({ status: 'merging' })], [task({ status: 'merged' })]), ['Fix it: Merged into main (shop)'], 'its check can take minutes');
  assert.deepEqual(news([task({ status: 'merging' })], [task({ status: 'review', note: 'The check fails.' })]), ['Fix it: Not merged. The check fails. (shop)']);
  assert.deepEqual(news([task({ status: 'merging' })], [task({ status: 'review', note: `${MERGE_STOPPED} Nothing moved.` })]), []);
  assert.deepEqual(news([task({ status: 'merging', note: ON_TRAIN })], [task({ status: 'merged' })]), [], 'the train tells it');
  assert.deepEqual(news([], [task({ status: 'review' })]), [], 'work that was there already is not news');
  assert.deepEqual(news([], [], [[train({})], [train({ status: 'arrived' })]]), ['The merge train arrived: 1 merged into main, 1 back with you (shop)']);
  assert.deepEqual(news([], [], [[train({})], [train({ status: 'stopped' })]]), []);
});

test('tasks are found by their status, in the order they were made', async (t) => {
  const { store, add, until } = await setup(t);
  const [a, b, c] = [add(hang), add(hang), add(hang)];
  for (const { id } of [a, b, c]) await until(id, 'running');
  const ids = (...statuses: Status[]): string[] => store.withStatus(...statuses).map((x) => x.id);
  store.update(a.id, { status: 'interrupted' });
  assert.deepEqual(ids('running', 'interrupted'), [a.id, b.id, c.id]);
  assert.deepEqual(ids('running'), [b.id, c.id]);
  assert.deepEqual(ids('merged'), []);
});

test('impossible status changes are refused', async (t) => {
  const { store, add, until } = await setup(t);
  const task = add(hang);
  await until(task.id, 'running');
  assert.throws(() => store.update(task.id, { status: 'merged' }), /cannot go from running to merged/);
});

test('the number of agents at once must be a whole number from 1 to 12', async (t) => {
  const { store, engine } = await setup(t);
  for (const bad of [0, 13, 2.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => engine.setParallel(bad), /between 1 and 12/, String(bad));
  assert.equal(store.settings().maxParallel, 3, 'a refused value changes nothing');
  engine.setParallel(12);
  assert.equal(store.settings().maxParallel, 12);
});

test('the spending limit must be at least one cent and at most $100', async (t) => {
  const { store, add } = await setup(t);
  for (const bad of [0, 0.004, -1, 100.01, Number.NaN]) assert.throws(() => add(hang, { budgetUsd: bad }), /between \$0\.01 and \$100/, String(bad));
  assert.equal(store.tasks().length, 0);
  assert.equal(add(hang, { budgetUsd: 0.01 }).budgetUsd, 0.01);
  assert.equal(add(hang, { budgetUsd: 100 }).budgetUsd, 100);
});

test('a failed check can go back by itself from 0 to 5 times', async (t) => {
  const { store, engine, add } = await setup(t);
  for (const bad of [-1, 6, 1.5, Number.NaN]) assert.throws(() => add(hang, { fixRounds: bad }), /from 0 to 5 times/, String(bad));
  assert.equal(store.tasks().length, 0);
  const { id } = add(hang);
  assert.throws(() => engine.setFixRounds(id, 6), /from 0 to 5 times/);
  engine.setFixRounds(id, 5);
  assert.equal(store.task(id)!.fixRounds, 5);
  await engine.act(id, 'cancel');
  await engine.act(id, 'discard');
  assert.throws(() => engine.setFixRounds(id, 1), /This task is discarded/);
});

test('a title pasted with line breaks is kept on one line', async (t) => {
  const { repo, engine, add, until } = await setup(t);
  const task = add(write('a.txt', 'x\n'), { title: ' Fix the\n\tlogin   redirect\r\n' });
  assert.equal(task.title, 'Fix the login redirect');
  await until(task.id, 'review');
  await engine.act(task.id, 'approve');
  assert.equal(git(repo, 'log', '-1', '--format=%s'), 'Merge "Fix the login redirect"');
  assert.throws(() => add(hang, { title: ' \n ' }), /needs a title/);
});

test('branch names are made from the title and stay tidy', async (t) => {
  const { add } = await setup(t);
  const name = (title: string): string => add(hang, { title }).branch.replace(/-[0-9a-f]{6}$/, '');
  assert.equal(name('Fix the login redirect!'), 'switchyard/fix-the-login-redirect');
  assert.equal(name(`${'a'.repeat(39)} and more`), `switchyard/${'a'.repeat(39)}`, 'a long title is not cut just after a hyphen');
  assert.equal(name(`${'a'.repeat(40)} and more`), `switchyard/${'a'.repeat(40)}`);
  assert.equal(name('  ¿Qué?  '), 'switchyard/que');
  assert.equal(name('Ändere die Übersicht'), 'switchyard/andere-die-ubersicht');
  assert.equal(name('日本語'), 'switchyard/task');
});

test('only this app may talk to the server', () => {
  const json = { 'content-type': 'application/json' };
  const ok = { host: 'localhost:4317', origin: 'http://localhost:4317' };
  assert.equal(isTrusted({ ...ok, ...json }, 'POST'), true);
  assert.equal(isTrusted({ host: 'evil.com:4317' }, 'GET'), false);
  assert.equal(isTrusted({ host: 'localhost.evil.com' }, 'GET'), false);
  assert.equal(isTrusted({ ...ok, ...json, origin: 'https://evil.com' }, 'POST'), false);
  assert.equal(isTrusted({ ...ok, ...json, origin: 'null' }, 'POST'), false);
  assert.equal(isTrusted({ host: ok.host, 'content-type': 'text/plain' }, 'POST'), false);
  assert.equal(isTrusted({ host: ok.host, 'sec-fetch-site': 'cross-site' }, 'GET'), false);
});

test('serves the API and nothing outside its folder', async (t) => {
  const { root, store, engine, project } = await setup(t);
  await fs.mkdir(path.join(root, 'dist'));
  await fs.writeFile(path.join(root, 'dist/index.html'), 'APP');
  await fs.writeFile(path.join(root, 'secret.txt'), 'SECRET');
  const server = createServer({ store, engine, staticDir: path.join(root, 'dist'), claudeVersion: null });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;
  const page = await fetch(base);
  assert.equal(await page.text(), 'APP');
  assert.equal(page.headers.get('cache-control'), 'no-cache', 'the page is always asked for again, since it names the current files');
  await fs.mkdir(path.join(root, 'dist/assets'));
  await fs.writeFile(path.join(root, 'dist/assets/index-abc123.js'), '1');
  const asset = await fetch(`${base}/assets/index-abc123.js`);
  assert.equal(asset.headers.get('content-type'), 'text/javascript');
  assert.match(asset.headers.get('cache-control')!, /immutable/, 'files named after their contents are kept');
  const raw = await new Promise<number>((resolve) => http.get({ port, host: '127.0.0.1', path: '/..%2fsecret.txt' }, (r) => { r.resume(); resolve(r.statusCode!); }));
  assert.equal(raw, 404);
  assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400, 'a path that cannot be decoded is the sender\'s mistake');
  const post = (url: string, body: unknown) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const bad = await post('/api/tasks', { projectId: project.id, title: 'x', prompt: 'y', model: '--evil', budgetUsd: 1 });
  assert.equal(bad.status, 400);
  assert.match((await bad.json() as { error: string }).error, /Choose a model/);
  const long = await post('/api/tasks', { projectId: project.id, title: 'x'.repeat(121), prompt: 'y', agent: 'demo', model: 'm', budgetUsd: 1 });
  assert.equal(long.status, 400);
  assert.match((await long.json() as { error: string }).error, /at most 120 characters/);
  assert.equal(store.tasks().length, 0);
  for (const text of ['one', 'two', 'three']) store.log({ taskId: 't', kind: 'say', text });
  const steps = async (query: string): Promise<string[]> => ((await (await fetch(`${base}/api/tasks/t/activity${query}`)).json()) as { text: string }[]).map((a) => a.text);
  assert.deepEqual(await steps('?last=2'), ['two', 'three']);
  assert.deepEqual(await steps(''), ['one', 'two', 'three']);
  assert.equal((await post('/api/projects', { path: '/' })).status, 400);
  const gone = await post('/api/projects/no-such-project/remove', {});
  assert.deepEqual([gone.status, await gone.json()], [400, { error: 'Unknown project' }]);
  assert.equal((await post(`/api/projects/${project.id}/remove`, {})).status, 200);
  assert.equal(((await (await fetch(`${base}/api/state`)).json()) as { projects: unknown[] }).projects.length, 0);
  const stream = await fetch(`${base}/api/stream?after=0`);
  const first = new TextDecoder().decode((await stream.body!.getReader().read()).value);
  assert.match(first, /^event: run\ndata: \S+\n\nid: 1\ndata: \{"type":"project"/);
});

test('a request to merge is answered once the merge is under way, not when it is over', async (t) => {
  const { root, repo, store, engine, add, until } = await setup(t);
  // The check ends at once in the copy of the task, and waits for a signal in the merged result.
  const go = path.join(root, 'go');
  const task = add(write('b.txt', 'agent\n'), { check: `[ ! -f later.txt ] || while [ ! -f '${go}' ]; do sleep 0.05; done` });
  await until(task.id, 'review');
  await fs.writeFile(path.join(repo, 'later.txt'), '');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'later');
  const server = createServer({ store, engine, staticDir: root, claudeVersion: null });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const approve = () => fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/tasks/${task.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal((await approve()).status, 200);
  assert.equal(store.task(task.id)!.status, 'merging');
  const again = await approve();
  assert.equal(again.status, 400, 'a refusal is still heard');
  assert.match((await again.json() as { error: string }).error, /This task is merging/);
  await fs.writeFile(go, '');
  await until(task.id, 'merged');
});

test('a page that was following a different database is told to load everything again', async (t) => {
  const { root, store, engine, add } = await setup(t);
  const server = createServer({ store, engine, staticDir: path.join(root, 'dist'), claudeVersion: null });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const start = async (query: string, headers: Record<string, string> = {}): Promise<string> => new TextDecoder().decode((await (await fetch(`${base}/api/stream?${query}`, { headers })).body!.getReader().read()).value);
  const { db, seq } = await (await fetch(`${base}/api/state`)).json() as { db: string; seq: number };
  assert.equal(db, store.id);
  const reopened = new Store(path.join(root, 'data/db.sqlite'));
  assert.equal(reopened.id, db, 'the name is kept across restarts');
  reopened.close();

  add(hang);
  assert.match(await start(`after=${seq}&db=${db}`), /^event: run\ndata: \S+\n\nid: \d+\ndata: \{"type":"task"/, 'the usual case just carries on');
  assert.equal(await start(`after=${seq}&db=another`), 'event: reset\ndata: {}\n\n');
  assert.equal(await start(`after=${seq + 1000}&db=${db}`), 'event: reset\ndata: {}\n\n');
  assert.equal(await start(`after=0&db=${db}`, { 'last-event-id': String(seq + 1000) }), 'event: reset\ndata: {}\n\n', 'a browser that reconnects names its place in a header');
});

test('the command explains itself and refuses arguments it would otherwise ignore', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../server/main.ts'), ...args], { encoding: 'utf8', timeout: 20_000 });
  const help = run('--help');
  assert.equal(help.status, 0);
  for (const setting of ['PORT', 'SWITCHYARD_HOME', 'SWITCHYARD_CHECK_MINUTES']) assert.match(help.stdout, new RegExp(`^  ${setting} `, 'm'));
  assert.equal(run('-h').stdout, help.stdout);
  assert.match(run('--version').stdout, /^\d+\.\d+\.\d+\n$/);
  const wrong = run('--port', '3000');
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /takes no arguments, so "--port" was not understood/);
  assert.match(wrong.stderr, /PORT {2,}the port to listen on/, 'and it shows what would have worked');
});

/** Starts the real program on a free port, and answers once it is up or has given up. */
async function startProgram(t: TestContext, env: NodeJS.ProcessEnv) {
  const probe = http.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => probe.once('listening', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../server/main.ts')], { env: { ...process.env, PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  return await new Promise<{ child: typeof child; port: number; said: string }>((resolve) => {
    let said = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (d: Buffer) => { said += d; if (said.includes('running at')) resolve({ child, port, said }); });
    child.on('close', (code) => resolve({ child, port, said: `${said}code ${code}` }));
  });
}

const postTo = (port: number) => async (url: string, body: object): Promise<{ id: string }> =>
  await (await fetch(`http://127.0.0.1:${port}/api/${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as { id: string };

/** The number of a process, once it has been written to a file. */
async function pidIn(t: TestContext, file: string): Promise<number> {
  let pid = 0;
  while (!pid) { pid = Number(await fs.readFile(file, 'utf8').catch(() => '0')); await new Promise((resolve) => setTimeout(resolve, 20)); }
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone, as it should be */ } });
  return pid;
}

test('closing the terminal stops the agents too', { timeout: 120_000 }, async (t) => {
  const { root, repo } = await setup(t);
  const bin = path.join(root, 'bin');
  const pidFile = path.join(root, 'agent.pid');
  await fs.mkdir(bin);
  // Stands in for Claude Code, and would work for a long time.
  await fs.writeFile(path.join(bin, 'claude'), `#!/bin/sh\n[ "$1" = --version ] && { echo test; exit; }\necho $$ > '${pidFile}.new' && mv '${pidFile}.new' '${pidFile}'\nexec sleep 100\n`, { mode: 0o755 });
  const { child, port } = await startProgram(t, { SWITCHYARD_HOME: path.join(root, 'home'), PATH: `${bin}:${process.env.PATH}` });
  const post = postTo(port);
  const project = await post('projects', { path: repo });
  await post('tasks', { projectId: project.id, title: 'Long work', prompt: 'x', model: 'm', check: '', budgetUsd: 1 });
  const agent = await pidIn(t, pidFile);
  const gone = new Promise((resolve) => child.once('exit', resolve));
  // Nobody is left to read what it writes.
  child.stdout.destroy();
  child.stderr.destroy();
  child.kill('SIGHUP');
  assert.equal(await gone, 0);
  assert.throws(() => process.kill(agent, 0), /ESRCH/);
});

test('an error that ends Switchyard ends its agents too', { timeout: 120_000 }, async (t) => {
  const { root, repo } = await setup(t);
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const pidFile = path.join(root, 'agent.pid');
  await fs.mkdir(bin);
  // Has something to say all the time.
  const line = '{"type":"assistant","message":{"content":[{"type":"text","text":"x"}]}}';
  await fs.writeFile(path.join(bin, 'claude'), `#!/bin/sh\n[ "$1" = --version ] && { echo test; exit; }\necho $$ > '${pidFile}.new' && mv '${pidFile}.new' '${pidFile}'\nwhile :; do echo '${line}'; sleep 0.1; done\n`, { mode: 0o755 });
  const { child, port } = await startProgram(t, { SWITCHYARD_HOME: home, PATH: `${bin}:${process.env.PATH}` });
  const post = postTo(port);
  const project = await post('projects', { path: repo });
  await post('tasks', { projectId: project.id, title: 'Talkative', prompt: 'x', model: 'm', check: '', budgetUsd: 1 });
  const agent = await pidIn(t, pidFile);
  let said = '';
  child.stderr.on('data', (d: Buffer) => { said += d; });
  const gone = new Promise((resolve) => child.once('exit', resolve));
  // Nothing can be written any more, as on a full disk.
  const db = new DatabaseSync(path.join(home, 'switchyard.sqlite'));
  t.after(() => db.close());
  db.exec("CREATE TRIGGER full_events BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  assert.equal(await gone, 1);
  assert.match(said, /disk is full[\s\S]*stopped its agents/);
  for (const end = Date.now() + 20_000; ;) {
    try { process.kill(agent, 0); } catch { break; }
    assert.ok(Date.now() < end, 'it is still running');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

test('a check that outlived a crash is stopped at the next start', { timeout: 120_000 }, async (t) => {
  const { root, repo } = await setup(t);
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'claude'), `#!/bin/sh\n[ "$1" = --version ] && { echo test; exit; }\necho x > new.txt\necho '{"type":"result","subtype":"success"}'\n`, { mode: 0o755 });
  const env = { SWITCHYARD_HOME: home, PATH: `${bin}:${process.env.PATH}` };
  const { child, port } = await startProgram(t, env);
  const post = postTo(port);
  const project = await post('projects', { path: repo });
  const task = await post('tasks', { projectId: project.id, title: 'Endless check', prompt: 'x', model: 'm', check: 'echo $$ > pid.new && mv pid.new pid.txt && sleep 100', budgetUsd: 1 });
  const check = await pidIn(t, path.join(home, 'worktrees', task.id, 'pid.txt'));
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await gone;
  assert.ok(process.kill(check, 0), 'it does not end with Switchyard');
  await startProgram(t, env);
  for (const end = Date.now() + 20_000; ;) {
    try { process.kill(check, 0); } catch { break; }
    assert.ok(Date.now() < end, 'it is still running');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

test('settings that are present but empty mean the usual values', { timeout: 120_000 }, async (t) => {
  const { root } = await setup(t);
  // With another home folder, so that the usual place is not the one of the person running the tests.
  const { child, said } = await startProgram(t, { HOME: root, SWITCHYARD_HOME: '', PORT: ' ', SWITCHYARD_CHECK_MINUTES: '' });
  assert.match(said, /running at http:\/\/localhost:4317|Port 4317 is in use/);
  assert.ok((await fs.stat(path.join(root, '.switchyard', 'worktrees'))).isDirectory());
  child.kill('SIGKILL');
});

test('says so when its data cannot be kept where it was told to', { timeout: 120_000 }, async (t) => {
  const { root, first } = await setup(t);
  const sealed = path.join(root, 'sealed');
  await fs.mkdir(path.join(sealed, 'worktrees'), { recursive: true });
  await fs.chmod(sealed, 0o500);
  first(() => fs.chmod(sealed, 0o700)); // or it could not be cleared away
  await fs.writeFile(path.join(root, 'file'), '');
  for (const home of [sealed, path.join(root, 'file', 'inside')]) {
    const { said } = await startProgram(t, { SWITCHYARD_HOME: home });
    assert.ok(said.startsWith(`Switchyard cannot keep its data in ${home}: `), said);
    assert.match(said, /SWITCHYARD_HOME to another one\.\ncode 1$/);
  }
});

test('a second copy cannot take over a data folder that is in use', { timeout: 120_000 }, async (t) => {
  const { root } = await setup(t);
  const home = path.join(root, 'home');
  const start = () => startProgram(t, { SWITCHYARD_HOME: home });
  const first = await start();
  assert.match(first.said, /running at/);
  assert.match((await start()).said, /^Switchyard is already running with the data in .*home\. .*SWITCHYARD_HOME.*\ncode 1$/, 'even on another port');
  const gone = new Promise((resolve) => first.child.once('close', resolve));
  first.child.kill('SIGKILL');
  await gone;
  assert.match((await start()).said, /running at/, 'a crash does not leave the folder claimed');
});

test('says how to build the interface when it has not been built', async (t) => {
  const { root, store, engine } = await setup(t);
  const server = createServer({ store, engine, staticDir: path.join(root, 'missing'), claudeVersion: null });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const home = await fetch(base);
  assert.equal(home.status, 503);
  assert.match(await home.text(), /npm run build/);
  assert.equal((await fetch(`${base}/assets/app.js`)).status, 404);
  assert.equal((await fetch(`${base}/api/state`)).status, 200, 'the API does not need the interface');
});

test('a check finds the same Node and tools installed with Homebrew, but not the rest of the PATH', async (t) => {
  const { root } = await setup(t);
  const tmp = path.join(root, 'tmp');
  await fs.mkdir(tmp);
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = `${root}/private-tools:${PATH}`;
  const run = (command: string) => runCheck(command, { cwd: root, tmp, readable: [], timeoutMs: 20_000, signal: new AbortController().signal });
  const dirs = (await run('echo "$PATH"')).output.split(':');
  assert.equal(dirs[0], path.dirname(await fs.realpath(process.execPath)));
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']) assert.ok(dirs.includes(dir), dir);
  assert.ok(!dirs.includes(`${root}/private-tools`));
  assert.equal(new Set(dirs).size, dirs.length, 'no folder is searched twice');
  assert.equal((await run('node -p process.version')).output, process.version);
});

test('hosts are written one way, and what would open more than it says is refused', async () => {
  assert.deepEqual(readHosts(['Registry.npmjs.org', ' https://registry.npmjs.org/left-pad ', '', 'example.com.', 'example.com:80', '10.0.0.7:8080', '127.0.0.1:5432', '[::1]:5432', 'localhost:5432', 'bücher.example', '[2001:DB8::1]:443']),
    ['registry.npmjs.org', 'example.com', 'example.com:80', '10.0.0.7:8080', 'localhost:5432', 'xn--bcher-kva.example', '[2001:db8::1]:443']);
  for (const bad of ['*.example.com', '*', 'two words', 'user@example.com', 'ftp://example.com', 'example.com:70000', 'https://', '-:x']) assert.throws(() => readHosts([bad]), /is not a host/, bad);
  for (const every of ['localhost', '127.0.0.1', 'http://localhost/']) assert.throws(() => readHosts([every]), /needs a port, as in localhost:5432/, every);
  // Other spellings of this computer. The numbers are 127.0.0.1 as well.
  for (const here of ['127.0.0.2:80', '0.0.0.0:80', '[::]:80', '[::ffff:127.0.0.1]:80', 'app.localhost:80']) assert.throws(() => readHosts([here]), /is this computer/, here);
  assert.deepEqual(readHosts(['2130706433:81', '0x7f.1:82']), ['localhost:81', 'localhost:82']);
  assert.throws(() => readHosts(['example.com:0']), /from 1 to 65535/);
  assert.throws(() => readHosts(['127.0.0.1:4317'], 4317), /is Switchyard itself/);
  assert.throws(() => readHosts(Array.from({ length: 51 }, (_, i) => `h${i}.test`)), /at most 50/);
  await assert.rejects(findOutside('localhost'), /leads back to this computer/, 'whatever name it goes by');
});

test('the way out of a check passes on only what is listed, and only for that check', async (t) => {
  const asked: string[] = [];
  const service = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (text) => { body += text; }).on('end', () => { asked.push(`${req.method} ${req.headers.host} ${req.url} ${body}`); res.writeHead(201, { 'x-kept': 'yes' }).end(JSON.stringify(req.headers)); });
  });
  await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
  const { port } = service.address() as { port: number };
  const looked: string[] = [];
  const gate = await openGate([`fixtures.test:${port}`, 'web.test', 'localhost:9', 'gone.test'], { own: 9, find: async (host) => { looked.push(host); if (host === 'gone.test') throw new Error('gone.test was not found'); return [{ address: '127.0.0.1', family: 4 }]; } });
  t.after(() => { gate.close(); service.close(); });
  assert.equal(gate.ports.length, 1, 'the port of Switchyard stays closed even if it was listed before Switchyard moved there');
  const key = `Basic ${Buffer.from(new URL(gate.env.HTTP_PROXY!).username + ':' + new URL(gate.env.HTTP_PROXY!).password).toString('base64')}`;
  const ask = (url: string, over: http.RequestOptions = {}, body: string[] = []) => new Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: gate.ports[0], path: url, headers: { 'proxy-authorization': key }, ...over }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (more) => { text += more; }).on('end', () => resolve({ status: res.statusCode!, text, headers: res.headers }));
    });
    req.on('connect', (res, socket, head) => { socket.destroy(); resolve({ status: res.statusCode!, text: String(head), headers: res.headers }); });
    req.on('error', reject);
    for (const part of body) req.write(part);
    req.end();
  });
  const got = await ask(`http://FIXTURES.test:${port}/a?b=c`, { headers: { 'proxy-authorization': key, host: 'elsewhere.test', connection: 'x-hop', 'x-hop': '1', 'x-end': '2' } });
  assert.deepEqual([got.status, got.headers['x-kept'], asked.at(-1)], [201, 'yes', `GET FIXTURES.test:${port} /a?b=c `], 'the address decides where it goes, and is what the service is told');
  const heard = JSON.parse(got.text) as Record<string, string>;
  assert.deepEqual([heard['proxy-authorization'], heard['x-hop'], heard['x-end']], [undefined, undefined, '2']);
  await ask(`http://fixtures.test:${port}/up`, { method: 'POST' }, ['one ', 'two']);
  assert.equal(asked.at(-1), `POST fixtures.test:${port} /up one two`);
  assert.equal((await ask(`fixtures.test:${port}`, { method: 'CONNECT' })).status, 200);

  const count = asked.length;
  looked.length = 0;
  for (const [url, name] of [[`http://fixtures.test:${port + 1}/`, `fixtures.test:${port + 1}`], [`http://other.test:${port}/`, `other.test:${port}`], [`http://localhost:${port}/`, `localhost:${port}`], [`http://127.1:${port}/`, `localhost:${port}`], [`http://sub.web.test/`, 'sub.web.test'], ['http://web.test:81/', 'web.test:81'], ['http://localhost:9/', 'localhost:9']] as const) {
    const no = await ask(url);
    assert.deepEqual([no.status, no.text], [403, `This check may not reach ${name}\n`], url);
  }
  assert.equal((await ask('other.test:443', { method: 'CONNECT' })).status, 403);
  assert.deepEqual([asked.length, looked], [count, []], 'nothing was asked of them, not even where they are');
  assert.match(gate.refusal(), /^This check tried to reach fixtures\.test:\d+, other\.test:\d+, localhost:\d+, sub\.web\.test, web\.test:81, localhost:9, other\.test, which are not among the hosts it may reach, so it counts as failed\. To allow them, add them in the settings/);
  assert.deepEqual([(await ask('http://gone.test/')).status, (await ask('http://gone.test/')).text], [502, 'gone.test was not found\n']);
  assert.deepEqual([(await ask('/')).status, (await ask('http://a%20b/')).status], [400, 400]);
  const wrong = { headers: { 'proxy-authorization': 'Basic bm86bm8=' } };
  assert.deepEqual([(await ask(`http://fixtures.test:${port}/`, wrong)).status, (await ask(`fixtures.test:${port}`, { ...wrong, method: 'CONNECT' })).status], [407, 407]);
  assert.equal(asked.length, count);
});

test('long check output keeps its end, says that the start is missing, and stays readable', async (t) => {
  const { root } = await setup(t);
  const tmp = path.join(root, 'tmp');
  await fs.mkdir(tmp);
  const run = (command: string) => runCheck(command, { cwd: root, tmp, readable: [], timeoutMs: 20_000, signal: new AbortController().signal });
  const long = await run(`node -e "process.stdout.write('x' + 'é'.repeat(100000) + 'END')"`);
  assert.equal(long.ok, true);
  assert.match(long.output, /^\[The start of the output is not shown\]\né+END$/);
  assert.ok(!long.output.includes('\ufffd'), 'a character split between two reads is put back together');
  assert.equal((await run('echo short')).output, 'short');
});

test('check output is shown without colour codes and rewritten progress lines', async (t) => {
  const { root } = await setup(t);
  const result = await runCheck(String.raw`printf '\033[1;31mFAIL\033[0m login\n10%%\r50%%\r100%% done\r\nend\r'`, { cwd: root, tmp: root, readable: [], timeoutMs: 10_000, signal: new AbortController().signal });
  assert.equal(result.output, 'FAIL login\n100% done\nend');
  assert.equal(settled('one\n\ntwo\n'), 'one\n\ntwo\n');
  const started = performance.now();
  settled('x'.repeat(60_000));
  assert.ok(performance.now() - started < 200, 'one very long line, as a minifier prints, does not hold everything up');
});

test('a leftover agent is still recognised when the first lookups fail', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'switchyard-ps-'));
  const { PATH } = process.env;
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'our-marker'], { stdio: 'ignore' });
  t.after(async () => { process.env.PATH = PATH; child.kill('SIGKILL'); await fs.rm(dir, { recursive: true, force: true }); });
  // Fails once, then shows only a name, then answers properly.
  await fs.writeFile(path.join(dir, 'ps'), `#!/bin/sh\necho x >> '${dir}/calls'\ncase $(wc -l < '${dir}/calls' | tr -d ' ') in 1) exit 1;; 2) echo '(node)';; *) PATH='${PATH}' exec ps "$@";; esac\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${PATH}`;
  assert.equal(isOurProcess(child.pid!, 'our-marker'), true);
  assert.equal(isOurProcess(child.pid!, 'another-marker'), false);
  assert.equal(isOurProcess(999_999_999, 'our-marker'), false);
});
