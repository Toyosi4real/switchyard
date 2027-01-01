import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { DemoAgent } from '../server/agents/demo.ts';
import { Engine } from '../server/engine.ts';
import { canSandbox } from '../server/process.ts';
import { browserPath, openPage } from './browser.ts';
import { git, hang, setup, write } from './helpers.ts';

const options = { skip: browserPath ? false : 'no Chrome or Chromium found; set CHROME_PATH to one', timeout: 180_000 };

test('the sample can be tried, approved and sent off on the merge train from the page', options, async (t) => {
  const { store, engine: other, dataDir, project, first } = await setup(t);
  await other.removeProject(project.id);
  const demo = new DemoAgent(0);
  const engine = new Engine({ store, dataDir, agents: { claude: demo, demo } });
  first(() => engine.shutdown());
  const page = await openPage(t, { store, engine, first });
  await page.click('Try the sample project');
  await page.see('5 changes ready for you');
  await page.see('1 pair of changes will clash');
  await page.click('Approve all 5');
  await page.click('Send 5 changes to main');
  await page.see('Arrived. 3 merged into main, 2 held back for you.');
  assert.deepEqual(store.tasks().map((x) => x.status).sort(), ['merged', 'merged', 'merged', 'review', 'review']);
  assert.deepEqual(page.errors, []);
});

test('a change is reviewed with a comment on a line, sent back and then merged', options, async (t) => {
  const { repo, store, engine, agent, add, until, first } = await setup(t);
  const task = add(async (c) => { await write('a.txt', c.resume ? 'one\n2\nthree\n' : 'one\nTWO\nthree\n')(c); });
  const before = await until(task.id, 'review');
  const page = await openPage(t, { store, engine, first }, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.see('TWO');
  await page.click('Comment on line 2');
  await page.until(`document.activeElement.ariaLabel === 'Comment'`);
  await page.type('Use a digit');
  await page.click('Comment on line 3');
  await page.until(`document.activeElement.value === 'Use a digit'`);
  await page.click('Comment on line 2');
  await page.until(`document.activeElement.value === 'Use a digit'`);
  await page.press('Enter', 'Meta');
  await page.click('Edit');
  await page.until(`document.activeElement.value === 'Use a digit'`);
  await page.run('document.activeElement.select()');
  await page.type('Use one digit');
  await page.click('Save comment');
  await page.until(`document.activeElement.ariaLabel === 'Comment on line 2'`);
  await page.click('Comment on removed line 2');
  await page.until(`document.activeElement.ariaLabel === 'Comment' && document.activeElement.value === ''`);
  await page.type('This was fine');
  await page.press('Enter', 'Meta');
  await page.click('Send with 2 comments');
  await until(task.id, 'queued', 'running', 'review');
  await page.until(`!document.body.innerText.includes('TWO') && document.body.innerText.includes('+1')`);
  assert.notEqual((await until(task.id, 'review')).head, before.head);
  assert.equal(agent.prompts.at(-1)!.prompt, 'a.txt:2 (TWO)\nUse one digit\n\na.txt:2 before your change, a line you removed (two)\nThis was fine');
  await page.click('Merge into main');
  await until(task.id, 'merged');
  assert.equal(await fs.readFile(path.join(repo, 'a.txt'), 'utf8'), 'one\n2\nthree\n');
  assert.deepEqual(page.errors, []);
});

test('an approval is for the version that was seen, and is kept while looking at another project', options, async (t) => {
  const s = await setup(t);
  git(s.repo, 'branch', 'release');
  const other = await s.engine.addProject(s.repo, 'release');
  const changing = s.add(async (c) => { await write('a.txt', c.resume ? 'two\n' : 'one\n')(c); }, { title: 'Changing' });
  const steady = s.add(write('b.txt', 'x\n'), { title: 'Steady' });
  const release = s.add(write('b.txt', 'y\n'), { title: 'For release', projectId: other.id });
  for (const { id } of [changing, steady, release]) await s.until(id, 'review');
  const at = (id: string): string => id.slice(0, 8);
  const page = await openPage(t, s, `#/${at(s.project.id)}`);
  await page.click('Approve all 2');
  await page.see('2 changes approved');
  await page.run(`location.hash = '#/${at(other.id)}/${at(release.id)}'`);
  await page.click('Approve for the train');
  await page.run(`location.hash = '#/${at(s.project.id)}'`);
  await page.see('2 changes approved');
  const reload = async (): Promise<void> => { await page.run('window.old = true'); await page.send('Page.reload'); await page.until(`!window.old && document.querySelector('h1')`); };
  await reload();
  await page.see('2 changes approved');
  await s.engine.act(changing.id, 'revise', 'again');
  await page.see('1 change approved');
  await s.until(changing.id, 'review');
  await page.see('2 changes ready for you');
  await page.see('1 change approved');
  await reload();
  await page.see('1 change approved');
  await page.run(`location.hash = '#/${at(s.project.id)}/${at(steady.id)}'`);
  await page.click('Approved for the train');
  await page.until(`document.querySelector('.actions [aria-pressed=false]')`);
  await reload();
  await page.until(`document.querySelector('.actions [aria-pressed=false]')`);
  await page.run(`location.hash = '#/${at(other.id)}/${at(release.id)}'`);
  await page.see('Approved for the train');
  assert.deepEqual(page.errors, []);
});

test('what a check prints can be read while it runs, on the change and on the merged result', options, async (t) => {
  const s = await setup(t);
  // Prints something, then waits for a file to appear beside it.
  const task = s.add(write('a.txt', 'x\n'), { check: 'echo "$(cat b.txt): building"; while [ ! -f go ]; do sleep 0.05; done; echo $((6 * 7)) tests' });
  await s.until(task.id, 'checking');
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.click('Check');
  await page.see('bee: building');
  assert.equal(await page.run(`document.body.innerText.includes('42 tests')`), false);
  await fs.writeFile(path.join(task.worktree, 'go'), '');
  await page.see('42 tests');
  await fs.writeFile(path.join(s.repo, 'b.txt'), 'merged\n');
  git(s.repo, 'commit', '-qam', 'later');
  await page.click('Merge into main');
  await page.see('is running on the merged result');
  await page.see('merged: building');
  await fs.writeFile(path.join(path.dirname(task.worktree), `merge-${task.id}`, 'go'), '');
  await s.until(task.id, 'merged');
  assert.equal(s.engine.output(task.id), null);
  assert.deepEqual(page.errors, []);
});

test('a file marked as viewed stays so until the agent changes it', options, async (t) => {
  const s = await setup(t);
  const task = s.add(async (c) => { await write('a.txt', 'new\n')(c); await write('b.txt', c.resume ? 'second\n' : 'first\n')(c); });
  await s.until(task.id, 'review');
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.see('0 of 2 viewed');
  const open = `[...document.querySelectorAll('details')].map((d) => d.open).join()`;
  await page.click('Viewed a.txt');
  await page.click('Viewed b.txt');
  await page.see('2 of 2 viewed');
  await page.until(`${open} === 'false,false'`);
  await page.click('Viewed b.txt');
  await page.until(`${open} === 'false,true'`);
  await page.click('Viewed b.txt');
  await s.engine.act(task.id, 'revise', 'again');
  await page.see('1 of 2 viewed');
  await page.until(`${open} === 'false,true' && document.body.innerText.includes('second')`);
  assert.deepEqual(page.errors, []);
});

test('a mistyped check is corrected on finished work, which is then checked again', options, async (t) => {
  const s = await setup(t);
  const task = s.add(write('a.txt', 'x\n'), { check: 'tets -f a.txt' });
  assert.equal((await s.until(task.id, 'review')).checkResult!.ok, false);
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.run(`document.getElementById('tab-check').click()`);
  await page.click('Change the command');
  await page.until(`document.activeElement.value === 'tets -f a.txt'`);
  await page.run('document.activeElement.select()');
  await page.type('test -f a.txt');
  await page.click('Save and run');
  await page.see('test -f a.txt passed in');
  await page.see('Merge into main');
  assert.equal(s.agent.prompts.length, 1, 'the agent is not paid again');
  assert.deepEqual(page.errors, []);
});

test('a half-written review and a half-written task survive a reload', options, async (t) => {
  const s = await setup(t);
  const task = s.add(write('a.txt', 'one\nTWO\nthree\n'));
  await s.until(task.id, 'review');
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.click('Comment on line 2');
  await page.until(`document.activeElement.ariaLabel === 'Comment'`);
  await page.type('Use a digit');
  await page.press('Enter', 'Meta');
  await page.run(`document.querySelector('.reply textarea').focus()`);
  await page.type('Nearly there');
  await page.click('New task');
  await page.until(`document.activeElement.maxLength === 120`);
  await page.type('Next idea');
  await page.run('window.old = true');
  await page.send('Page.reload');
  await page.until(`!window.old && document.querySelector('.reply textarea')?.value === 'Nearly there'`);
  await page.see('Use a digit');
  await page.see('Send with 1 comment');
  await page.click('New task');
  await page.until(`document.activeElement.value === 'Next idea'`);
  assert.deepEqual(page.errors, []);
});

test('a question before something final is asked and answered from the keyboard', options, async (t) => {
  const s = await setup(t);
  const task = s.add(write('a.txt', 'x\n'), { check: 'false' });
  await s.until(task.id, 'review');
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  const focused = (text: string): Promise<void> => page.until(`document.activeElement.innerText === '${text}'`);
  for (const [button, safe] of [['Discard', 'Keep'], ['Merge anyway...', 'Go back']] as const) {
    await page.click(button);
    await focused(safe);
    await page.press('Escape');
    await focused(button);
    await page.press('Enter');
    await focused(safe);
    await page.press('Enter');
    await focused(button);
  }
  assert.equal(s.store.task(task.id)!.status, 'review');
  assert.deepEqual(page.errors, []);
});

test('an agent is shown why its check failed and asked to fix it, with one button', options, async (t) => {
  const s = await setup(t);
  const task = s.add(async (c) => { await write('a.txt', c.resume ? 'right\n' : 'wrong\n')(c); }, { check: 'echo "a.txt is $(cat a.txt)"; grep -q right a.txt' });
  await s.until(task.id, 'review');
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.click('Ask the agent to fix it');
  await page.see('Merge into main');
  assert.equal(s.agent.prompts[1]!.prompt, `Make the check pass. Change a test only if the test itself is wrong.\n\nThe check \`${task.check}\` fails on your work as it is now. Its output ended:\na.txt is wrong`);
  assert.equal(s.store.task(task.id)!.checkResult!.ok, true);
  assert.deepEqual(page.errors, []);
});

test('a task that may fix its own check does so without a click, and stops at the limit', options, async (t) => {
  const s = await setup(t);
  let n = 0;
  s.agent.behaviour['claude-opus-5-6'] = async (c) => { await write('a.txt', `${++n}\n`)(c); };
  const page = await openPage(t, s);
  const choose = (rounds: number): Promise<void> => page.run(`{ const box = document.querySelector('.fixes select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(box, '${rounds}'); box.dispatchEvent(new Event('change', { bubbles: true })); }`);
  await page.click('New task');
  await page.until(`document.activeElement.maxLength === 120`);
  await page.type('Count to three');
  await page.run(`document.querySelector('dialog textarea').focus()`);
  await page.type('Count');
  assert.equal(await page.run(`document.querySelector('.fixes select').disabled`), true, 'without a check there is nothing to fix');
  await page.run(`document.querySelector('dialog input[placeholder="npm test"]').focus()`);
  await page.type('grep -q 3 a.txt');
  await page.until(`!document.querySelector('.fixes select').disabled`);
  await choose(2);
  await page.click('Start task');
  await page.see('Merge into main');
  const [task] = s.store.tasks();
  assert.equal(s.store.task(task!.id)!.checkResult!.ok, true);
  assert.equal(n, 3);

  await page.click('Check');
  await page.until(`document.querySelector('.fixes select')?.value === '2'`);
  await choose(1);
  await page.until(`document.querySelector('.fixes select').value === '1'`);
  await s.engine.act(task!.id, 'revise', 'Count on');
  await page.see('The check still fails after 1 automatic round, so it is back with you.');
  assert.equal(n, 5);
  assert.deepEqual(page.errors, []);
});

test('the keyboard opens the search, finds a task and stops it', options, async (t) => {
  const { store, engine, add, started, until, first } = await setup(t);
  add(hang, { title: 'Something else' });
  const task = add(hang, { title: 'Rename the login page' });
  await started(task.id);
  const page = await openPage(t, { store, engine, first });
  await page.see('2 agents at work');
  await page.press('k', 'Meta');
  await page.until(`document.activeElement.role === 'combobox'`);
  await page.type('login');
  await page.until(`document.querySelector('[role=option][aria-selected=true]')?.innerText.startsWith('Rename')`);
  await page.press('Enter');
  await page.until(`document.querySelector('h1').innerText === 'Rename the login page'`);
  assert.equal(await page.run('location.hash.split("/").length'), 3, 'the address names the task');
  assert.equal(await page.run(`document.querySelector('dialog')`), null);
  await page.click('Stop');
  await until(task.id, 'cancelled');
  await page.see('You stopped this task');
  assert.deepEqual(page.errors, []);
});

test('a project is given a longer time limit for its checks, and goes back to the usual one', options, async (t) => {
  const s = await setup(t);
  const page = await openPage(t, s);
  const save = async (value: string): Promise<void> => {
    await page.press('k', 'Meta');
    await page.click('Settings for repo');
    await page.until(`document.activeElement.type === 'number'`);
    await page.run('document.activeElement.select()');
    if (value) await page.type(value); else await page.run(`document.execCommand('delete')`);
    await page.click('Save');
    await page.until(`!document.querySelector('dialog')`);
  };
  await save('30');
  assert.equal(s.store.project(s.project.id)!.checkMinutes, 30);
  await save('');
  assert.equal(s.store.project(s.project.id)!.checkMinutes, undefined);
  assert.deepEqual(page.errors, []);
});

test('the hosts a check may reach are listed in the settings and shown with each result', { ...options, skip: options.skip || (canSandbox ? false : 'checks are only isolated on macOS') }, async (t) => {
  const s = await setup(t);
  const task = s.add(write('a.txt', 'x\n'), { check: 'true' });
  await s.until(task.id, 'review');
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  const reach = (text: string): Promise<void> => page.until(`document.querySelector('.reach')?.innerText.replace(/\\s+/g, ' ') === '${text}'`);
  await page.click('Check');
  await reach('Network none');
  const list = async (hosts: string): Promise<void> => {
    await page.press('k', 'Meta');
    await page.click('Settings for repo');
    await page.until(`document.querySelector('dialog .hosts')`);
    await page.run(`document.querySelector('dialog .hosts').select()`);
    await page.type(hosts);
    await page.click('Save');
  };
  await list('*.example.com');
  await page.see('"*.example.com" is not a host. Write one as in registry.npmjs.org or localhost:5432, each by its full name.');
  await page.press('Escape');
  await list('https://Registry.npmjs.org/\nlocalhost:5432');
  await page.until(`!document.querySelector('dialog')`);
  assert.deepEqual(s.store.project(s.project.id)!.hosts, ['registry.npmjs.org', 'localhost:5432']);
  // That result is from before.
  await reach('Network none');
  await s.engine.act(task.id, 'recheck');
  await reach('Network registry.npmjs.org localhost:5432');
  await s.until(task.id, 'review');
  s.engine.setProject(s.project.id, { hosts: [] });
  await page.see('passed in');
  await reach('Network registry.npmjs.org localhost:5432');
  assert.deepEqual(page.errors, []);
});

test('a screen reader hears what the agent does, but not the whole history', options, async (t) => {
  const s = await setup(t);
  let step = (_: string): void => {};
  const task = s.add(async (c) => { step = (file) => c.report({ kind: 'tool', tool: 'Edit', file, text: '' }); await hang(c); });
  await s.started(task.id);
  step('old.ts');
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.see('old.ts');
  const spoken = `document.querySelector('.panel .sr[role=status]').textContent`;
  assert.equal(await page.run(spoken), '');
  step('one.ts');
  await page.until(`${spoken} === 'Edited one.ts'`);
  for (const file of ['two.ts', 'three.ts', 'four.ts']) step(file);
  await page.see('four.ts');
  assert.equal(await page.run(spoken), 'Edited one.ts', 'a burst does not interrupt what is being read');
  await page.until(`${spoken} === 'Edited four.ts'`);
  assert.deepEqual(page.errors, []);
});

test('a finished task is announced wherever the person is in the app', options, async (t) => {
  const s = await setup(t);
  const other = s.add(hang);
  let finish = (): void => {};
  const task = s.add(async (c) => { await new Promise<void>((resolve) => { finish = resolve; }); await write('a.txt', 'x\n')(c); }, { title: 'Fix the login' });
  await s.started(task.id);
  const page = await openPage(t, s, `#/${other.projectId.slice(0, 8)}/${other.id.slice(0, 8)}`);
  finish();
  await page.until(`document.getElementById('news').textContent === 'Fix the login: Ready for review (repo)'`);
  assert.deepEqual(page.errors, []);
});

test('notifications are asked for with a click, shown only to someone who is elsewhere, and lead to the task', options, async (t) => {
  const s = await setup(t);
  const page = await openPage(t, s);
  // The browser's own prompt and notifications cannot be reached from here, so the page is given stand-ins.
  await page.run(`window.shown = []; window.looking = true; document.hasFocus = () => window.looking; window.focus = () => {};
    window.Notification = class { static permission = 'default'; static answer = 'denied'; static async requestPermission() { return Notification.permission = Notification.answer; } constructor(title, { body }) { this.title = title; this.body = body; shown.push(this); } close() {} }; null`);
  await page.click('Notify me when work needs me');
  await page.see('Notifications are blocked for Switchyard');
  await page.run(`Notification.answer = 'granted'`);
  await page.click('Notify me when work needs me');
  await page.until(`document.querySelector('.brand [aria-pressed=true]')`);
  const finish = async (title: string): Promise<string> => {
    const { id } = s.add(write(`${title}.txt`, 'x\n'), { title });
    await s.until(id, 'review');
    await page.until(`document.getElementById('news').textContent.startsWith('${title}')`);
    return id;
  };
  await finish('First');
  assert.equal(await page.run('shown.length'), 0, 'the page is in front');
  await page.run('looking = false');
  const second = await finish('Second');
  assert.deepEqual(await page.run('shown.map((n) => [n.title, n.body])'), [['Second', 'Ready for review (repo)']]);
  await page.run('shown[0].onclick()');
  await page.until(`location.hash.endsWith('${second.slice(0, 8)}')`);
  await page.click('Notify me when work needs me');
  await page.until(`document.querySelector('.brand [aria-pressed=false]')`);
  await finish('Third');
  assert.equal(await page.run('shown.length'), 1);
  assert.deepEqual(page.errors, []);
});

test('a page left open through thousands of steps still shows all of them', options, async (t) => {
  const s = await setup(t);
  let step = (_: string): void => {};
  const task = s.add(async (c) => { step = (text) => c.report({ kind: 'say', text }); await hang(c); });
  await s.started(task.id);
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.see('working');
  const total = 2600;
  for (let i = 1; i <= total; i++) {
    step(`step ${i}`);
    if (i % 200 === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const shown = `[...document.querySelectorAll('.log li.say p')].map((p) => p.textContent)`;
  await page.until(`${shown}.at(-1) === 'step ${total}'`);
  await page.until(`${shown}.length === ${total + 1}`);
  assert.deepEqual(page.errors, []);
});

test('changes can be watched while the agent makes them', options, async (t) => {
  const s = await setup(t);
  let step = async (_: string): Promise<void> => {};
  const task = s.add(async (c) => {
    // The step is announced first and made afterwards, as a real agent does.
    step = async (text) => { c.report({ kind: 'tool', tool: 'Edit', file: 'a.txt', text: '' }); await new Promise((resolve) => setTimeout(resolve, 200)); await write('a.txt', text)(c); };
    await hang(c);
  });
  await s.started(task.id);
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.click('Changes');
  await page.see('They appear here as the agent makes them');
  await step('one\nsecond\nthree\n');
  await page.see('second');
  assert.equal(await page.run(`document.querySelectorAll('button.num').length`), 0, 'lines that may still change take no comments');
  await step('one\nsecond\nthird\n');
  await page.see('third');
  await page.click('Stop');
  await page.see('what the agent had done when it stopped');
  await page.see('third');
  assert.deepEqual(page.errors, []);
});

test('a half-written task is still there after its dialog was closed, until it is sent', options, async (t) => {
  const s = await setup(t);
  const page = await openPage(t, s);
  const values = `[...document.querySelectorAll('dialog input[required]:not([type]), dialog textarea')].map((x) => x.value).join('|')`;
  await page.click('New task');
  await page.until(`document.activeElement.maxLength === 120`);
  await page.type('Fix the login');
  await page.run(`document.querySelector('dialog textarea').focus()`);
  await page.type('It loops for ever');
  await page.press('Escape');
  await page.until(`!document.querySelector('dialog')`);
  await page.click('New task');
  await page.until(`${values} === 'Fix the login|It loops for ever'`);
  s.agent.behaviour['claude-opus-5-6'] = hang;
  await page.click('Start task');
  await page.until(`!document.querySelector('dialog')`);
  assert.deepEqual(s.store.tasks().map((x) => [x.title, x.prompt]), [['Fix the login', 'It loops for ever']]);
  await page.click('New task');
  await page.until(`${values} === '|'`);
  assert.deepEqual(page.errors, []);
});

test('a task that went wrong is the start of a new one', options, async (t) => {
  const s = await setup(t);
  s.agent.behaviour['claude-sonnet-5-6'] = hang;
  const old = s.engine.addTask({ projectId: s.project.id, title: 'Fix the login', prompt: 'It loops', agent: 'claude', model: 'claude-sonnet-5-6', check: 'true', budgetUsd: 3 });
  await s.engine.act(old.id, 'cancel');
  await s.engine.act(old.id, 'discard');
  const page = await openPage(t, s, `#/${old.projectId.slice(0, 8)}/${old.id.slice(0, 8)}`);
  await page.click('New task');
  await page.until(`document.activeElement.maxLength === 120`);
  await page.type('Something else');
  await page.press('Escape');
  await page.click('Use as a new task');
  await page.until(`document.querySelector('dialog textarea')?.value === 'It loops'`);
  await page.run(`{ const box = document.querySelector('dialog textarea'); box.focus(); box.setSelectionRange(99, 99); }`);
  await page.type(' for ever');
  await page.click('Start task');
  await page.until(`!document.querySelector('dialog')`);
  const { title, prompt, model, check, budgetUsd } = s.store.tasks().at(-1)!;
  assert.deepEqual({ title, prompt, model, check, budgetUsd }, { title: 'Fix the login', prompt: 'It loops for ever', model: 'claude-sonnet-5-6', check: 'true', budgetUsd: 3 });
  await page.click('New task');
  await page.until(`document.activeElement.value === 'Something else'`);
  assert.deepEqual(page.errors, []);
});

test('a model that is no longer offered does not stop the next task', options, async (t) => {
  const s = await setup(t);
  for (const model of ['claude-sonnet-5-6', 'claude-old-1']) s.agent.behaviour[model] = hang;
  const add = (model: string) => s.engine.addTask({ projectId: s.project.id, title: model, prompt: 'x', agent: 'claude', model, check: '', budgetUsd: 1 });
  const [known, old] = [add('claude-sonnet-5-6'), add('claude-old-1')];
  const page = await openPage(t, s, `#/${s.project.id.slice(0, 8)}/${known.id.slice(0, 8)}`);
  await page.see('Sonnet 5.6');
  await page.run(`location.hash = '#/${s.project.id.slice(0, 8)}/${old.id.slice(0, 8)}'`);
  await page.until(`document.querySelector('.facts').innerText.includes('claude-old-1')`);
  await page.click('New task');
  await page.until(`document.querySelector('dialog input[type=radio]:checked')`);
  assert.deepEqual(page.errors, []);
});

test('steps from another day say which day it was', options, async (t) => {
  const s = await setup(t);
  const task = s.add(write('a.txt', 'x\n'));
  await s.until(task.id, 'review');
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.click('Activity');
  const time = `document.querySelector('.log time')?.textContent ?? ''`;
  await page.until(`/^\\d+:\\d+:\\d+/.test(${time})`);
  // Two days on, as far as the page can tell.
  await page.run(`{ const Then = Date; window.Date = class extends Then { constructor(...a) { super(...(a.length ? a : [Then.now() + 2 * 86400000])); } }; } null`);
  await page.click('Changes');
  await page.click('Activity');
  await page.until(`/^[A-Z][a-z]+ \\d+.*\\d+:\\d+/.test(${time})`);
  assert.deepEqual(page.errors, []);
});

test('everything at work is stopped with one command', options, async (t) => {
  const s = await setup(t);
  s.engine.setParallel(2);
  const all = [1, 2, 3, 4].map((n) => s.add(hang, { title: `Task ${n}` }));
  await s.started(all[1]!.id);
  const page = await openPage(t, s);
  await page.press('k', 'Meta');
  await page.click('Stop all 4 tasks');
  for (const { id } of all) await s.until(id, 'cancelled');
  assert.deepEqual([s.store.task(all[2]!.id)!.runs, s.store.task(all[3]!.id)!.runs], [0, 0], 'none of those that waited got to start');
  assert.deepEqual(page.errors, []);
});

test('everything a restart interrupted is continued with one button', options, async (t) => {
  const s = await setup(t);
  const all = [1, 2].map((n) => s.add(async (c) => { if (c.resume) await write(`${n}.txt`, 'x\n')(c); else await hang(c); }));
  for (const { id } of all) await s.started(id);
  await s.engine.shutdown();
  const engine = new Engine({ store: s.store, dataDir: s.dataDir, agents: { claude: s.agent, demo: s.agent } });
  s.first(() => engine.shutdown());
  const page = await openPage(t, { ...s, engine });
  await page.click('Continue all 2 interrupted');
  await page.see('2 changes ready for you');
  assert.deepEqual(page.errors, []);
});

test('coming back to the page after committing elsewhere shows what no longer fits', options, async (t) => {
  const s = await setup(t);
  const task = s.add(write('a.txt', 'theirs\n'));
  await s.until(task.id, 'review');
  const page = await openPage(t, s);
  await page.see('1 change ready for you');
  await fs.writeFile(path.join(s.repo, 'a.txt'), 'mine\n');
  git(s.repo, 'commit', '-qam', 'mine');
  await page.run(`dispatchEvent(new Event('focus'))`);
  await page.see('1 change held back for you');
  await page.see('Conflicts with main');
  assert.deepEqual(page.errors, []);
});

test('the sample can still be tried once there is a project', options, async (t) => {
  const s = await setup(t);
  s.engine.setParallel(1);
  s.agent.behaviour.quantities = hang;
  const page = await openPage(t, s);
  await page.press('k', 'Meta');
  await page.click('Add the sample project');
  await page.see('Count item quantities');
  await page.see('corner-shop');
  assert.equal(s.store.projects().length, 2);
  assert.deepEqual(page.errors, []);
});

test('an open page finds its way back after a restart, and learns what has changed', options, async (t) => {
  const s = await setup(t);
  const page = await openPage(t, s);
  await page.restart(null);
  await page.click('New task');
  await page.see('Claude Code was not found');
  await page.restart('test');
  await page.until(`!document.body.innerText.includes('Claude Code was not found')`);
  await page.press('Escape');
  const task = s.add(write('a.txt', 'x\n'), { title: 'Made afterwards' });
  await page.see('Made afterwards');
  await s.until(task.id, 'review');
  assert.deepEqual(page.errors, []);
});

test('eight pages open at once all stay live on one connection', options, async (t) => {
  const s = await setup(t);
  const first = await openPage(t, s);
  const pages = [first];
  while (pages.length < 8) pages.push(await first.another());
  const everywhere = (text: string): Promise<void[]> => Promise.all(pages.map((page) => page.see(text)));
  const task = s.add(hang, { title: 'Seen by all' });
  await everywhere('Seen by all');
  assert.equal(first.streams(), 1);
  // Each can still ask for things of its own, which is what stopped working at the sixth page.
  for (const [i, page] of pages.entries()) {
    await page.click(i % 2 === 0 ? 'More agents at once' : 'Fewer agents at once');
    await everywhere(`of ${i % 2 === 0 ? 4 : 3} agents busy`);
  }
  // Together they come back after a restart, and learn what was found out at the start.
  await first.restart(null);
  await s.engine.act(task.id, 'cancel');
  await everywhere('Stopped');
  for (const page of pages) { await page.click('New task'); await page.see('Claude Code was not found'); await page.press('Escape'); }
  assert.equal(first.streams(), 1);
  // Closing or reloading some leaves the others as they were.
  await pages.pop()!.send('Page.close');
  await first.send('Page.reload');
  await first.see('Seen by all');
  s.add(hang, { title: 'After the reload' });
  await everywhere('After the reload');
  assert.equal(first.streams(), 1);
  assert.deepEqual(first.errors, []);
});

test('a browser that cannot share a connection between pages gives each its own', options, async (t) => {
  const s = await setup(t);
  const page = await openPage(t, s);
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'delete globalThis.SharedWorker' });
  await page.send('Page.reload');
  await page.until(`!('SharedWorker' in globalThis) && document.querySelector('h1')`);
  s.add(hang, { title: 'Still live' });
  await page.see('Still live');
  // The same goes for one whose shared part cannot be loaded.
  const other = await page.another();
  await other.send('Page.addScriptToEvaluateOnNewDocument', { source: `{ const Real = SharedWorker; globalThis.SharedWorker = function (url, o) { return new Real('/gone.js', { ...o, name: 'gone' }); }; }` });
  await other.send('Page.reload');
  await other.until(`String(globalThis.SharedWorker).includes('gone.js') && document.querySelector('h1')`);
  s.add(hang, { title: 'Live as well' });
  await other.see('Live as well');
  await page.see('Live as well');
  assert.equal(page.streams(), 2);
});

test('a page that cannot reach Switchyard tries again by itself', options, async (t) => {
  const s = await setup(t);
  const page = await openPage(t, s);
  await page.send('Network.enable');
  await page.send('Network.setBlockedURLs', { urls: ['*/api/state*'] });
  await page.send('Page.reload');
  await page.see('Cannot connect');
  await page.send('Network.setBlockedURLs', { urls: [] });
  await page.see('The yard is clear');
  assert.deepEqual(page.errors, []);
});

test('a long list of finished tasks starts with the latest few', options, async (t) => {
  const s = await setup(t);
  for (let i = 1; i <= 12; i++) {
    const { id } = s.add(hang, { title: `Number ${i}.` });
    await s.engine.act(id, 'cancel');
  }
  const page = await openPage(t, s);
  const titles = `[...document.querySelectorAll('.list li .task-title')].map((x) => x.textContent).join(' ')`;
  const numbers = (from: number, to: number): string => Array.from({ length: from - to + 1 }, (_, i) => `Number ${from - i}.`).join(' ');
  await page.until(`${titles} === '${numbers(12, 5)}'`);
  await page.click('Show 4 more');
  await page.until(`${titles} === '${numbers(12, 1)}'`);
  assert.deepEqual(page.errors, []);
});

test('the map makes room for waiting work before stopped work', options, async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 10; i++) await s.engine.act(s.add(hang, { title: `Given up ${i}` }).id, 'cancel');
  s.engine.setParallel(1);
  const busy = s.add(hang, { title: 'At work' });
  await s.started(busy.id);
  s.add(hang, { title: 'Next in line' });
  const page = await openPage(t, s);
  await page.until(`document.querySelectorAll('.yard li').length === 9`);
  assert.deepEqual(await page.run(`[...document.querySelectorAll('.yard li .title')].slice(0, 2).map((x) => x.textContent)`), ['At work', 'Next in line']);
  assert.deepEqual(page.errors, []);
});

test('the search finds tasks of every project, those of the open one first', options, async (t) => {
  const s = await setup(t);
  git(s.repo, 'branch', 'release');
  const other = await s.engine.addProject(s.repo, 'release');
  s.add(hang, { title: 'Login here' });
  const there = s.add(hang, { title: 'Login there', projectId: other.id });
  const page = await openPage(t, s, `#/${s.project.id.slice(0, 8)}`);
  await page.press('k', 'Meta');
  await page.until(`document.activeElement.role === 'combobox'`);
  await page.type('login');
  const rows = `[...document.querySelectorAll('[role=option] .title')].map((x) => x.textContent).join()`;
  await page.until(`${rows} === 'Login here,Login there'`);
  await page.press('ArrowDown');
  await page.press('Enter');
  await page.until(`document.querySelector('h1').innerText === 'Login there'`);
  assert.equal(await page.run('location.hash'), `#/${other.id.slice(0, 8)}/${there.id.slice(0, 8)}`);
  assert.deepEqual(page.errors, []);
});

test('work that waits in another project is not out of sight', options, async (t) => {
  const s = await setup(t);
  git(s.repo, 'branch', 'release');
  const other = await s.engine.addProject(s.repo, 'release');
  const page = await openPage(t, s, `#/${s.project.id.slice(0, 8)}`);
  assert.equal(await page.run('document.title'), 'Switchyard');
  const task = s.add(write('a.txt', 'x\n'), { projectId: other.id, title: 'Ship it' });
  await page.see('1 task in release needs you');
  await page.until(`document.title === '(1) Switchyard'`);
  await page.click('repo');
  await page.see('Ship it');
  assert.equal(await page.run(`document.body.innerText.includes('Other projects')`), false);
  assert.equal(task.projectId, other.id);
  assert.deepEqual(page.errors, []);
});

test('the command to try a change is copied, and works in the folder of the person', options, async (t) => {
  const s = await setup(t);
  const task = s.add(write('a.txt', 'theirs\n'));
  await s.until(task.id, 'review');
  const page = await openPage(t, s, `#/${task.projectId.slice(0, 8)}/${task.id.slice(0, 8)}`);
  await page.run(`Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.copied = text; } } }); null`);
  await page.click('Copy the command to try it yourself');
  await page.see('Copied. Run it in your folder');
  const [program, ...args] = (await page.run<string>('copied')).split(' ');
  assert.equal(program, 'git');
  git(s.repo, ...args);
  assert.equal(await fs.readFile(path.join(s.repo, 'a.txt'), 'utf8'), 'theirs\n');
  git(s.repo, 'switch', '-q', '-');
  await page.click('Merge into main');
  await s.until(task.id, 'merged');
  const merged = git(s.repo, 'rev-parse', 'HEAD');
  await page.click('Copy the command to undo the merge');
  await page.until(`copied.startsWith('git revert')`);
  git(s.repo, ...(await page.run<string>('copied')).split(' ').slice(1), '--no-edit');
  assert.equal(await fs.readFile(path.join(s.repo, 'a.txt'), 'utf8'), 'one\ntwo\nthree\n');
  assert.equal(git(s.repo, 'rev-parse', 'HEAD^'), merged);
  assert.deepEqual(page.errors, []);
});
