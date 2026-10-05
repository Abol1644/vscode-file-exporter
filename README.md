# File Exporter — Clipboard & Desktop

Get code **out** of VS Code. Dump open tabs or any selection of files to the
clipboard as Markdown, as **real files** you can paste straight into Explorer or
Finder, or onto your Desktop.

Five commands, a sidebar for picking exactly what you want, no configuration, zero
runtime dependencies.

---

## Contents

- [Why](#why)
- [Commands](#commands)
- [The sidebar](#the-sidebar)
- [The two clipboard modes](#the-two-clipboard-modes)
- [Markdown output format](#markdown-output-format)
- [What gets skipped](#what-gets-skipped)
- [Desktop export layout](#desktop-export-layout)
- [Install](#install)
- [Develop](#develop)
- [Architecture](#architecture)
- [Behaviour notes and limitations](#behaviour-notes-and-limitations)
- [Troubleshooting](#troubleshooting)
- [Releases](#releases)
- [License](#license)

---

## Why

Two chores that come up constantly when working with an AI assistant or writing
docs:

1. You have eight tabs open and want to paste all of them into a chat window.
2. You want to hand someone a folder of files.

Doing either by hand means a lot of tabbing, selecting and pasting. This does both
in one action, in a format the receiving end can actually use.

## Commands

All five are in the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) under the
**File Exporter** category.

| Command id | Title | Also on |
| --- | --- | --- |
| `fileExporter.copyContentToClipboard` | Copy File Contents to Clipboard | Sidebar toolbar, Explorer, editor tab |
| `fileExporter.copyFilesToClipboard` | Copy Files to OS Clipboard | Sidebar toolbar, Explorer, editor tab |
| `fileExporter.exportToDesktop` | Export Files to Desktop | Sidebar toolbar, Explorer, editor tab |
| `fileExporter.refreshList` | Refresh List | Sidebar toolbar |
| `fileExporter.toggleSelectAll` | Select All / Deselect All | Sidebar toolbar |

The three export commands work from three different call sites, and pick up their
files from whichever you used:

| Invoked from | Files used |
| --- | --- |
| Sidebar toolbar | The items you have **ticked** |
| Explorer right-click | The Explorer **selection** (multi-select supported) |
| Editor tab right-click | All **open tabs** |

If nothing is ticked, the sidebar falls back to the open tabs.

## The sidebar

A **File Exporter** container in the Activity Bar holds an
**Active & Selected Files** tree. Every node has a checkbox.

- **Active Tabs** — every file open in the editor, kept live via
  `tabGroups.onDidChangeTabs`.
- **Workspace Explorer** — the workspace folders, browsed lazily. The branch is
  hidden entirely when no folder is open.

Ticking a folder or a group selects every file beneath it, because you are
expressing "export this branch". Selection is kept per file, so it survives
collapsing, refreshing and switching between the two branches.

## The two clipboard modes

These are genuinely different operations, and which one you want depends on where
the files are going.

### A — Copy File Contents to Clipboard

Reads the text of each file and assembles Markdown code blocks. Paste it into a
chat window, an issue, or a doc. Binaries are skipped.

### B — Copy Files to OS Clipboard

Puts **real file objects** on the system clipboard, so `Ctrl+V` / `Cmd+V` pastes
the files themselves — into a folder, an email, a chat, Explorer or Finder.

`vscode.env.clipboard` can only write text, so this shells out to the platform
tool. No extra dependency is installed:

| Platform | Mechanism |
| --- | --- |
| Windows | `Set-Clipboard -Path` via PowerShell |
| macOS | `POSIX file` aliases on the pasteboard via `osascript` |
| Linux | `text/uri-list` via `wl-copy` (Wayland) or `xclip` (X11) |

**On Linux, install one of them:**

```bash
sudo apt install xclip        # X11
sudo apt install wl-clipboard # Wayland
```

Without a tool the extension **degrades gracefully**: it copies the absolute paths
as text instead, and tells you that is what happened rather than claiming files
were copied. The same happens if the tool exists but the display is unreachable.

## Markdown output format

One block per file, in selection order. The block below is itself shown inside a
four-backtick fence so the three-backtick fences in the output are visible:

````markdown
### File: myproject/src/index.ts
```ts
import { start } from './server';

start({ port: 8080 });
```

### File: myproject/README.md
```markdown
# myproject
```
````

- The `### File:` label is the **workspace-relative** path, so the receiving end
  knows the project structure. In a multi-root workspace the root folder name is
  included.
- The fence is tagged with the file extension, or `text` for extensionless files
  such as `LICENSE` or `Dockerfile`.
- Fences are **widened automatically**. A file containing its own three-backtick
  block is wrapped in a longer fence, so content cannot terminate its own block.
  This is the CommonMark rule for nested fences.

## What gets skipped

**Binaries are skipped for the content mode only.** Copying files to the OS
clipboard and exporting to the Desktop are plain file operations and include
everything. Skipped by extension:

```
images   .png .jpg .jpeg .gif .ico .svg .webp .bmp .tiff
video    .mp4 .mov .avi .mkv .webm
audio    .mp3 .wav .flac .ogg
docs     .pdf
archives .zip .tar .gz .7z .rar .bz2 .xz
binaries .exe .dll .so .dylib .bin .wasm .msi .deb .rpm
fonts    .woff .woff2 .ttf .otf .eot
```

**Ignored folders are never traversed or copied**, in every mode:

```
node_modules   .git   .svn   .hg   dist   build   out   .next   .cache
```

The confirmation message itemises what was left out — binary, oversized,
unreadable, or scan-capped — rather than hiding it.

## Desktop export layout

Each run creates a **new** folder on your Desktop:

```
Desktop/
└── VSCode_Export_2026-10-05T13-26-34/
    ├── README.md
    └── src/
        ├── index.ts
        └── util.ts
```

- **Explorer selections** each land under their own **basename**, so selecting
  `myproject/` and `notes.md` gives you `VSCode_Export_.../myproject/` and
  `.../notes.md`.
- Files outside the workspace go to the **root of the export folder** by
  basename, because there is no meaningful relative path for them. They are never
  written outside the export folder.
- The name is a second-granular timestamp. Two exports in the same second get
  `_1`, `_2` suffixes rather than overwriting each other.
- On Windows, `~/OneDrive/Desktop` is used when `~/Desktop` is missing or empty.
- The confirmation offers **Open Folder**, which opens the export in a VS Code
  window.

## Install

### From a released VSIX

Each release tag carries its own built `.vsix`, committed to the repository, so
you can install without building anything:

```bash
git clone https://github.com/Abol1644/vscode-file-exporter.git
cd vscode-file-exporter
git checkout v2.0.0
```

Then in VS Code: **Extensions** (`Ctrl+Shift+X`) → **···** → **Install from VSIX...**
and pick `file-exporter-2.0.0.vsix` from the repository root.

### Build it yourself

```bash
npm install
npx @vscode/vsce package
```

This produces `file-exporter-<version>.vsix` using the version in `package.json`.

**Requires VS Code 1.75 or newer** (for `TreeItemCheckboxState`). No runtime
dependencies — only three devDependencies.

### Upgrading from 1.x

The four 1.x command ids were replaced. See
[CHANGELOG.md](CHANGELOG.md) for the full mapping. Nothing in the default
configuration referenced them; only custom keybindings need updating.

## Develop

| Command | What it does |
| --- | --- |
| `npm install` | Install devDependencies |
| `npm run compile` | Type-check and emit to `out/` |
| `npm run watch` | Recompile on change (default build task for `F5`) |
| `npx @vscode/vsce package` | Build `file-exporter-<version>.vsix` |

Press `F5` for an Extension Development Host with the extension loaded.

## Architecture

```
src/
├── extension.ts                   Entrypoint: activate/deactivate, command wiring
├── constants.ts                   Ignore lists, limits, concurrency, command ids
├── services/
│   ├── contentClipboardService.ts  Markdown aggregation, size cap, fencing
│   ├── osClipboardService.ts       Native OS file-to-clipboard per platform
│   └── desktopExportService.ts     Timestamped copy to the Desktop
├── providers/
│   └── exporterTreeDataProvider.ts  Sidebar tree, checkboxes, selection state
└── utils/
    ├── osPaths.ts                  Desktop detection, export naming, containment
    └── fileScanner.ts              Bounded parallel recursive walk, filters
```

Notes on the parts that are not obvious:

- **Bounded concurrency.** `mapWithConcurrency` in `utils/fileScanner.ts` runs at
  most `IO_CONCURRENCY` operations in flight while preserving input order. A plain
  `await` inside a `for...of` serialises every read; unbounded `Promise.all`
  exhausts the Windows file-handle table.
- **Containment is a security control.** `isInsideDir` in `utils/osPaths.ts` is
  checked before every write. `asRelativePath()` returns a `../other/file.txt`
  path in a multi-root workspace, which `path.join` would resolve straight out of
  the export folder; with no workspace open it returns an absolute path, and
  `path.join(target, 'C:\\...')` yields a drive letter mid-path that makes `mkdir`
  throw.
- **Node identity is cached** in the tree provider. Returning fresh objects on each
  render makes VS Code lose track of which folders were expanded, so the tree
  collapsed on every checkbox click.
- **Checkbox cascades are async.** Deciding what a folder contains means scanning
  it. `getTreeItem` cannot await, so rendering reads only the cache and a folder
  shows unchecked until its scan lands and the tree redraws; the interaction
  handlers await the scan properly.
- **`manageCheckboxStateManually` is on** so VS Code's own parent/child checkbox
  propagation does not fight the per-file state held here.

## Behaviour notes and limitations

- **Binary filtering is by extension only.** A binary with a text extension, or a
  text file named `.png`, is misclassified in content mode. There is no content
  sniffing.
- **The 2 MB cap is per file, not total.** A thousand 1.9 MB files still produce a
  very large clipboard write. The 20,000-file scan cap is the only other guard.
- **Hidden files are included** (`.env`, `.npmrc`) — they are not in the ignore
  list. Be careful before pasting a selection into a public chat.
- **Unsaved editors are excluded.** Only tabs backed by a file on disk appear; a
  dirty editor shows its last saved content.
- **Non-`file` schemes are dropped** (untitled, virtual, remote). Exports write to
  the local filesystem, so a `vscode-remote://` path would not be copyable anyway.
- **Diff views and notebooks are excluded** from Active Tabs. A diff view spans two
  documents and exposes no single URI.
- **Symlinked directories are walked as directories.** A link pointing at an
  ancestor will be traversed; recursion is depth-capped at 64, so it terminates, but
  files can appear twice under different paths.
- **The Desktop location is not configurable.** It resolves `~/Desktop`, then
  `~/OneDrive/Desktop`, then the home directory.
- **The ignore lists are unconditional constants** in `src/constants.ts`. A project
  that keeps real sources in `build/` will have them skipped. Edit the sets to
  taste.
- **The tree does not watch the filesystem.** Newly created files appear after a
  refresh; use the toolbar's Refresh List button.

## Troubleshooting

**"Nothing to copy."** No files are ticked, no tabs are open, and no Explorer
selection was passed.

**"Could not place files on the system clipboard."** No native tool was found, or
the one present failed. The paths were copied as text instead, and the message
names the failing tool. On Linux, install `xclip` or `wl-clipboard`.

**Pasting files does nothing in Explorer.** Some applications ignore file drops
from the clipboard for security reasons. Copying the paths as text and using them
in a shell is the fallback.

**"No readable text files found."** Everything was filtered as binary, exceeded
2 MB, or failed to read. The message itemises which.

**A file is missing from the export.** It is probably in an ignored folder, over
the size cap, or it failed to read. The notification counts what was actually
written.

**The checkbox on a folder stays unchecked.** Its scan has not finished. It
resolves on the next redraw; if it persists, the folder may be unreadable.

**The right-click menu does not show the commands.** Confirm the extension is
active in this window. They appear under the `File Exporter` group.

## Releases

Each release tag carries its own built `.vsix`, committed to the repository:

| Tag | Artifact |
| --- | --- |
| `v2.0.0` | `file-exporter-2.0.0.vsix` |
| `v1.0.1` | `file-exporter-1.0.1.vsix` |
| `v1.0.0` | none — predates the practice; build it with `vsce package` |

```bash
git checkout v2.0.0
# Extensions → ··· → Install from VSIX... → file-exporter-2.0.0.vsix
```

Only the current version's artifact is kept in the tree, so rebuilding the same
version shows up as a modified file rather than accumulating binaries.
`.vscodeignore` excludes `*.vsix` so an existing artifact is never nested inside a
newly built one.

## License

MIT — see the `LICENSE.txt` file in the repository root.
