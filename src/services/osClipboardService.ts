import { execFile, spawn } from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';

/** Which mechanism actually placed the files on the system clipboard. */
export type OsClipboardBackend =
  | 'windows-powershell'
  | 'macos-osascript'
  | 'wayland-wl-copy'
  | 'x11-xclip'
  | 'text-fallback';

export interface OsClipboardResult {
  backend: OsClipboardBackend;
  /** True when real file objects were placed on the clipboard. */
  native: boolean;
  /** Human-readable outcome for the notification. */
  detail: string;
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

const COMMAND_TIMEOUT_MS = 10_000;

/** True when the failure means "this executable is not installed". */
function isMissingCommand(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'EACCES';
}

/** Runs a command and captures its exit status instead of throwing on non-zero. */
function run(file: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && isMissingCommand(error)) {
          reject(error);
          return;
        }
        // A non-zero exit is a real answer (e.g. "Can't open display"), not a
        // crash, so it is reported rather than thrown.
        const code =
          error && typeof (error as { code?: unknown }).code === 'number'
            ? ((error as { code?: number }).code as number)
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      }
    );
  });
}

/** Runs a command, writing `input` to its stdin. Needed for clipboard pipes. */
function runWithStdin(file: string, args: string[], input: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Timed out running ${file}`));
      }
    }, COMMAND_TIMEOUT_MS);

    child.stdout?.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr?.on('data', (chunk) => (stderr += String(chunk)));

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 0, stdout, stderr });
    });

    // A closed stdin before the data is flushed is an EPIPE on some tools; the
    // close handler still reports the real exit status, so this is swallowed.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

/** Wraps a value in a PowerShell single-quoted string literal. */
function powerShellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Wraps a value in an AppleScript double-quoted string literal. */
function appleScriptQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Converts an absolute path to a `file://` URI for `text/uri-list`.
 *
 * Each segment is encoded separately so `/` separators survive while spaces,
 * `#`, `?` and `%` are percent-escaped. `encodeURI` alone would leave those
 * three characters intact and produce a URI that points at the wrong file.
 */
export function toFileUri(fsPath: string): string {
  const normalized = fsPath.replace(/\\/g, '/');
  const segments = normalized.split('/').map((segment) => encodeURIComponent(segment));
  return `file://${segments.join('/')}`;
}

/**
 * Windows: `Set-Clipboard -Path` places real file objects, so Explorer pastes
 * the files themselves rather than their text.
 *
 * `powershell.exe` is the Windows PowerShell 5.1 host; `pwsh` is tried as well
 * for machines that only ship PowerShell 7.
 */
async function copyViaWindows(paths: string[]): Promise<OsClipboardResult | undefined> {
  const literal = paths.map(powerShellQuote).join(',');
  const script = `$ErrorActionPreference = 'Stop'\nSet-Clipboard -Path @(${literal})`;

  for (const shell of ['powershell.exe', 'pwsh.exe', 'pwsh']) {
    try {
      const result = await run(shell, [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        script
      ]);
      if (result.code === 0) {
        return {
          backend: 'windows-powershell',
          native: true,
          detail: 'file objects placed on the clipboard'
        };
      }
    } catch (error) {
      if (!isMissingCommand(error)) {
        // Present but failing: report and stop trying other Windows shells.
        return {
          backend: 'windows-powershell',
          native: false,
          detail: `PowerShell failed: ${describeError(error)}`
        };
      }
    }
  }
  return undefined;
}

/**
 * macOS: assigning `POSIX file` aliases to `the clipboard` is what makes Finder
 * accept them as files rather than as text.
 */
async function copyViaMacOs(paths: string[]): Promise<OsClipboardResult | undefined> {
  const list = paths.map((p) => `POSIX file ${appleScriptQuote(p)}`).join(', ');
  const script = `set the clipboard to {${list}}`;

  try {
    const result = await run('osascript', ['-e', script]);
    if (result.code === 0) {
      return {
        backend: 'macos-osascript',
        native: true,
        detail: 'file objects placed on the clipboard'
      };
    }
    return {
      backend: 'macos-osascript',
      native: false,
      detail: `osascript failed: ${(result.stderr || result.stdout).trim()}`
    };
  } catch (error) {
    if (isMissingCommand(error)) {
      return undefined;
    }
    return {
      backend: 'macos-osascript',
      native: false,
      detail: `osascript failed: ${describeError(error)}`
    };
  }
}

/**
 * Linux: `text/uri-list` on the X11 or Wayland clipboard. Both tools fork into
 * the background to serve the selection, so the parent process exiting is normal.
 */
async function copyViaLinux(
  paths: string[],
  preferWayland: boolean
): Promise<OsClipboardResult | undefined> {
  const uriList = `${paths.map(toFileUri).join('\r\n')}\r\n`;

  const candidates: Array<{
    file: string;
    args: string[];
    backend: OsClipboardBackend;
  }> = preferWayland
    ? [
        { file: 'wl-copy', args: ['--type', 'text/uri-list'], backend: 'wayland-wl-copy' },
        {
          file: 'xclip',
          args: ['-selection', 'clipboard', '-t', 'text/uri-list'],
          backend: 'x11-xclip'
        }
      ]
    : [
        {
          file: 'xclip',
          args: ['-selection', 'clipboard', '-t', 'text/uri-list'],
          backend: 'x11-xclip'
        },
        { file: 'wl-copy', args: ['--type', 'text/uri-list'], backend: 'wayland-wl-copy' }
      ];

  let lastDetail = 'no clipboard tool available';

  for (const candidate of candidates) {
    try {
      const result = await runWithStdin(candidate.file, candidate.args, uriList);
      if (result.code === 0) {
        return {
          backend: candidate.backend,
          native: true,
          detail: 'file objects placed on the clipboard'
        };
      }
      lastDetail = `${candidate.file}: ${(result.stderr || result.stdout).trim()}`;
    } catch (error) {
      if (!isMissingCommand(error)) {
        lastDetail = `${candidate.file}: ${describeError(error)}`;
      }
    }
  }

  return { backend: 'text-fallback', native: false, detail: lastDetail };
}

function describeError(error: unknown): string {
  const err = error as NodeJS.ErrnoException | undefined;
  return err?.message ?? String(error);
}

/**
 * Places real file objects on the system clipboard so the user can paste the
 * files directly into Explorer, Finder or a desktop.
 *
 * `vscode.env.clipboard` can only write text, so this shells out to the
 * platform tool. When no native tool is available it degrades to copying the
 * absolute paths as text rather than failing.
 *
 * @returns which backend was used, and whether it was a real file copy.
 */
export async function copyFilesToOsClipboard(
  paths: readonly string[]
): Promise<OsClipboardResult> {
  const existing = paths.filter((p) => p.length > 0);

  if (existing.length === 0) {
    return { backend: 'text-fallback', native: false, detail: 'no files to copy' };
  }

  const outcome = await (async () => {
    switch (process.platform) {
      case 'win32':
        return copyViaWindows(existing);
      case 'darwin':
        return copyViaMacOs(existing);
      default:
        return copyViaLinux(existing, Boolean(process.env.WAYLAND_DISPLAY));
    }
  })();

  if (outcome?.native) {
    return outcome;
  }

  // Fall back to plain absolute paths, one per line, which at least lets the
  // user paste a usable location into a terminal.
  await vscode.env.clipboard.writeText(existing.join('\n'));

  const reason = outcome?.detail ? ` (${outcome.detail})` : '';
  return {
    backend: 'text-fallback',
    native: false,
    detail: `pasted absolute paths instead of files${reason}`
  };
}

/** Convenience wrapper that accepts URIs. */
export function copyUrisToOsClipboard(uris: readonly vscode.Uri[]): Promise<OsClipboardResult> {
  return copyFilesToOsClipboard(uris.map((uri) => uri.fsPath));
}

/** Display name for a backend, used in notifications. */
export function describeBackend(backend: OsClipboardBackend): string {
  switch (backend) {
    case 'windows-powershell':
      return 'PowerShell Set-Clipboard';
    case 'macos-osascript':
      return 'AppleScript pasteboard';
    case 'wayland-wl-copy':
      return 'wl-copy';
    case 'x11-xclip':
      return 'xclip';
    case 'text-fallback':
      return 'plain text paths';
  }
}

/** Exposed for the Desktop export service, which reports basenames. */
export function displayName(fsPath: string): string {
  return path.basename(fsPath);
}
