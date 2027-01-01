import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, copyFile, readFile, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import type { DiffHunk, DiffStats, FileDiff } from '../shared/types.ts';

export class GitError extends Error {}

interface Output { code: number; stdout: string; stderr: string }

// Hooks and filesystem monitors are programs named in a repository's config. Work done on
// behalf of an agent must never start them.
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'core.quotePath=false',
  // Some people have Git drop the space in front of an empty line of a diff, and the lines after it would then be numbered wrongly.
  '-c', 'diff.suppressBlankEmpty=false',
  // Git would otherwise replay how the person once resolved a similar conflict, leaving no markers for the agent that is about to be told of them.
  '-c', 'rerere.enabled=false'];
// An agent can also make a repository inside its copy, with settings of its choosing: looking for
// edits in it would start Git there, and with it any program those settings name.
const SHALLOW = '--ignore-submodules=dirty';
type Env = Record<string, string>;
const IDENTITY: Env = { GIT_AUTHOR_NAME: 'Switchyard', GIT_AUTHOR_EMAIL: 'switchyard@localhost', GIT_COMMITTER_NAME: 'Switchyard', GIT_COMMITTER_EMAIL: 'switchyard@localhost' };

/** One at a time per repository: Git reads every worktree's files, and stops with an error if another one is half made. */
const worktreeQueues = new Map<string, Promise<unknown>>();
const HALF_MADE = /failed to read .*worktrees.*commondir/;

async function exec(args: string[], cwd: string, extra: Env = {}): Promise<Output> {
  if (args[0] !== 'worktree') return await patient(args, cwd, extra);
  const turn = (worktreeQueues.get(cwd) ?? Promise.resolve()).then(() => patient(args, cwd, extra));
  const settled = turn.catch(() => { /* the caller hears about it */ });
  worktreeQueues.set(cwd, settled);
  void settled.then(() => { if (worktreeQueues.get(cwd) === settled) worktreeQueues.delete(cwd); });
  return await turn;
}

/** Other Git commands, and the user's own, can still meet a half-made worktree. It is ready moments later. */
async function patient(args: string[], cwd: string, extra: Env): Promise<Output> {
  for (let attempt = 1; ; attempt++) {
    const output = await start(args, cwd, extra);
    if (output.code === 0 || attempt === 8 || !HALF_MADE.test(output.stderr)) return output;
    await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
  }
}

async function start(args: string[], cwd: string, extra: Env): Promise<Output> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  return await new Promise((resolve, reject) => {
    const child = spawn('git', [...SAFE, ...args], { cwd, env: { ...env, ...extra, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
}

async function git(args: string[], cwd: string, extra: Env = {}): Promise<string> {
  const { code, stdout, stderr } = await exec(args, cwd, extra);
  if (code !== 0) throw new GitError((stderr || stdout).trim().slice(0, 600) || `git ${args[0]} failed`);
  return stdout;
}

/**
 * Merging inside the object store needs a recent Git. An older one fails much later, on the first
 * merge, with a message about an unknown option. Answers what to tell the person, or null if all is well.
 */
export function gitProblem(version: string | null): string | null {
  if (version === null) return 'Git was not found. Install Git 2.40 or newer, then start Switchyard again.';
  const found = /(\d+)\.(\d+)(?:\.\d+)?/.exec(version);
  if (!found) return null; // an unusual build: let it try
  const [major, minor] = [Number(found[1]), Number(found[2])];
  return major > 2 || (major === 2 && minor >= 40) ? null : `Switchyard needs Git 2.40 or newer, and this computer has ${found[0]}. Update Git, then start Switchyard again.`;
}

export const gitVersion = (): Promise<string | null> => start(['--version'], process.cwd(), {}).then((o) => (o.code === 0 ? o.stdout.trim() : null), () => null);

/** Why Git would not open a folder, in words that say what to do about it. */
export function unopened(said: string, dir: string): string {
  if (said.includes('dubious ownership')) return `Git does not trust ${dir}, because it belongs to another user of this computer. If you trust it, run this and try again: git config --global --add safe.directory '${dir}'`;
  if (said.includes('must be run in a work tree')) return 'That repository has no files checked out. Open a folder that holds a working copy of it.';
  return 'That folder is not a Git repository';
}

/** The user's own repository. */
export class Repo {
  readonly path: string;
  readonly gitDir: string;
  private constructor(dir: string, gitDir: string) { this.path = dir; this.gitDir = gitDir; }

  static async open(dir: string): Promise<Repo> {
    if (!path.isAbsolute(dir)) throw new GitError('Enter the full path of the folder');
    if (!await access(dir).then(() => true, () => false)) throw new GitError(`There is no folder at ${dir}. If it was moved, move it back or open it again where it is now.`);
    const top = (await git(['rev-parse', '--show-toplevel'], dir).catch((error: unknown) => { throw new GitError(unopened(String(error), dir)); })).trim();
    const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], top)).trim();
    return new Repo(top, common);
  }

  async currentBranch(): Promise<string | null> {
    const { code, stdout } = await exec(['symbolic-ref', '--quiet', '--short', 'HEAD'], this.path);
    return code === 0 ? stdout.trim() : null;
  }

  /** Every folder that has a package.json in Git, and always the top one, which is ''. */
  async packageFolders(): Promise<string[]> {
    const found = (await git(['ls-files', '-z', '--', ':(top,glob)**/package.json'], this.path)).split('\0').filter(Boolean).map((file) => path.dirname(file));
    return [...new Set(['', ...found.filter((folder) => folder !== '.' && !folder.split('/').includes('node_modules'))])];
  }

  async resolve(ref: string): Promise<string> {
    const branch = /^refs\/heads\/(.+)$/.exec(ref)?.[1];
    return (await git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], this.path).catch((error: unknown) => {
      // Git only says "Needed a single revision".
      throw branch ? new GitError(`There is no branch called ${branch} in ${this.path}. If it was renamed or deleted, bring it back, or open the project again with the branch to merge into now.`) : error;
    })).trim();
  }

  /** A copy on a branch of its own. A branch that is there already, because the first attempt failed halfway or the folder was deleted since, is taken up as it is. */
  async addWorktree(dir: string, branch: string, base: string): Promise<Worktree> {
    const known = await this.resolve(`refs/heads/${branch}`).then(() => true, () => false);
    if (known) await exec(['worktree', 'prune'], this.path);
    await git(['worktree', 'add', '--quiet', ...(known ? [dir, branch] : ['-b', branch, dir, base])], this.path);
    return await this.worktree(dir);
  }

  /** Finds the worktree's metadata through the main repository, never through files an agent can edit. */
  async worktree(dir: string): Promise<Worktree> {
    const root = path.join(this.gitDir, 'worktrees');
    const wanted = path.join(await realpath(dir), '.git');
    for (const name of await readdir(root).catch(() => [])) {
      const recorded = (await readFile(path.join(root, name, 'gitdir'), 'utf8').catch(() => '')).trim();
      // Git can be told to write this path relative to the file that holds it.
      if (recorded && path.join(await realpath(path.resolve(root, name, path.dirname(recorded))).catch(() => ''), '.git') === wanted) return new Worktree(dir, path.join(root, name));
    }
    throw new GitError('The working copy of this task is missing');
  }

  async removeWorktree(dir: string, branch?: string): Promise<void> {
    await exec(['worktree', 'remove', '--force', dir], this.path);
    await exec(['worktree', 'prune'], this.path);
    if (branch) await exec(['branch', '-D', '--', branch], this.path);
  }

  async mergeBase(a: string, b: string): Promise<string> {
    const { code, stdout, stderr } = await exec(['merge-base', a, b], this.path);
    if (code === 0) return stdout.trim();
    for (const ref of [a, b]) await this.resolve(ref); // says so if one of them is missing
    throw new GitError(stderr.trim() || 'These two versions have no history in common');
  }

  /** Merge two commits entirely inside Git's object store. No files are touched. */
  async tryMerge(ours: string, theirs: string): Promise<{ tree: string; conflicts: string[] }> {
    const { code, stdout, stderr } = await exec(['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', ours, theirs], this.path);
    if (code > 1) throw new GitError(stderr.trim());
    const [tree, ...files] = stdout.split('\0').filter(Boolean);
    return { tree: tree!, conflicts: code === 1 ? [...new Set(files)] : [] };
  }

  async commitTree(tree: string, parents: string[], message: string): Promise<string> {
    return (await git(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message], this.path, IDENTITY)).trim();
  }

  async addDetached(dir: string, commit: string): Promise<void> {
    await git(['worktree', 'add', '--quiet', '--detach', dir, commit], this.path);
  }

  /** The folder, if any, in which the user has this branch checked out. */
  async #holder(branch: string): Promise<string | null> {
    const holders = (await git(['worktree', 'list', '--porcelain', '-z'], this.path)).split('\0\0')
      .filter((block) => block.split('\0').includes(`branch refs/heads/${branch}`))
      .map((block) => block.split('\0')[0]!.replace(/^worktree /, ''));
    return holders[0] ?? null;
  }

  /** True while a rebase of this branch is under way. Nobody has it checked out then, but the rebase will fail at its end if the branch has moved. */
  async #rebasing(branch: string): Promise<boolean> {
    const linked = (await readdir(path.join(this.gitDir, 'worktrees')).catch(() => [])).map((name) => path.join(this.gitDir, 'worktrees', name));
    for (const dir of [this.gitDir, ...linked]) {
      for (const kind of ['rebase-merge', 'rebase-apply']) {
        if ((await readFile(path.join(dir, kind, 'head-name'), 'utf8').catch(() => '')).trim() === `refs/heads/${branch}`) return true;
      }
    }
    return false;
  }

  /** Refuses when moving the branch would have to change files the user has edited. */
  async assertClean(branch: string, again = 'approve again'): Promise<string | null> {
    if (await this.#rebasing(branch)) throw new GitError(`You are in the middle of rebasing ${branch}. Finish or abort that, then ${again}.`);
    const holder = await this.#holder(branch);
    if (holder && (await git(['status', '--porcelain', '--untracked-files=no', SHALLOW], holder)).trim()) {
      throw new GitError(`You have uncommitted changes in ${holder}. Commit or stash them, then ${again}.`);
    }
    return holder;
  }

  /**
   * Move the target branch forward, but only if it is still where we think it is.
   * If the user has it checked out, their files must follow, so we refuse when they have changes.
   */
  async advance(branch: string, from: string, to: string, again = 'approve again'): Promise<void> {
    const holder = await this.assertClean(branch, again);
    if (!holder) {
      await git(['update-ref', `refs/heads/${branch}`, to, from], this.path).catch(() => { throw new GitError(`${branch} moved while this was being merged. ${again[0]!.toUpperCase()}${again.slice(1)}.`); });
      return;
    }
    if (await this.resolve(`refs/heads/${branch}`) !== from) throw new GitError(`${branch} moved while this was being merged. ${again[0]!.toUpperCase()}${again.slice(1)}.`);
    await git(['merge', '--ff-only', '--quiet', to], holder);
  }

  async diffStats(from: string, to: string): Promise<DiffStats> {
    const files = await this.#numstat(from, to);
    return { files: files.length, additions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0) };
  }

  async #numstat(from: string, to: string): Promise<{ path: string; additions: number; deletions: number; binary: boolean }[]> {
    const text = await git(['diff', '--numstat', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', from, to, '--'], this.path);
    return text.split('\0').filter(Boolean).map((row) => {
      const [add, del, ...name] = row.split('\t');
      return { path: name.join('\t'), additions: Number(add) || 0, deletions: Number(del) || 0, binary: add === '-' };
    });
  }

  async diff(from: string, to: string): Promise<FileDiff[]> {
    const kinds = new Map<string, { letter: string; mode?: string }>();
    // Each entry is ":old-mode new-mode old-hash new-hash letter", followed by the path.
    const raw = (await git(['diff', '--raw', '--no-renames', '--no-ext-diff', '-z', from, to, '--'], this.path)).split('\0');
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [before, after, , , letter] = raw[i]!.slice(1).split(' ');
      const mode = describeMode(before!, after!);
      kinds.set(raw[i + 1]!, { letter: letter!, ...(mode ? { mode } : {}) });
    }
    const files = (await this.#numstat(from, to)).slice(0, 200).map((f) => ({ ...f, tooLarge: f.additions + f.deletions > 3000 }));
    const patches = await this.#patches(from, to, files.filter((f) => !f.binary && !f.tooLarge).map((f) => f.path));
    return files.map((f) => {
      const { letter, mode } = kinds.get(f.path) ?? {};
      return { ...f, ...(mode ? { mode } : {}), change: ({ A: 'added', D: 'deleted' } as const)[letter as 'A' | 'D'] ?? 'modified', hunks: parseHunks(patches.get(f.path) ?? '') };
    });
  }

  /** The patch of each of these files. They are asked for together, since starting Git once for every file took seconds on a large change. */
  async #patches(from: string, to: string, paths: string[]): Promise<Map<string, string>> {
    if (paths.length === 0) return new Map();
    const ask = (some: string[]): Promise<string> => git(['diff', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '-U3', from, to, '--', ...some.map((p) => `:(literal)${p}`)], this.path);
    // Lines of a file are all indented by a sign, so only a header can begin with this.
    const patches: string[] = [];
    let last = '';
    for (const part of `\n${await ask(paths)}`.split('\ndiff --git ').slice(1)) {
      const name = part.slice(0, part.indexOf('\n'));
      // A file that became a link, or the other way round, is told as one deleted and one added.
      if (name === last) patches[patches.length - 1] += `\ndiff --git ${part}`; else patches.push(part);
      last = name;
    }
    if (patches.length !== paths.length) return new Map(await Promise.all(paths.map(async (p) => [p, await ask([p])] as const)));
    return new Map(paths.map((p, i) => [p, patches[i]!]));
  }
}

function describeMode(before: string, after: string): string | undefined {
  if (before === after || after === '000000') return undefined;
  if (after === '100755') return 'executable';
  if (after === '120000') return 'symbolic link';
  if (after === '160000') return 'submodule';
  return before === '100755' ? 'no longer executable' : undefined;
}

/** An agent's private working copy. */
export class Worktree {
  readonly path: string;
  readonly #gitDir: string;
  constructor(dir: string, gitDir: string) { this.path = dir; this.#gitDir = gitDir; }

  // The paths are explicit because the agent can edit the `.git` file inside its folder, and
  // Git would otherwise follow it to a repository, and a config, of the agent's choosing.
  #args = (args: string[]): string[] => [`--git-dir=${this.#gitDir}`, `--work-tree=${this.path}`, ...args];
  #run = (...args: string[]): Promise<string> => git(this.#args(args), this.path, IDENTITY);

  async head(): Promise<string> { return (await this.#run('rev-parse', 'HEAD')).trim(); }

  /** True when the copy holds exactly this commit: nothing edited, added or half merged since. */
  async isCleanAt(commit: string): Promise<boolean> {
    return await this.head() === commit && (await this.#run('status', '--porcelain', '--untracked-files=all', SHALLOW)).trim() === '';
  }

  /** Back to exactly this commit. Files Git is told to ignore stay, such as caches that make the next check faster. */
  async restore(commit: string): Promise<void> {
    await this.#run('reset', '--hard', '--quiet', commit);
    await this.#run('clean', '-d', '--force', '--quiet');
  }

  async commitAll(message: string): Promise<string> {
    await this.#run('add', '--all');
    const clean = (await exec(this.#args(['diff', '--cached', '--quiet', SHALLOW]), this.path)).code === 0;
    if (!clean || await this.merging()) await this.#run('commit', '--quiet', '--allow-empty', '--no-verify', '-m', message);
    return await this.head();
  }

  /** The commit being merged into this copy, while that merge is unfinished. */
  async merging(): Promise<string | null> {
    const { code, stdout } = await exec(this.#args(['rev-parse', '--quiet', '--verify', 'MERGE_HEAD']), this.path);
    return code === 0 ? stdout.trim() : null;
  }

  /** The files as they are at this moment, as a tree. The agent may be at work in them, so nothing it or a later commit relies on is touched. */
  async snapshot(leaveOut: string[] = []): Promise<string> {
    const index = path.join(this.#gitDir, `snapshot-${randomUUID()}`);
    try {
      await copyFile(path.join(this.#gitDir, 'index'), index);
      await git(this.#args(['add', '--all', '--', '.', ...leaveOut.map((p) => `:(top,exclude,literal)${p}`)]), this.path, { GIT_INDEX_FILE: index });
      return (await git(this.#args(['write-tree']), this.path, { GIT_INDEX_FILE: index })).trim();
    } finally {
      await rm(index, { force: true });
      await rm(`${index}.lock`, { force: true });
    }
  }

  /** Bring the target branch in, leaving conflict markers in the files for the agent to resolve. */
  async startMerge(commit: string): Promise<string[]> {
    const { code, stderr } = await exec(this.#args(['merge', '--no-ff', '--no-commit', '--quiet', commit]), this.path, IDENTITY);
    const files = (await this.#run('diff', '--name-only', '--diff-filter=U', '-z', SHALLOW)).split('\0').filter(Boolean);
    if (code !== 0 && files.length === 0) throw new GitError(stderr.trim() || 'The merge could not be started');
    return files;
  }
}

export function parseHunks(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let hunk: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  const lines = patch.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    const start = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (start) {
      oldLine = Number(start[1]);
      newLine = Number(start[2]);
      hunks.push(hunk = { header: start[3]!.trim(), lines: [] });
      continue;
    }
    // A file that became a link, or the other way round, comes as one deleted and one added, each with headers of its own. Lines of the file never start like this.
    if (line.startsWith('diff --git ')) hunk = undefined;
    if (!hunk) continue; // file headers
    if (line[0] === '\\') hunk.lines.at(-1)!.unended = true;
    const text = line.slice(1);
    if (line[0] === '+') hunk.lines.push({ kind: 'add', text, oldLine: null, newLine: newLine++ });
    else if (line[0] === '-') hunk.lines.push({ kind: 'del', text, oldLine: oldLine++, newLine: null });
    else if (line[0] === ' ') hunk.lines.push({ kind: 'same', text, oldLine: oldLine++, newLine: newLine++ });
  }
  return hunks;
}
