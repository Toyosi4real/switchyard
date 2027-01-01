#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeAgent, claudeVersion } from './agents/claude.ts';
import { DemoAgent } from './agents/demo.ts';
import { Engine, checkMinutes } from './engine.ts';
import { gitProblem, gitVersion } from './git.ts';
import { createServer } from './http.ts';
import { Store, claimFolder } from './store.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const HELP = `Usage: switchyard

Starts Switchyard and prints the address to open in a browser. It takes no arguments.
Settings are read from the environment:

  PORT                      the port to listen on (default 4317)
  SWITCHYARD_HOME           where tasks, history and working copies are kept (default ~/.switchyard)
  SWITCHYARD_CHECK_MINUTES  how long a check may run before it is stopped (default 5)

  -h, --help                show this
  -v, --version             show the version`;
const [argument] = process.argv.slice(2);
if (argument === '--help' || argument === '-h') {
  console.log(HELP);
  process.exit(0);
}
if (argument === '--version' || argument === '-v') {
  console.log((JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version);
  process.exit(0);
}
// Something like "--port 3000" used to be ignored without a word, and the server came up on the usual port.
if (argument !== undefined) {
  console.error(`Switchyard takes no arguments, so "${argument}" was not understood.\n\n${HELP}`);
  process.exit(1);
}
// A setting that is there but empty, as scripts often leave them, means the usual value and not the current folder or port 0.
const setting = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const dataDir = path.resolve(setting('SWITCHYARD_HOME') ?? path.join(os.homedir(), '.switchyard'));
const port = Number(setting('PORT') ?? 4317);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a whole number from 1 to 65535, not "${process.env.PORT}".`);
  process.exit(1);
}
let minutes: number;
try { minutes = checkMinutes(process.env.SWITCHYARD_CHECK_MINUTES); } catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
const problem = gitProblem(await gitVersion());
if (problem) {
  console.error(problem);
  process.exit(1);
}
/** The data folder can be out of reach: on a disk that is not attached, say, or owned by someone else. */
function opening<T>(work: () => T): T {
  try { return work(); } catch (error) {
    console.error(`Switchyard cannot keep its data in ${dataDir}: ${(error as Error).message}\nMake that folder writable, or set SWITCHYARD_HOME to another one.`);
    process.exit(1);
  }
}
opening(() => fs.mkdirSync(path.join(dataDir, 'worktrees'), { recursive: true, mode: 0o700 }));

// Starting on another port is no protection: a second copy would take the first one's agents for leftovers of a crash and stop them.
const claim = opening(() => claimFolder(dataDir));
if (!claim) {
  console.error(`Switchyard is already running with the data in ${dataDir}. Use that one, or set SWITCHYARD_HOME to another folder to run a second.`);
  process.exit(1);
}
const store = opening(() => new Store(path.join(dataDir, 'switchyard.sqlite')));
store.compact();
const engine = new Engine({ store, dataDir: fs.realpathSync(dataDir), agents: { claude: new ClaudeAgent(), demo: new DemoAgent() }, checkMinutes: minutes, port });
const server = createServer({ store, engine, staticDir: path.join(root, 'dist'), claudeVersion: await claudeVersion() });

server.on('error', (error: NodeJS.ErrnoException) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${port} is in use. Switchyard may already be running. Set PORT to use another.` : error.message);
  process.exit(1);
});
// Recover only once the port is ours, so a second copy cannot disturb the first one's agents.
server.listen(port, '127.0.0.1', () => {
  engine.recover();
  console.log(`Switchyard is running at http://localhost:${port}`);
});

// A disk that is full, for one, ends up here. Without this the agents would go on working, and costing money, with nobody to hear of it.
process.on('uncaughtException', (error) => {
  console.error(error);
  console.error('Switchyard had to stop, and stopped its agents. Start it again to carry on.');
  engine.abandon();
  process.exit(1);
});

let closing = false;
// Closing the terminal window sends a hangup, and by then there is nothing left to write to. Agents run in groups
// of their own, so without this they would carry on, unseen and at the person's expense.
for (const out of [process.stdout, process.stderr]) out.on('error', () => { /* nobody is reading any more */ });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    if (closing) process.exit(1);
    closing = true;
    console.log('\nStopping agents...');
    void engine.shutdown().finally(() => { store.close(); claim.release(); process.exit(0); });
  });
}
