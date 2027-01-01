import { spawn, execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Gate } from './gate.ts';

export const killGroup = (pid: number, signal: NodeJS.Signals = 'SIGKILL'): void => {
  try { process.kill(-pid, signal); } catch { /* already gone */ }
};

/** True only if `pid` is still the process we started. Numbers are reused by the system. */
export function isOurProcess(pid: number, marker: string): boolean {
  // A busy system can fail to run `ps`, or show only a name in brackets. Giving up then would leave an agent running unseen, so ask again.
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    if (!isAlive(pid)) return false;
    try {
      const command = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (command.includes(marker)) return true;
      if (command !== '' && !command.startsWith('(')) return false;
    } catch { /* ask again */ }
  }
  return false;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const real = (p: string): string => (existsSync(p) ? realpathSync(p) : path.resolve(p));
const nodePrefix = path.dirname(path.dirname(realpathSync(process.execPath)));
export const canSandbox = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');

/** Later rules win, so broad denials come first and exceptions after. */
function profile(workdir: string, tmp: string, readable: string[], ports: number[]): string {
  const sub = (p: string): string => `(subpath ${JSON.stringify(real(p))})`;
  return [
    '(version 1)', '(allow default)', '(deny network*)', '(deny mach-lookup)', '(deny appleevent-send)',
    '(deny signal)', '(allow signal (target same-sandbox))', '(deny file-write*)',
    `(deny file-read* ${sub(os.homedir())})`, '(allow file-read-metadata)',
    `(allow file-read* ${[nodePrefix, workdir, tmp, ...readable].map(sub).join(' ')})`,
    `(allow file-write* ${sub(workdir)} ${sub(tmp)} (literal "/dev/null"))`,
    ...ports.map((port) => `(allow network-outbound (remote ip "localhost:${port}"))`),
  ].join('\n');
}

// The Node that runs Switchyard comes first, so a check uses the same one. Homebrew's folders follow,
// because that is where pnpm, yarn, make and other test runners usually live. The rest of the user's PATH stays out.
const CHECK_PATH = [...new Set([path.dirname(realpathSync(process.execPath)), nodePrefix + '/bin', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])].join(':');

export interface RunOptions { cwd: string; tmp: string; readable: string[]; /** The way out to the hosts this check may reach. Without one it has no network. */ gate?: Gate; timeoutMs: number; /** Added to the output of a check that ran out of time: what the person can do about it. */ timeoutHint?: string; signal: AbortSignal; /** Put on the command line, so that the check can be recognised after a crash, and told the number of its process. */ mark?: { text: string; started(pid: number): void }; /** Given a way to read what the check has printed so far. */ watch?(read: () => string): void }
const MAX_OUTPUT = 60_000;

/** What a terminal would be left showing: no colour codes, and only the last state of a line that kept rewriting itself. */
export const settled = (output: string): string =>
  stripVTControlCharacters(output).split('\n').map((line) => line.split('\r').findLast((part) => part !== '') ?? '').join('\n');

/**
 * Run a check command on code an agent wrote. On macOS it has no network but for what
 * the gate lets through, cannot read the home folder and can only write to the task's own copy. It never sees the user's environment.
 */
export async function runCheck(command: string, o: RunOptions): Promise<{ ok: boolean; output: string; ms: number }> {
  const started = performance.now();
  // A shell hands its process over to the last command it runs, and the mark would be lost with it. An `exit` after the command keeps it there.
  const shell = o.mark ? ['/bin/sh', '-c', `${command}\n\nexit $?`, '/bin/sh', o.mark.text] : ['/bin/sh', '-c', command];
  const [bin, ...args] = canSandbox ? ['/usr/bin/sandbox-exec', '-p', profile(o.cwd, o.tmp, o.readable, o.gate?.ports ?? []), ...shell] : shell;
  return await new Promise((resolve) => {
    const child = spawn(bin!, args, {
      cwd: o.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: CHECK_PATH, HOME: real(o.tmp), TMPDIR: real(o.tmp), LANG: 'en_US.UTF-8', CI: '1', NO_COLOR: '1', ...o.gate?.env },
    });
    if (child.pid) o.mark?.started(child.pid);
    let output = '';
    let reason = '';
    let cut = false;
    const collect = (text: string): void => {
      output += text;
      if (output.length > MAX_OUTPUT) { cut = true; output = output.slice(-MAX_OUTPUT); }
    };
    const soFar = (): string => [cut ? '[The start of the output is not shown]' : '', settled(output).trimEnd()].filter(Boolean).join('\n');
    o.watch?.(soFar);
    const stop = (why: string) => (): void => { reason ||= why; if (child.pid) killGroup(child.pid); };
    const timer = setTimeout(stop(`Stopped after ${Math.round(o.timeoutMs / 1000)} seconds${o.timeoutHint ? `. ${o.timeoutHint}` : ''}`), o.timeoutMs);
    const onAbort = stop('Cancelled');
    if (o.signal.aborted) onAbort(); else o.signal.addEventListener('abort', onAbort, { once: true });
    // As text, so that a character split between two reads is not turned into two broken ones.
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    child.on('exit', () => { if (child.pid) killGroup(child.pid); });
    const finish = (code: number | null, extra = ''): void => {
      clearTimeout(timer);
      o.signal.removeEventListener('abort', onAbort);
      // A program may take being turned away for an answer like any other, and the check would pass without having tested anything.
      const refusal = o.gate?.refusal() ?? '';
      resolve({ ok: code === 0 && !reason && !refusal, output: [soFar(), refusal, reason || extra].filter(Boolean).join('\n'), ms: Math.round(performance.now() - started) });
    };
    child.on('error', (e) => finish(null, e.message));
    child.on('close', (code) => finish(code));
  });
}
