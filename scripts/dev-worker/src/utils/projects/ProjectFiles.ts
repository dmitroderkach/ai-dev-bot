import { PROJECTS } from '../../constants/projects';
import type { HeldBack } from '../../types/projects';

/** One file of a project's folder. */
export interface ProjectFile {
  /** Its path in the project, with `/`. */
  path: string;
  size: number;
  mtimeMs: number;
  executable: boolean;
}

/** Installed or built again on demand: never saved, at any depth. */
export const ALWAYS_IGNORED = ['node_modules', '__pycache__', '.venv'];
/** Names of files and folders that hold secrets: never saved. */
const SECRET_NAMES = [
  // Environment files: `.env`, `.env.local`, `prod.env`
  /^\.env(?:\..+)?$|^.+\.env$/i,
  // Folders and files of tools that keep credentials
  /^\.(?:aws|ssh|gnupg|kube|netrc|pypirc|git-credentials)$/i,
  // Keys and key stores
  /^id_(?:rsa|dsa|ecdsa|ed25519)$|^.+\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /^credentials(?:\.json)?$|^token\.json$|^secrets?\.(?:json|ya?ml|toml|txt)$|^cookies\.(?:json|txt|sqlite)$/i,
  // Tokens and signed-in browser states: `client_secret_1.json`, `my-service-account.json`, `storageState.json`
  /^(?:.*[-_.])?(?:service[-_]?account|storage[-_]?state|auth[-_]?state|client[-_]?secrets?)(?:[-_.].*)?\.json$/i,
];
/** Templates without values. */
const SECRET_TEMPLATE = /^\.env\.(?:example|sample|template)$|^(?:example|sample|template)\.env$/i;

export function looksSecret(name: string): boolean {
  return SECRET_NAMES.some((pattern) => pattern.test(name)) && !SECRET_TEMPLATE.test(name);
}

/** A glob of .projectignore as a regular expression: `*` and `?` within one name, `**` across folders (none too). */
function globPattern(glob: string): RegExp {
  const source = glob
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part) => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      if (part === '?') return '[^/]';
      return part.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${source}$`);
}

/**
 * What a project does not save: the always ignored names and the lines of its .projectignore, like a simple .gitignore
 * (a name matches at any depth, a line with a `/` from the project's root, `#` starts a comment, no negation). Asked for
 * every folder and file on the way down, so an ignored folder is not entered.
 */
export function ignoreMatcher(ignoreFile: string | null): (path: string) => boolean {
  const lines = (ignoreFile ?? '')
    .split('\n')
    .map((item) => item.trim().replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter((item) => item && !item.startsWith('#'));
  const names = [...ALWAYS_IGNORED, ...lines.filter((item) => !item.includes('/'))].map(
    globPattern
  );
  const paths = lines
    .filter((item) => item.includes('/'))
    .map((item) => globPattern(item.replace(/^\/+/, '')));
  return (path) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return names.some((item) => item.test(name)) || paths.some((item) => item.test(path));
  };
}

/**
 * The files to save within the size limit: everything when they fit, else without the largest ones (code and texts are
 * small, so they stay), and what was held back.
 */
export function withinLimit(
  files: ProjectFile[],
  limit: number = PROJECTS.SIZE_LIMIT_BYTES
): { files: ProjectFile[]; heldBack?: HeldBack } {
  let total = files.reduce((sum, file) => sum + file.size, 0);
  if (total <= limit) return { files };
  const held = new Set<ProjectFile>();
  for (const file of [...files].sort((a, b) => b.size - a.size)) {
    if (total <= limit) break;
    held.add(file);
    total -= file.size;
  }
  const byFolder = new Map<string, number>();
  for (const file of held) {
    const top = file.path.split('/')[0];
    byFolder.set(top, (byFolder.get(top) ?? 0) + file.size);
  }
  return {
    files: files.filter((file) => !held.has(file)),
    heldBack: {
      limit,
      files: held.size,
      bytes: [...held].reduce((sum, file) => sum + file.size, 0),
      largest: [...byFolder]
        .map(([name, bytes]) => ({ name, bytes }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, PROJECTS.LARGEST_SHOWN),
    },
  };
}
