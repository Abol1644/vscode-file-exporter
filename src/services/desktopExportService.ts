import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { IO_CONCURRENCY, MAX_SCAN_FILES } from '../constants';
import { isIgnoredDir, mapWithConcurrency } from '../utils/fileScanner';
import { containPath, createExportDir } from '../utils/osPaths';

export interface DesktopExportResult {
  /** Absolute path of the export folder that was created. */
  folder: string;
  /** Files actually written. */
  copied: number;
  /** Top-level targets that were rejected by the containment check. */
  blocked: number;
  /** Individual files that could not be copied. */
  failed: number;
  /** True when the scan cap limited the file list. */
  truncated: boolean;
}

/**
 * Copies a single file, creating its parent directory first.
 *
 * Returns a boolean rather than throwing: one locked file must not abort the
 * rest of the export.
 */
async function safeCopyFile(source: string, destination: string): Promise<boolean> {
  try {
    await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    await fs.promises.copyFile(source, destination);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mirrors a directory tree, pruning ignored folders.
 *
 * Files within a level are copied concurrently; recursion is sequential so the
 * depth stays bounded and predictable.
 */
async function copyDirectoryRecursive(
  source: string,
  destination: string,
  stats: { copied: number; failed: number }
): Promise<void> {
  if (isIgnoredDir(path.basename(source))) {
    return;
  }

  await fs.promises.mkdir(destination, { recursive: true });

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(source, { withFileTypes: true });
  } catch {
    stats.failed++;
    return;
  }

  const files: string[] = [];
  const subdirectories: string[] = [];

  for (const entry of entries) {
    const child = path.join(source, entry.name);
    if (entry.isDirectory()) {
      if (!isIgnoredDir(entry.name)) {
        subdirectories.push(child);
      }
    } else if (entry.isFile()) {
      files.push(child);
    }
  }

  const outcomes = await mapWithConcurrency(files, IO_CONCURRENCY, (file) =>
    safeCopyFile(file, path.join(destination, path.relative(source, file)))
  );
  for (const ok of outcomes) {
    if (ok) {
      stats.copied++;
    } else {
      stats.failed++;
    }
  }

  for (const subdirectory of subdirectories) {
    await copyDirectoryRecursive(subdirectory, path.join(destination, path.basename(subdirectory)), stats);
  }
}

/**
 * Writes `targets` into a fresh timestamped folder on the Desktop.
 *
 * Files keep their workspace-relative tree; Explorer selections are placed under
 * their own basename. Every destination is checked with
 * {@link containPath}, so a path that would escape the export folder is clamped
 * or dropped instead of being written to an arbitrary location.
 */
export async function exportToDesktop(
  targets: readonly vscode.Uri[]
): Promise<DesktopExportResult> {
  const folder = await createExportDir();
  const stats = { copied: 0, failed: 0 };
  let blocked = 0;

  const results = await mapWithConcurrency(targets, IO_CONCURRENCY, async (uri) => {
    const destination = containPath(folder, path.join(folder, path.basename(uri.fsPath)), path.basename(uri.fsPath));
    if (!destination) {
      return 'blocked' as const;
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(uri.fsPath);
    } catch {
      return 'failed' as const;
    }

    if (stat.isDirectory()) {
      await copyDirectoryRecursive(uri.fsPath, destination, stats);
      return 'ok' as const;
    }
    if (stat.isFile()) {
      return (await safeCopyFile(uri.fsPath, destination)) ? 'ok' as const : 'failed' as const;
    }
    return 'failed' as const;
  });

  for (const outcome of results) {
    if (outcome === 'blocked') {
      blocked++;
    } else if (outcome === 'failed') {
      stats.failed++;
    }
  }

  return {
    folder,
    copied: stats.copied,
    blocked,
    failed: stats.failed,
    truncated: stats.copied > MAX_SCAN_FILES
  };
}

/** Formats the skip tallies for a notification. */
export function describeExportSkips(result: DesktopExportResult): string {
  const parts: string[] = [];
  if (result.failed > 0) {
    parts.push(`${result.failed} unreadable`);
  }
  if (result.blocked > 0) {
    parts.push(`${result.blocked} blocked`);
  }
  if (result.truncated) {
    parts.push(`scan capped at ${MAX_SCAN_FILES} files`);
  }
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}
