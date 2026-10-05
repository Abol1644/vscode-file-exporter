import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { EXPORT_DIR_PREFIX } from '../constants';

/**
 * Resolves the user's Desktop directory across platforms.
 *
 * Order of preference:
 *  1. `~/Desktop` — the normal location on all platforms.
 *  2. `~/OneDrive/Desktop` — Windows machines where OneDrive Known Folder
 *     redirection has moved the real Desktop out of the profile root. A literal
 *     `~/Desktop` is often left behind as an empty stub, so existence is not
 *     enough; the directory must actually contain something.
 *  3. `~` — last resort, so exports are never lost entirely.
 */
export function getDesktopPath(): string {
  const home = os.homedir();

  const desktop = path.join(home, 'Desktop');
  if (isUsableDirectory(desktop)) {
    return desktop;
  }

  const oneDriveDesktop = path.join(home, 'OneDrive', 'Desktop');
  if (isUsableDirectory(oneDriveDesktop)) {
    return oneDriveDesktop;
  }

  return home;
}

/** True when `dir` exists and is a directory. */
function isUsableDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * True when `dir` exists and holds at least one entry.
 *
 * Guards the OneDrive branch: redirection frequently leaves an empty `Desktop`
 * folder in the profile root, and preferring it would send every export into a
 * directory the user never looks at.
 */
function isPopulatedDirectory(dir: string): boolean {
  try {
    if (!fs.statSync(dir).isDirectory()) {
      return false;
    }
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/**
 * Creates a fresh, uniquely named export folder on the Desktop.
 *
 * The timestamp is only second-granular. Two exports started within the same
 * second would otherwise resolve to the same directory and silently overwrite
 * each other, so a numeric suffix is appended until a free name is found.
 *
 * @returns the absolute path of the created directory.
 */
export async function createExportDir(now: Date = new Date()): Promise<string> {
  const timestamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const desktop = getDesktopPath();

  let targetDir = path.join(desktop, `${EXPORT_DIR_PREFIX}${timestamp}`);
  let suffix = 1;
  while (fs.existsSync(targetDir)) {
    targetDir = path.join(desktop, `${EXPORT_DIR_PREFIX}${timestamp}_${suffix++}`);
  }

  await fs.promises.mkdir(targetDir, { recursive: true });
  return targetDir;
}

/**
 * True when `child` resolves to a location strictly inside `parent`.
 *
 * This is a security control, not a convenience. A destination built by joining
 * untrusted input onto an export folder can escape it:
 *
 *  - `asRelativePath()` returns a `../other/file.txt` style path in a multi-root
 *    workspace, which `path.join` resolves straight out of the folder.
 *  - With no workspace open it returns an absolute path, and
 *    `path.join(target, 'C:\\...')` yields a drive letter in the middle of the
 *    path, which then makes `mkdir` throw ENOENT.
 *
 * Every write destination is checked with this before touching the disk.
 */
export function isInsideDir(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Returns a destination guaranteed to sit inside `parent`.
 *
 * Falls back to the bare basename when the natural relative path escapes, so an
 * out-of-workspace file still exports rather than being dropped.
 *
 * @returns the safe destination, or `null` if even the basename escapes.
 */
export function containPath(parent: string, candidate: string, fallbackName: string): string | null {
  if (isInsideDir(parent, candidate)) {
    return candidate;
  }
  const fallback = path.join(parent, fallbackName);
  return isInsideDir(parent, fallback) ? fallback : null;
}
