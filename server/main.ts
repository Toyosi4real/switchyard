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
import { Store } from './store.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(process.env.SWITCHYARD_HOME ?? path.join(os.homedir(), '.switchyard'));
const port = Number(process.env.PORT ?? 4317);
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
fs.mkdirSync(path.join(dataDir, 'worktrees'), { recursive: true, mode: 0o700 });

const store = new Store(path.join(dataDir, 'switchyard.sqlite'));
store.compact();
const engine = new Engine({ store, dataDir: fs.realpathSync(dataDir), agents: { claude: new ClaudeAgent(), demo: new DemoAgent() }, checkMinutes: minutes });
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

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (closing) process.exit(1);
    closing = true;
    console.log('\nStopping agents...');
    void engine.shutdown().finally(() => { store.close(); process.exit(0); });
  });
}
