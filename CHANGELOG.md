# Changelog

All notable changes to File Exporter are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.0]

The extension is now modular, gains a second clipboard mode, and gains a sidebar.

### Breaking

- **The four 1.x command ids are gone.** They are replaced by five commands:

  | Removed in 1.x | Replacement |
  | --- | --- |
  | `fileExporter.copyOpenFilesToClipboard` | `fileExporter.copyContentToClipboard` |
  | `fileExporter.copySelectionToClipboard` | `fileExporter.copyContentToClipboard` |
  | `fileExporter.exportOpenFilesToDesktop` | `fileExporter.exportToDesktop` |
  | `fileExporter.exportSelectionToDesktop` | `fileExporter.exportToDesktop` |
  | — | `fileExporter.copyFilesToClipboard` (new) |
  | — | `fileExporter.refreshList` (new) |
  | — | `fileExporter.toggleSelectAll` (new) |

  Palette titles also changed: the `Export:` prefix moved into the command
  `category`, so entries now read `File Exporter: Copy File Contents to Clipboard`.

  Keybindings or `keybindings.json` entries referencing the old ids must be
  updated. Nothing in the default configuration referenced them.

- **A 2 MB per-file cap** now applies to clipboard Markdown. Larger files are
  skipped and counted instead of being read into memory.

### Added

- **Native OS file copy.** `Copy Files to OS Clipboard` places real file objects
  on the system clipboard, so `Ctrl+V` / `Cmd+V` pastes the files themselves
  into Explorer, Finder or a desktop rather than their text.
  - Windows: `Set-Clipboard -Path` via PowerShell.
  - macOS: `POSIX file` aliases on the pasteboard via `osascript`.
  - Linux: a `text/uri-list` via `wl-copy` or `xclip`.

  Degrades to copying absolute paths as text when no native tool is available,
  and the notification says which happened rather than claiming success.

- **Activity Bar view.** A dedicated `File Exporter` container hosts an
  `Active & Selected Files` tree with a checkbox on every node.
  - `Active Tabs` tracks `window.tabGroups` live.
  - `Workspace Explorer` browses the workspace folders lazily.
  - Ticking a folder or group cascades to every file beneath it.
  - Selection survives collapsing, refreshing and switching branches.

- **Toolbar actions**: refresh, copy content, copy files, export to Desktop, and
  select/deselect all.

- **`MAX_SCAN_FILES` cap** (20,000) with the truncation reported in the
  notification, so a pathological selection cannot wedge the extension.

- **`CHANGELOG.md`.**

### Changed

- **Modular architecture.** The 350-line `extension.ts` is now an entrypoint over
  `constants.ts`, `services/` (content clipboard, OS clipboard, Desktop export),
  `providers/` (tree data) and `utils/` (paths, scanner).
- **Parallel I/O.** File reads and copies run with bounded concurrency
  (12 in flight) instead of sequentially. Ordering is preserved so output is
  stable between runs.
- **Deterministic ordering.** Directory entries are sorted, so clipboard output
  no longer depends on filesystem enumeration order.
- **Accurate counts.** Notifications report files actually written rather than
  files requested.
- **Binary detection widened** to video, audio, archive and font formats that the
  original 23-entry list missed.
- **Desktop resolution hardened.** OneDrive redirection frequently leaves an
  empty `~/Desktop` stub; the candidate must now be non-empty to be preferred.
- **Skip reasons are itemised**: binary, oversized, unreadable and scan-capped
  are reported separately.

### Fixed

- **Folder checkboxes selected nothing.** Resolving a folder means scanning it,
  and the handler was synchronous, so it read a cold cache. Both
  `applyCheckboxChanges` and `setAllChecked` are now async.
- **Tree collapsed on every click.** The provider now returns cached node
  instances, so VS Code can match them and preserve expansion.
- **`getParent` returned `undefined` for a workspace root folder**, breaking
  `TreeView.reveal` for the top level.
- **Symlink loops** in a walked tree could recurse without bound; recursion is
  now depth-capped at 64.

## [1.0.1]

- The built `.vsix` is committed, so a release tag is installable with no build
  step.
- `*.vsix` added to `.vscodeignore` so a stale artifact is never nested inside a
  newly built one.

## [1.0.0]

- Four commands: copy open files or Explorer selections to the clipboard as
  Markdown, or write them to a timestamped Desktop folder.
- Binaries skipped for clipboard export; `node_modules`, `.git`, `dist` and
  friends never traversed.
- **Fixed:** out-of-workspace paths escaping the export folder. In a multi-root
  workspace VS Code returns a `../other/file.txt` path that `path.join` resolved
  straight onto the Desktop; with no workspace open it returns an absolute path
  that made `mkdir` throw `ENOENT` and abort the export.
- **Fixed:** two exports in the same second overwrote each other, because the
  folder name came from a second-granular timestamp.
- **Fixed:** the export folder opened in Explorer/Finder instead of VS Code.
- **Fixed:** Markdown fences were a fixed three backticks, so a file containing a
  fenced code sample terminated its own block early.
- **Fixed:** one unreadable directory or locked file aborted the whole export
  with a silently truncated result.
