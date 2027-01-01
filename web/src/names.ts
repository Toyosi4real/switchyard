import type { Project } from '../../shared/types.ts';

/** The name of a project, with the folder it is in when another one is called the same. */
export const folderOf = (project: Project, all: readonly Project[]): string =>
  all.some((p) => p.name === project.name && p.path !== project.path) ? `${project.path.split('/').slice(-2, -1)}/${project.name}` : project.name;

/** The same, with the branch when one folder is open more than once. */
export const nameOf = (project: Project, all: readonly Project[]): string =>
  folderOf(project, all) + (all.some((p) => p.id !== project.id && p.path === project.path) ? ` (${project.target})` : '');
