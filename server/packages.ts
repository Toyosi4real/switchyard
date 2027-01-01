import fs from 'node:fs/promises';
import path from 'node:path';

/** Left in a folder of packages that was put together here, so that it can be told from one that belongs to the code. */
const MARK = '.lent-by-switchyard';
const MODULES = 'node_modules';

/** Where this folder is in the copy, unless a link on the way there leads somewhere else. */
async function placeIn(copy: string, folder: string): Promise<string | null> {
  const wanted = path.join(await fs.realpath(copy), folder);
  return await fs.realpath(wanted).catch(() => null) === wanted ? path.join(wanted, MODULES) : null;
}

const isThere = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);

/**
 * Installed packages are not in Git, so those of the person's folder are lent to a check as links. `folders` are
 * the places that may have some: every folder with a package.json, '' being the top one. Answers which real
 * folders the check will have to read.
 */
export async function lendPackages(project: string, copy: string, folders: string[]): Promise<string[]> {
  const lent: string[] = [];
  for (const folder of folders) {
    const from = path.join(project, folder, MODULES);
    const to = await placeIn(copy, folder);
    if (!to || !await isThere(from) || await fs.lstat(to).then(() => true, () => false)) continue;
    if (await hasOwn(project, from)) await assemble(project, copy, from, to);
    else await fs.symlink(from, to);
    lent.push(from);
  }
  return lent;
}

/** Takes back whatever is lent to this copy, also by a check that a crash cut short. */
export async function takeBackPackages(project: string, copy: string, folders: string[]): Promise<void> {
  for (const place of await lentPackages(project, copy, folders)) await fs.rm(path.join(copy, place), { recursive: true, force: true });
}

/** Where packages are lent to this copy at this moment. */
export async function lentPackages(project: string, copy: string, folders: string[]): Promise<string[]> {
  const places = await Promise.all(folders.map(async (folder) => {
    const to = await placeIn(copy, folder);
    const lent = to !== null && (await fs.readlink(to).catch(() => null) === path.join(project, folder, MODULES) || await isThere(path.join(to, MARK)));
    return lent ? path.join(folder, MODULES) : null;
  }));
  return places.filter((place) => place !== null);
}

/**
 * In a workspace, packages of the project itself are installed as links to their own folders. Lent as they are,
 * those would lead out of the copy and to the person's files, and the check would not test the agent's work.
 * Answers the folder inside the project that such a link leads to.
 */
async function ownPackage(project: string, entry: string): Promise<string | null> {
  if (!await fs.readlink(entry).catch(() => null)) return null;
  const inside = path.relative(project, await fs.realpath(entry).catch(() => ''));
  return inside === '' || inside.startsWith('..') || path.isAbsolute(inside) || inside.split(path.sep).includes(MODULES) ? null : inside;
}

/** The entries of a folder of packages, with those of a scope such as @types one by one. */
async function packagesIn(modules: string): Promise<string[]> {
  const names = await fs.readdir(modules);
  const nested = await Promise.all(names.map(async (name) => (name.startsWith('@') ? (await fs.readdir(path.join(modules, name)).catch(() => [])).map((inner) => path.join(name, inner)) : [name])));
  return nested.flat();
}

async function hasOwn(project: string, modules: string): Promise<boolean> {
  const own = await Promise.all((await packagesIn(modules)).map((name) => ownPackage(project, path.join(modules, name))));
  return own.some((found) => found !== null);
}

async function assemble(project: string, copy: string, from: string, to: string): Promise<void> {
  await fs.mkdir(to);
  await fs.writeFile(path.join(to, MARK), '');
  for (const name of await packagesIn(from)) {
    const own = await ownPackage(project, path.join(from, name));
    await fs.mkdir(path.dirname(path.join(to, name)), { recursive: true });
    await fs.symlink(own === null ? path.join(from, name) : path.join(copy, own), path.join(to, name));
  }
}
