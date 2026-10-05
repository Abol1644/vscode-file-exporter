import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { BINARY_EXTENSIONS, IGNORED_DIRS, IO_CONCURRENCY, MAX_SCAN_FILES } from '../constants';

/** Outcome of walking a set of targets. */
export interface ScanResult {
  /** Files found, in traversal order. */
  files: vscode.Uri[];
  /** Targets that could not be read at all. */
  unreadable: string[];
  /** True when {@link MAX_SCAN_FILES} cut the walk short. */
  truncated: boolean;
}

/**
 * Maps `items` through `fn` with at most `limit` operations in flight, preserving
 * input order in the result.
 *
 * A plain `await` inside a `for...of` serialises every disk read, which is why
 * exporting a few hundred files felt slow. Unbounded `Promise.all` is the other
 * extreme and exhausts the Windows file-handle table. This is the middle ground.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) {
    return results;
  }

  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));

  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) {
        return;
      }
      results[index] = await fn(items[index], index);
    }
  });

  await Promise.all(workers);
  return results;
}

/** True when the path's extension marks it as binary. */
export function isBinaryPath(fsPath: string): boolean {
  return BINARY_EXTENSIONS.has(path.extname(fsPath).toLowerCase());
}

/** True when the directory name is pruned during traversal. */
export function isIgnoredDir(name: string): boolean {
  return IGNORED_DIRS.has(name);
}

/** File size in bytes, or `undefined` when it cannot be determined. */
export async function getFileSize(fsPath: string): Promise<number | undefined> {
  try {
    const stat = await fs.promises.stat(fsPath);
    return stat.isFile() ? stat.size : undefined;
  } catch {
    return undefined;
  }
}

/** Human-readable byte count, e.g. `1.4 MB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * Recursively collects file paths under `dirPath`.
 *
 * Prunes {@link IGNORED_DIRS} and stops at {@link MAX_SCAN_FILES}. An unreadable
 * directory is recorded and skipped: a permissions error deep inside a selection
 * must never abort the rest of the walk.
 */
export async function collectFilesUnder(
  dirPath: string,
  budget: { count: number; truncated: boolean },
  unreadable: string[],
  depth = 0
): Promise<string[]> {
  const found: string[] = [];

  // Bound recursion so a symlink loop cannot blow the stack. 64 levels is far
  // beyond any real project layout.
  if (depth > 64 || budget.truncated) {
    return found;
  }

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    unreadable.push(dirPath);
    return found;
  }

  // Deterministic order keeps clipboard output stable between runs.
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const subdirectories: string[] = [];
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (!isIgnoredDir(entry.name)) {
        subdirectories.push(fullPath);
      }
    } else if (entry.isFile()) {
      files.push(fullPath);
      budget.count++;
    }
    if (budget.count >= MAX_SCAN_FILES) {
      budget.truncated = true;
      break;
    }
  }

  // Sibling directories are independent, so walk them concurrently.
  const nested = await mapWithConcurrency(subdirectories, IO_CONCURRENCY, (sub) =>
    collectFilesUnder(sub, budget, unreadable, depth + 1)
  );

  for (const group of nested) {
    for (const file of group) {
      found.push(file);
      if (budget.truncated) {
        return found;
      }
    }
  }

  found.unshift(...files);
  return found;
}

/**
 * Flattens a mixed set of file and directory targets into a list of files.
 *
 * Unreadable targets are recorded rather than thrown, and the walk is capped so
 * selecting a home directory or a network share cannot hang the extension.
 */
export async function scanTargets(targets: readonly vscode.Uri[]): Promise<ScanResult> {
  const files: vscode.Uri[] = [];
  const unreadable: string[] = [];
  const budget = { count: 0, truncated: false };

  const collected = await mapWithConcurrency(targets, IO_CONCURRENCY, async (uri) => {
    try {
      const stat = await fs.promises.stat(uri.fsPath);
      if (stat.isFile()) {
        return [uri.fsPath] as const;
      }
      if (stat.isDirectory()) {
        return await collectFilesUnder(uri.fsPath, budget, unreadable);
      }
      return [] as readonly string[];
    } catch {
      unreadable.push(uri.fsPath);
      return [] as readonly string[];
    }
  });

  for (const group of collected) {
    for (const filePath of group) {
      files.push(vscode.Uri.file(filePath));
    }
  }

  return { files, unreadable, truncated: budget.truncated };
}

/** Convenience wrapper returning only the file URIs. */
export async function resolveTargetFiles(targets: readonly vscode.Uri[]): Promise<vscode.Uri[]> {
  return (await scanTargets(targets)).files;
}
