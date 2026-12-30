import { PROJECTS } from '../../constants/projects';
import type { ProjectRecord } from '../../types/projects';

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const STATES = ['draft', 'kept', 'deleted'];

/** A project's name in the bucket: lower-case Latin letters, digits and hyphens (it is part of keys and buttons). */
export function validProjectName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= PROJECTS.NAME_MAX && NAME.test(name);
}

/** The project name of a folder: `My Video (2)` → `my-video-2`; `project` when nothing of it is left. */
export function projectName(folder: string): string {
  const name = folder
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, PROJECTS.NAME_MAX)
    .replace(/-+$/, '');
  return name || 'project';
}

/** `name`, or its n-th variant when it is taken: `video`, `video-2`, `video-3`. */
export function numberedName(name: string, attempt: number): string {
  if (attempt <= 1) return name;
  const suffix = `-${attempt}`;
  return `${name.slice(0, PROJECTS.NAME_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
}

export function projectKey(name: string): string {
  return `${PROJECTS.INDEX_PREFIX}${name}.json`;
}

export function projectFilesPrefix(name: string): string {
  return `${PROJECTS.FILES_PREFIX}${name}/`;
}

/** A stored record, or null for anything this version cannot read. */
export function parseProject(text: string | null): ProjectRecord | null {
  if (!text) return null;
  let value: Partial<ProjectRecord> | null;
  try {
    value = JSON.parse(text) as Partial<ProjectRecord> | null;
  } catch {
    // Not JSON: counts as no project
    return null;
  }
  if (!value || !validProjectName(value.name) || !STATES.includes(String(value.state))) return null;
  return {
    ...value,
    title: String(value.title || value.name),
    description: String(value.description ?? ''),
    documented: value.documented === true,
    createdAt: String(value.createdAt ?? ''),
    updatedAt: String(value.updatedAt ?? ''),
    files: Number(value.files) || 0,
    bytes: Number(value.bytes) || 0,
    executable: Array.isArray(value.executable) ? value.executable.map(String) : [],
  } as ProjectRecord;
}

/** When a draft changed or opened at `now` is deleted. */
export function draftExpiry(now: number): string {
  return new Date(now + PROJECTS.DRAFT_TTL_MS).toISOString();
}

/** The dates of a project changed or opened at `now`: a draft gets its full time again. */
export function touched(
  record: ProjectRecord,
  now: number
): Pick<ProjectRecord, 'updatedAt' | 'expiresAt'> {
  return {
    updatedAt: new Date(now).toISOString(),
    expiresAt: record.state === 'draft' ? draftExpiry(now) : undefined,
  };
}

/** A draft whose time is over. */
export function draftIsOver(record: ProjectRecord, now: number): boolean {
  return record.state === 'draft' && Date.parse(record.expiresAt ?? '') <= now;
}

/** Until when a deleted project can be restored. */
export function restorableUntil(record: ProjectRecord): string {
  return new Date(Date.parse(record.deletedAt ?? '') + PROJECTS.RESTORE_MS).toISOString();
}

/** A deleted project past that moment. */
export function isGone(record: ProjectRecord, now: number): boolean {
  return record.state === 'deleted' && !(Date.parse(restorableUntilOrNow(record, now)) > now);
}

/** A record without a readable date counts as over (never kept for good by a broken date). */
function restorableUntilOrNow(record: ProjectRecord, now: number): string {
  return Number.isNaN(Date.parse(record.deletedAt ?? ''))
    ? new Date(now).toISOString()
    : restorableUntil(record);
}

const line = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

/** The title and the description of a PROJECT.md: its first heading and its first paragraph. */
export function describeProject(
  readme: string | null,
  name: string
): Pick<ProjectRecord, 'title' | 'description' | 'documented'> {
  const text = readme?.trim() ?? '';
  const title = /^#\s+(.+)$/m.exec(text)?.[1] ?? '';
  const paragraph =
    text
      .split(/\n\s*\n/)
      .map((block) => block.replace(/^#{1,6}\s.*$/gm, '').trim())
      .find(Boolean) ?? '';
  return {
    title: line(title, PROJECTS.TITLE_MAX) || name,
    description: line(paragraph, PROJECTS.DESCRIPTION_MAX),
    documented: Boolean(text),
  };
}
