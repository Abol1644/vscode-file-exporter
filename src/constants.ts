/**
 * Shared configuration for the File Exporter extension.
 *
 * Everything here is a compile-time constant by design: the extension has zero
 * runtime dependencies and deliberately exposes no user settings, so these lists
 * are the single place to change behaviour.
 */

/** Directory names pruned during traversal and recursive copy. */
export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  'out',
  '.next',
  '.cache'
]);

/**
 * Extensions treated as binary and skipped by the content-clipboard path.
 *
 * Filtering is by extension only; there is no content sniffing, so a binary with
 * a text extension is misclassified. The OS-clipboard and Desktop paths copy real
 * files and are unaffected by this list.
 */
export const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.svg', '.webp', '.bmp', '.tiff',
  '.mp4', '.mov', '.avi', '.mkv', '.webm',
  '.mp3', '.wav', '.flac', '.ogg',
  '.pdf', '.zip', '.tar', '.gz', '.7z', '.rar', '.bz2', '.xz',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.msi', '.deb', '.rpm',
  '.woff', '.woff2', '.ttf', '.otf', '.eot'
]);

/**
 * Largest single file that will be inlined into clipboard Markdown.
 *
 * Guards against a stray multi-gigabyte log or video-adjacent blob turning the
 * clipboard write into an out-of-memory hang. Files above the limit are reported
 * as skipped rather than silently dropped.
 */
export const MAX_CLIPBOARD_FILE_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * Upper bound on files collected from a single directory tree.
 *
 * Protects the tree view and the clipboard aggregator from pathological
 * selections (a home directory, a mounted share). Hitting it is surfaced to the
 * user instead of being silent.
 */
export const MAX_SCAN_FILES = 20_000;

/**
 * How many filesystem operations may be in flight at once.
 *
 * Parallel I/O is what keeps a few hundred files responsive, but unbounded
 * `Promise.all` over thousands of `readFile` calls exhausts the file-handle
 * table on Windows. This is a deliberate middle ground.
 */
export const IO_CONCURRENCY = 12;

/** Prefix shared by every export folder created on the Desktop. */
export const EXPORT_DIR_PREFIX = 'VSCode_Export_';

/** Command identifiers, referenced by both the manifest and the handlers. */
export const Commands = {
  copyContent: 'fileExporter.copyContentToClipboard',
  copyFiles: 'fileExporter.copyFilesToClipboard',
  exportToDesktop: 'fileExporter.exportToDesktop',
  refreshList: 'fileExporter.refreshList',
  toggleSelectAll: 'fileExporter.toggleSelectAll'
} as const;

/** Identifier of the Activity Bar container contributed by this extension. */
export const SIDEBAR_CONTAINER_ID = 'file-exporter-sidebar';

/** Identifier of the tree view hosted in that container. */
export const SIDEBAR_VIEW_ID = 'fileExporter.activeFilesView';
