import * as vscode from 'vscode';
import * as path from 'path';

import { IO_CONCURRENCY, MAX_CLIPBOARD_FILE_BYTES, MAX_SCAN_FILES } from '../constants';
import { formatBytes, getFileSize, isBinaryPath, mapWithConcurrency } from '../utils/fileScanner';

/** Tallies describing what happened during a content export. */
export interface ContentExportResult {
  /** Files inlined into the Markdown. */
  copied: number;
  /** Skipped because the extension marks them binary. */
  skippedBinary: number;
  /** Skipped because the file exceeds {@link MAX_CLIPBOARD_FILE_BYTES}. */
  skippedTooLarge: number;
  /** Could not be read at all. */
  failed: number;
  /** Total size of the Markdown that was written. */
  bytes: number;
  /** True when the scan cap cut the file list short. */
  truncated: boolean;
}

/** Progress callback: `completed` files out of `total`. */
export type ProgressReporter = (completed: number, total: number) => void;

interface FileBlock {
  index: number;
  text: string;
}

/**
 * Picks a Markdown fence long enough that the file's own content cannot close it.
 *
 * A file containing a fenced code sample would otherwise terminate its own block
 * early, and everything after it renders as prose. This is the CommonMark rule
 * for nested fences: the closing fence must be at least as long as the longest
 * run inside the content.
 */
export function fenceFor(content: string): string {
  let longestRun = 0;
  for (const match of content.matchAll(/`+/g)) {
    longestRun = Math.max(longestRun, match[0].length);
  }
  return '`'.repeat(Math.max(3, longestRun + 1));
}

/** Language tag for the fence, derived from the extension. */
function languageFor(fsPath: string): string {
  return path.extname(fsPath).toLowerCase().replace('.', '') || 'text';
}

/**
 * Reads `uris` in parallel and returns their contents as Markdown blocks.
 *
 * Every file is handled independently: binaries, oversized files and read errors
 * are tallied and skipped rather than aborting the batch. Order is preserved so
 * output is stable between runs.
 */
export async function buildMarkdown(
  uris: readonly vscode.Uri[],
  onProgress?: ProgressReporter
): Promise<{ markdown: string; result: ContentExportResult }> {
  const result: ContentExportResult = {
    copied: 0,
    skippedBinary: 0,
    skippedTooLarge: 0,
    failed: 0,
    bytes: 0,
    truncated: uris.length > MAX_SCAN_FILES
  };

  let completed = 0;

  const blocks = await mapWithConcurrency(uris, IO_CONCURRENCY, async (uri, index) => {
    try {
      const extension = path.extname(uri.fsPath).toLowerCase();
      if (isBinaryPath(uri.fsPath)) {
        result.skippedBinary++;
        return null;
      }

      // Check size before reading so an oversized file is never pulled into
      // memory in the first place.
      const size = await getFileSize(uri.fsPath);
      if (size !== undefined && size > MAX_CLIPBOARD_FILE_BYTES) {
        result.skippedTooLarge++;
        return null;
      }

      const content = await vscode.workspace.fs.readFile(uri);
      const text = Buffer.from(content).toString('utf8');

      // Re-check after reading: the file may have grown between stat and read.
      if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_FILE_BYTES) {
        result.skippedTooLarge++;
        return null;
      }

      const relative = vscode.workspace.asRelativePath(uri, true);
      const fence = fenceFor(text);
      const block: FileBlock = {
        index,
        text: `### File: ${relative}\n${fence}${languageFor(uri.fsPath)}\n${text}\n${fence}\n`
      };
      result.copied++;
      return block;
    } catch {
      // Unreadable file, or one that vanished between listing and reading.
      result.failed++;
      return null;
    } finally {
      completed++;
      onProgress?.(completed, uris.length);
    }
  });

  const kept = blocks.filter((block): block is FileBlock => block !== null);
  const markdown = kept.map((block) => block.text).join('\n').trim();

  return { markdown, result };
}

/** Formats the skip tallies for a notification. */
export function describeSkips(result: ContentExportResult): string {
  const parts: string[] = [];
  if (result.skippedBinary > 0) {
    parts.push(`${result.skippedBinary} binary`);
  }
  if (result.skippedTooLarge > 0) {
    parts.push(
      `${result.skippedTooLarge} over ${formatBytes(MAX_CLIPBOARD_FILE_BYTES)}`
    );
  }
  if (result.failed > 0) {
    parts.push(`${result.failed} unreadable`);
  }
  if (result.truncated) {
    parts.push(`scan capped at ${MAX_SCAN_FILES} files`);
  }
  return parts.length > 0 ? ` (${parts.join(', ')} skipped)` : '';
}

/**
 * Copies the contents of `uris` to the clipboard as Markdown.
 *
 * @returns the tallies, or `undefined` when nothing readable was found and no
 *          clipboard write happened.
 */
export async function copyContentToClipboard(
  uris: readonly vscode.Uri[]
): Promise<ContentExportResult | undefined> {
  if (uris.length === 0) {
    return undefined;
  }

  const { markdown, result } = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Copying file contents to clipboard...',
      cancellable: false
    },
    async (progress) =>
      buildMarkdown(uris, (completed, total) => {
        progress.report({ increment: (completed / total) * 100, message: `${completed}/${total}` });
      })
  );

  if (result.copied === 0 || markdown.length === 0) {
    return result;
  }

  await vscode.env.clipboard.writeText(markdown);
  result.bytes = Buffer.byteLength(markdown, 'utf8');
  return result;
}
