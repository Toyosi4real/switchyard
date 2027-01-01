import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { Action, NewTask, Snapshot } from '../shared/types.ts';
import { UserError, type Engine } from './engine.ts';
import { GitError } from './git.ts';
import { canSandbox } from './process.ts';
import type { Store } from './store.ts';

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const ACTIONS: readonly string[] = ['cancel', 'retry', 'revise', 'recheck', 'approve', 'resolve', 'discard'] satisfies Action[];
const MAX_BODY = 1_000_000;

export interface ServerOptions { store: Store; engine: Engine; staticDir: string; claudeVersion: string | null }

/**
 * This server can edit code on the user's machine, so other websites must not reach it.
 * Checking Host stops DNS rebinding. Checking Origin and requiring JSON stops cross-site requests.
 */
export function isTrusted(headers: http.IncomingHttpHeaders, method: string): boolean {
  const host = headers.host ?? '';
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return false;
  if (headers.origin !== undefined && headers.origin !== `http://${host}`) return false;
  if (headers['sec-fetch-site'] !== undefined && !['same-origin', 'none'].includes(headers['sec-fetch-site'] as string)) return false;
  return method === 'GET' || (headers['content-type'] ?? '').startsWith('application/json');
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    if ((size += chunk.length) > MAX_BODY) throw new UserError('That is too long');
    chunks.push(chunk);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new UserError('Invalid request'); }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new UserError('Invalid request');
  return body as Record<string, unknown>;
}
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export function createServer({ store, engine, staticDir, claudeVersion }: ServerOptions): http.Server {
  const run = randomUUID();
  const stream = (req: http.IncomingMessage, res: http.ServerResponse, url: URL): void => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    // A browser that reconnects says which event it saw last, and gets everything it missed.
    const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0) || 0;
    // A page left open across a restart with a different data folder holds a place in a log that is gone.
    // Following on from there would show old tasks for ever, so it is told to load everything again.
    const db = url.searchParams.get('db');
    if ((db !== null && db !== store.id) || !store.canReplay(after)) return void res.end('event: reset\ndata: {}\n\n');
    res.write(`event: run\ndata: ${run}\n\n`);
    const stop = store.subscribe(after, (event) => res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`));
    const beat = setInterval(() => res.write(': still here\n\n'), 20_000);
    res.on('close', () => { stop(); clearInterval(beat); });
  };

  const api = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<unknown> => {
    const [kind, id, verb] = url.pathname.slice('/api/'.length).split('/');
    const route = `${req.method} ${kind}${id ? '/:id' : ''}${verb ? `/${verb}` : ''}`;
    switch (route) {
      case 'GET state': return { seq: store.lastSeq(), db: store.id, run, projects: store.projects(), tasks: store.tasks(), settings: store.settings(), trains: store.trains(), claudeVersion, sandboxed: canSandbox, checkMinutes: engine.checkMinutes } satisfies Snapshot;
      case 'GET tasks/:id/activity': { const last = Number(url.searchParams.get('last')); return store.activity(id!, Number.isInteger(last) && last > 0 ? last : undefined); }
      case 'GET tasks/:id/output': return { output: engine.output(id!) };
      case 'GET tasks/:id/diff': return await engine.diff(id!);
      case 'GET projects/:id/clashes': return await engine.clashes(id!);
      case 'POST projects': { const b = await readJson(req); return await engine.addProject(text(b.path), text(b.target)); }
      case 'POST tasks/:id/check': { engine.setCheck(id!, text((await readJson(req)).check)); return {}; }
      case 'POST tasks/:id/fixes': { engine.setFixRounds(id!, Number((await readJson(req)).rounds ?? NaN)); return {}; }
      case 'POST projects/:id/remove': { await engine.removeProject(id!); return {}; }
      case 'POST projects/:id/settings': {
        const { checkMinutes, hosts } = await readJson(req);
        if (hosts !== undefined && !(Array.isArray(hosts) && hosts.every((h) => typeof h === 'string'))) throw new UserError('Invalid request');
        engine.setProject(id!, { checkMinutes: checkMinutes === undefined || checkMinutes === null ? checkMinutes : Number(checkMinutes), hosts });
        return {};
      }
      case 'POST sample': return await engine.addSample();
      case 'POST settings': { engine.setParallel(Number((await readJson(req)).maxParallel)); return {}; }
      case 'POST approvals': {
        const { heads } = await readJson(req);
        if (typeof heads !== 'object' || heads === null || Array.isArray(heads) || Object.values(heads).some((h) => typeof h !== 'string')) throw new UserError('Invalid request');
        engine.setApprovals(heads as Record<string, string>);
        return {};
      }
      case 'POST trains': {
        const b = await readJson(req);
        return await engine.startTrain(text(b.projectId), Array.isArray(b.taskIds) ? b.taskIds.map(text) : []);
      }
      case 'POST trains/:id/stop': { engine.stopTrain(id!); return {}; }
      case 'POST tasks': {
        const b = await readJson(req);
        const agent = b.agent === 'demo' ? 'demo' : 'claude';
        const model = text(b.model);
        if (!/^[\w.-]{1,80}$/.test(model) || model.startsWith('-')) throw new UserError('Choose a model');
        return engine.addTask({ projectId: text(b.projectId), title: text(b.title), prompt: text(b.prompt), agent, model, check: text(b.check), budgetUsd: Number(b.budgetUsd), fixRounds: Number(b.fixRounds ?? 0) } satisfies NewTask);
      }
    }
    if (req.method === 'POST' && kind === 'tasks' && id && verb && ACTIONS.includes(verb)) {
      const done = engine.act(id, verb as Action, text((await readJson(req)).message));
      // A merge waits for its turn and then for its check, and how it ends is told on the task. A browser allows a page six
      // requests at a time, so a few merges that were waited for here would leave it unable to ask for anything else.
      await (verb === 'approve' ? Promise.race([done, Promise.resolve()]) : done);
      return {};
    }
    res.statusCode = 404;
    return { error: 'Not found' };
  };

  const file = async (res: http.ServerResponse, pathname: string): Promise<void> => {
    const wanted = path.join(staticDir, path.normalize(pathname === '/' ? '/index.html' : pathname));
    const body = wanted.startsWith(staticDir + path.sep) ? await fs.readFile(wanted).catch(() => null) : null;
    // Without this, starting the server before the first build shows a bare "Not found" at the address it just printed.
    if (!body && pathname === '/') return void res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('The interface has not been built yet. Run "npm run build", or start Switchyard with "npm start", then reload this page.');
    if (!body) return void res.writeHead(404).end('Not found');
    // The build names everything in assets/ after its contents, so those never change. The page that names them must stay fresh.
    const fixed = path.relative(staticDir, wanted).startsWith('assets' + path.sep);
    res.writeHead(200, {
      'content-type': TYPES[path.extname(wanted)] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': fixed ? 'max-age=31536000, immutable' : 'no-cache',
      'content-security-policy': "default-src 'none'; font-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    }).end(body);
  };

  return http.createServer((req, res) => {
    const handle = async (): Promise<void> => {
      if (!isTrusted(req.headers, req.method ?? '')) return void res.writeHead(403).end('Forbidden');
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (!url.pathname.startsWith('/api/')) {
        let pathname: string;
        try { pathname = decodeURIComponent(url.pathname); } catch { return void res.writeHead(400).end('Bad request'); }
        return await file(res, pathname);
      }
      if (url.pathname === '/api/stream') return stream(req, res, url);
      const body = await api(req, res, url);
      res.setHeader('content-type', 'application/json');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify(body));
    };
    handle().catch((error: unknown) => {
      const expected = error instanceof UserError || error instanceof GitError;
      if (!expected) console.error(error);
      if (!res.headersSent) res.writeHead(expected ? 400 : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: expected ? (error as Error).message : 'Something went wrong. The terminal has details.' }));
    });
  });
}
