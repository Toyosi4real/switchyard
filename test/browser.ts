import { spawn } from 'node:child_process';
import { existsSync, globSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { createServer } from '../server/http.ts';
import type { setup } from './helpers.ts';

/** A browser that is already on this computer. None is ever downloaded, and none opens a window. */
export const browserPath: string | undefined = [
  process.env.CHROME_PATH ?? '',
  ...globSync(path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-*/*/chrome-headless-shell')).sort().reverse(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find((p) => p !== '' && existsSync(p));

let built: Promise<string> | undefined;
/** The interface as it is in the source now, not whatever `dist` was last left with. */
const buildInterface = (): Promise<string> => built ??= (async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'switchyard-web-'));
  process.on('exit', () => rmSync(outDir, { recursive: true, force: true }));
  await build({ configFile: fileURLToPath(new URL('../vite.config.js', import.meta.url)), root: fileURLToPath(new URL('../web', import.meta.url)), logLevel: 'error', build: { outDir, emptyOutDir: true } });
  return await fs.realpath(outDir);
})();

const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: 'Enter', vk: 13, text: '\r' }, Escape: { code: 'Escape', vk: 27 }, ArrowRight: { code: 'ArrowRight', vk: 39 }, ArrowDown: { code: 'ArrowDown', vk: 40 }, k: { code: 'KeyK', vk: 75 },
};

/** One page of a real browser, driven over the protocol its own developer tools use. */
export class Page {
  readonly #send: (method: string, params?: object) => Promise<Record<string, unknown>>;
  /** Errors thrown by the page and anything it wrote to console.error. */
  readonly errors: string[];
  /** Ends the server and starts another at the same address, which finds this version of Claude Code. */
  readonly restart: (claudeVersion: string | null) => Promise<void>;
  /** Opens another page in the same browser. */
  readonly another: (hash?: string) => Promise<Page>;
  /** How many connections for live updates the server holds at this moment. */
  readonly streams: () => number;
  constructor(send: Page['send'], errors: string[], { restart, another, streams }: Pick<Page, 'restart' | 'another' | 'streams'>) { this.#send = send; this.errors = errors; this.restart = restart; this.another = another; this.streams = streams; }
  send = (method: string, params?: object): Promise<Record<string, unknown>> => this.#send(method, params);

  async run<T>(expression: string): Promise<T> {
    const answer = await this.#send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }) as { result: { value: T }; exceptionDetails?: { exception?: { description?: string }; text: string } };
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
    return answer.result.value;
  }
  text = (): Promise<string> => this.run('document.body.innerText');

  /** Waits until an expression is true in the page, which may still be on its way there. */
  async until(expression: string): Promise<void> {
    for (const end = Date.now() + 45_000; !await this.run<boolean>(`document.body !== null && Boolean(${expression})`);) {
      if (Date.now() > end) throw new Error(`Never became true: ${expression}\nThe page says:\n${await this.text()}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  see = (text: string): Promise<void> => this.until(`document.body.innerText.includes(${JSON.stringify(text)})`);

  /** Clicks the first button, or row of the search, that starts with this text or has it as its label, once it can be clicked. */
  async click(name: string): Promise<void> {
    const button = `[...document.querySelectorAll('button, [role=option]')].filter((b) => !b.disabled && b.checkVisibility()).find((b) => b.textContent.trim().startsWith(${JSON.stringify(name)}) || b.ariaLabel === ${JSON.stringify(name)})`;
    await this.until(button);
    await this.run(`${button}.click()`);
  }
  async type(text: string): Promise<void> { await this.#send('Input.insertText', { text }); }
  async press(key: string, modifiers: 'Meta' | 'Control' | null = null): Promise<void> {
    const { code, vk, text } = KEYS[key]!;
    const event = { key, code, windowsVirtualKeyCode: vk, modifiers: modifiers === 'Meta' ? 4 : modifiers === 'Control' ? 2 : 0 };
    await this.#send('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(text && !modifiers ? { text } : {}) });
    await this.#send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  }
}

/** Serves the given engine with the real interface, and opens it in a headless browser. */
export async function openPage(t: TestContext, { store, engine, first }: Pick<Awaited<ReturnType<typeof setup>>, 'store' | 'engine' | 'first'>, hash = ''): Promise<Page> {
  const staticDir = await buildInterface();
  const streams = new Set<object>();
  const serve = async (claudeVersion: string | null, port = 0) => {
    const made = createServer({ store, engine, staticDir, claudeVersion });
    made.on('request', (req, res) => { if (req.url?.startsWith('/api/stream')) { streams.add(res); res.on('close', () => streams.delete(res)); } });
    // While nothing listens there, another program on a busy machine may be given the address for a moment.
    for (const end = Date.now() + 45_000; ;) {
      try {
        await new Promise<void>((resolve, reject) => { made.once('error', reject); made.listen(port, '127.0.0.1', () => { made.off('error', reject); resolve(); }); });
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() > end) throw e;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    return made;
  };
  let server = await serve('test');
  const { port } = server.address() as { port: number };
  const restart = async (claudeVersion: string | null): Promise<void> => {
    const ended = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await ended;
    server = await serve(claudeVersion, port);
  };
  first(async () => {
    server.closeAllConnections();
    server.close();
    // A request may still be waiting for Git, and it needs the database when Git answers.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'switchyard-browser-'));
  const child = spawn(browserPath!, [
    '--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--use-mock-keychain',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--window-size=1280,900', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(async () => {
    const gone = new Promise((resolve) => child.once('close', resolve));
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await gone; }
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const address = await new Promise<string>((resolve, reject) => {
    let said = '';
    child.stderr.setEncoding('utf8').on('data', (text: string) => { said += text; const found = /DevTools listening on (ws:\S+)/.exec(said); if (found) resolve(found[1]!); });
    child.on('error', reject);
    child.on('close', () => reject(new Error(`The browser closed: ${said}`)));
  });

  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('The browser did not answer')); });
  t.after(() => socket.close());
  const waiting = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
  const errors: string[] = [];
  let last = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string }; method?: string; params?: { type?: string; args?: { value?: unknown; description?: string }[]; exceptionDetails?: { text: string; exception?: { description?: string } } } };
    if (message.id !== undefined) {
      const call = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) call?.reject(new Error(message.error.message)); else call?.resolve(message.result!);
    } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params!.exceptionDetails!.exception?.description ?? message.params!.exceptionDetails!.text);
    else if (message.method === 'Runtime.consoleAPICalled' && message.params!.type === 'error') errors.push(message.params!.args!.map((a) => a.value ?? a.description).join(' '));
  };
  const call = (method: string, params: object = {}, sessionId?: string): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
    waiting.set(++last, { resolve, reject });
    socket.send(JSON.stringify({ id: last, method, params, sessionId }));
  });
  const open = async (hash = ''): Promise<Page> => {
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page((method, params) => call(method, params, sessionId as string), errors, { restart, another: open, streams: () => streams.size });
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    await page.send('Page.navigate', { url: `http://127.0.0.1:${port}/${hash}` });
    // Keys pressed before the interface is up would go nowhere.
    await page.until(`document.querySelector('h1')`);
    return page;
  };
  return await open(hash);
}
