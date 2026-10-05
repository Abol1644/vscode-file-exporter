import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { collectFilesUnder, isIgnoredDir } from '../utils/fileScanner';

export type ExporterNodeKind = 'activeGroup' | 'workspaceGroup' | 'folder' | 'file';

/** A node in the exporter tree. */
export interface ExporterNode {
  readonly id: string;
  readonly kind: ExporterNodeKind;
  readonly label: string;
  /** Present on `file` nodes. */
  readonly uri?: vscode.Uri;
  /** Present on `folder`, `file` and group nodes that address a path. */
  readonly fsPath?: string;
  /** Relative path or size hint shown next to the label. */
  readonly description?: string;
}

const ACTIVE_GROUP_ID = 'group:active';
const WORKSPACE_GROUP_ID = 'group:workspace';

function fileId(fsPath: string): string {
  return `file:${fsPath}`;
}

function folderId(fsPath: string): string {
  return `dir:${fsPath}`;
}

/**
 * Builds the tree shown in the File Exporter sidebar.
 *
 * Two branches hang off the root:
 *  - **Active Tabs**, derived from `window.tabGroups`, kept current by the
 *    `onDidChangeTabs` subscription the extension owns.
 *  - **Workspace Explorer**, a lazy view of the workspace folders.
 *
 * Selection state lives in {@link checkedUris}, keyed by absolute path, so it
 * survives collapsing, refreshing and switching branches.
 */
export class ExporterTreeDataProvider implements vscode.TreeDataProvider<ExporterNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<ExporterNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  /** Absolute paths of everything the user has ticked. */
  private readonly checkedUris = new Set<string>();

  /**
   * Node instances are cached and reused so VS Code can match them across
   * refreshes. Handing back fresh objects each time makes expanded folders
   * collapse on every checkbox click.
   */
  private readonly nodeCache = new Map<string, ExporterNode>();

  /** Lazily populated map of directory to the files beneath it. */
  private readonly subtreeCache = new Map<string, string[]>();

  /** Directories whose background scan is still running, mapped to that scan. */
  private readonly pendingSubtrees = new Map<string, Promise<string[]>>();

  private openTabPaths: string[] = [];

  // -- open tabs ---------------------------------------------------------

  /**
   * Re-reads the open editor tabs.
   *
   * Only `TabInputText` and `TabInputCustom` are considered: a diff view spans
   * two documents and exposes no single `uri`, and a notebook is not a file we
   * can copy. Non-`file` schemes (untitled, virtual, remote-custom) are dropped
   * because the export writes to the local filesystem.
   */
  refreshOpenTabs(): void {
    const seen = new Set<string>();
    const paths: string[] = [];

    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input;
        if (
          (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom) &&
          input.uri
        ) {
          if (input.uri.scheme !== 'file') {
            continue;
          }
          if (seen.has(input.uri.fsPath)) {
            continue;
          }
          seen.add(input.uri.fsPath);
          paths.push(input.uri.fsPath);
        }
      }
    }

    this.openTabPaths = paths;
    this.fireRefresh();
  }

  /** Absolute paths of the currently open, copyable files. */
  getOpenTabUris(): vscode.Uri[] {
    return this.openTabPaths.map((fsPath) => vscode.Uri.file(fsPath));
  }

  // -- selection state ---------------------------------------------------

  /** URIs the user has ticked. */
  getCheckedUris(): vscode.Uri[] {
    return [...this.checkedUris].map((fsPath) => vscode.Uri.file(fsPath));
  }

  /** Number of ticked items. */
  getCheckedCount(): number {
    return this.checkedUris.size;
  }

  /**
   * Applies checkbox changes from the tree view.
   *
   * Ticking a folder or a group cascades to every file beneath it, because the
   * user is expressing "export this branch", not "export this one node".
   *
   * Asynchronous because resolving a folder means scanning it, and the subtree
   * cache is cold on first use. Doing this synchronously would silently select
   * nothing at all.
   */
  async applyCheckboxChanges(
    checked: readonly ExporterNode[],
    unchecked: readonly ExporterNode[]
  ): Promise<void> {
    for (const node of checked) {
      for (const target of await this.expandToFiles(node)) {
        this.checkedUris.add(target);
      }
    }
    for (const node of unchecked) {
      for (const target of await this.expandToFiles(node)) {
        this.checkedUris.delete(target);
      }
    }
    this.fireRefresh();
  }

  /** Ticks or unticks everything currently reachable from the tree. */
  async setAllChecked(checked: boolean): Promise<void> {
    if (!checked) {
      this.checkedUris.clear();
      this.fireRefresh();
      return;
    }

    for (const fsPath of this.openTabPaths) {
      this.checkedUris.add(fsPath);
    }
    for (const root of this.workspaceRoots()) {
      for (const filePath of await this.ensureSubtree(root)) {
        this.checkedUris.add(filePath);
      }
    }
    this.fireRefresh();
  }

  /**
   * Expands a node into the concrete files its state should apply to.
   *
   * Group nodes are resolved lazily so the workspace branch is only scanned when
   * the user actually interacts with it.
   */
  private async expandToFiles(node: ExporterNode): Promise<string[]> {
    switch (node.kind) {
      case 'file':
        return node.fsPath ? [node.fsPath] : [];
      case 'folder':
        return node.fsPath ? this.ensureSubtree(node.fsPath) : [];
      case 'activeGroup':
        return [...this.openTabPaths];
      case 'workspaceGroup': {
        const roots = this.workspaceRoots();
        const subtrees = await Promise.all(roots.map((root) => this.ensureSubtree(root)));
        return subtrees.flat();
      }
    }
  }

  // -- selection state for rendering -------------------------------------

  /**
   * Checkbox state for a node.
   *
   * A folder is `Checked` only when every file beneath it is ticked, so the tick
   * box always reflects what the export will actually contain. The file lists
   * come from a cache, so this is cheap after the first render.
   */
  private checkboxStateFor(node: ExporterNode): vscode.TreeItemCheckboxState {
    if (node.kind === 'file') {
      return node.fsPath && this.checkedUris.has(node.fsPath)
        ? vscode.TreeItemCheckboxState.Checked
        : vscode.TreeItemCheckboxState.Unchecked;
    }

    // Synchronous counterpart of expandToFiles(), for getTreeItem(). A cold cache
    // yields an empty list, so the row renders unchecked until the scan lands and
    // the tree is redrawn.
    const files = this.expandToFilesSync(node);
    if (files.length === 0) {
      return vscode.TreeItemCheckboxState.Unchecked;
    }
    const allChecked = files.every((filePath) => this.checkedUris.has(filePath));
    return allChecked
      ? vscode.TreeItemCheckboxState.Checked
      : vscode.TreeItemCheckboxState.Unchecked;
  }

  /**
   * Non-blocking view of {@link expandToFiles} for rendering.
   *
   * Only ever reads the subtree cache; it never starts a scan, so a folder that
   * has never been expanded simply reports Unchecked.
   */
  private expandToFilesSync(node: ExporterNode): string[] {
    switch (node.kind) {
      case 'file':
        return node.fsPath ? [node.fsPath] : [];
      case 'folder':
        return node.fsPath ? this.subtreeCache.get(node.fsPath) ?? [] : [];
      case 'activeGroup':
        return [...this.openTabPaths];
      case 'workspaceGroup':
        return this.workspaceRoots().flatMap((root) => this.subtreeCache.get(root) ?? []);
    }
  }

  // -- TreeDataProvider --------------------------------------------------

  getTreeItem(node: ExporterNode): vscode.TreeItem {
    const collapsible =
      node.kind === 'activeGroup' || node.kind === 'workspaceGroup' || node.kind === 'folder'
        ? node.kind === 'activeGroup'
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None;

    const item = new vscode.TreeItem(node.label, collapsible);

    item.id = node.id;
    item.description = node.description;
    item.contextValue = node.kind;
    item.checkboxState = this.checkboxStateFor(node);

    if (node.kind === 'file' && node.uri) {
      // Lets the active file icon theme decorate the row.
      item.resourceUri = node.uri;
      item.iconPath = new vscode.ThemeIcon('file');
      item.tooltip = node.uri.fsPath;
      item.command = {
        command: 'vscode.open',
        title: 'Open File',
        arguments: [node.uri]
      };
    } else if (node.kind === 'folder') {
      item.iconPath = new vscode.ThemeIcon('folder');
      item.tooltip = node.fsPath;
    } else {
      item.iconPath = new vscode.ThemeIcon(
        node.kind === 'activeGroup' ? 'files' : 'root-folder'
      );
    }

    return item;
  }

  getChildren(element?: ExporterNode): ExporterNode[] {
    if (!element) {
      return this.rootNodes();
    }
    if (element.kind === 'activeGroup') {
      return this.openTabPaths.map((fsPath) => this.fileNode(fsPath));
    }
    if (element.kind === 'workspaceGroup') {
      return this.workspaceRoots().map((root) => this.folderNode(root));
    }
    if (element.kind === 'folder' && element.fsPath) {
      return this.childNodesOfFolder(element.fsPath);
    }
    return [];
  }

  getParent(node: ExporterNode): ExporterNode | undefined {
    if (node.kind === 'file' || node.kind === 'folder') {
      return this.findParent(node);
    }
    return undefined;
  }

  /** Root of the tree. The workspace branch is omitted with no folder open. */
  private rootNodes(): ExporterNode[] {
    const nodes: ExporterNode[] = [
      this.cached({
        id: ACTIVE_GROUP_ID,
        kind: 'activeGroup',
        label: 'Active Tabs',
        description: `${this.openTabPaths.length} open`
      })
    ];

    if (this.workspaceRoots().length > 0) {
      nodes.push(
        this.cached({
          id: WORKSPACE_GROUP_ID,
          kind: 'workspaceGroup',
          label: 'Workspace Explorer',
          description: `${vscode.workspace.workspaceFolders?.length ?? 0} folder(s)`
        })
      );
    }

    return nodes;
  }

  /** Immediate children of a directory, folders first then files. */
  private childNodesOfFolder(dirPath: string): ExporterNode[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return [];
    }

    const directories: string[] = [];
    const files: string[] = [];

    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (!isIgnoredDir(entry.name)) {
          directories.push(full);
        }
      } else if (entry.isFile()) {
        files.push(full);
      }
    }

    directories.sort((a, b) => a.localeCompare(b));
    files.sort((a, b) => a.localeCompare(b));

    return [
      ...directories.map((dir) => this.folderNode(dir)),
      ...files.map((file) => this.fileNode(file))
    ];
  }

  private fileNode(fsPath: string): ExporterNode {
    const uri = vscode.Uri.file(fsPath);
    const folder = path.dirname(fsPath);
    return this.cached({
      id: fileId(fsPath),
      kind: 'file',
      label: path.basename(fsPath),
      uri,
      fsPath,
      description: this.relativeDescription(uri, folder)
    });
  }

  private folderNode(fsPath: string): ExporterNode {
    return this.cached({
      id: folderId(fsPath),
      kind: 'folder',
      label: path.basename(fsPath),
      fsPath,
      description: vscode.workspace.asRelativePath(fsPath, false)
    });
  }

  /** Relative path for a file, or its size when the label alone is ambiguous. */
  private relativeDescription(uri: vscode.Uri, parentDir: string): string | undefined {
    const relative = vscode.workspace.asRelativePath(uri, false);
    if (relative && !relative.startsWith('..')) {
      return relative;
    }
    return path.basename(parentDir);
  }

  /** Reuses a cached node so VS Code can preserve expansion and scroll. */
  private cached(node: ExporterNode): ExporterNode {
    const existing = this.nodeCache.get(node.id);
    if (existing) {
      return existing;
    }
    this.nodeCache.set(node.id, node);
    return node;
  }

  /** Walks up the tree to find a node's parent, for `TreeView.reveal`. */
  private findParent(node: ExporterNode): ExporterNode | undefined {
    if (!node.fsPath) {
      return undefined;
    }
    const roots = this.rootNodes();
    const workspaceGroup = roots.find((root) => root.id === WORKSPACE_GROUP_ID);
    const activeGroup = roots.find((root) => root.id === ACTIVE_GROUP_ID);
    const workspaceRoots = this.workspaceRoots();

    // A workspace root folder hangs directly off the Workspace Explorer group.
    if (workspaceRoots.includes(node.fsPath)) {
      return workspaceGroup;
    }

    // A file open in an editor is shown under Active Tabs. The same file can also
    // appear in the workspace branch; the active branch is the better parent
    // because that is where the user just came from.
    if (node.kind === 'file' && this.openTabPaths.includes(node.fsPath)) {
      return activeGroup;
    }

    let cursor = path.dirname(node.fsPath);
    while (true) {
      if (workspaceRoots.includes(cursor)) {
        return workspaceGroup;
      }
      const parent = cursor;
      cursor = path.dirname(cursor);
      if (cursor === parent) {
        // Reached the filesystem root without meeting a workspace folder, so the
        // node lives outside this tree.
        return undefined;
      }
    }
  }

  private workspaceRoots(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  }

  /**
   * Files beneath `dirPath`, memoised, for synchronous rendering.
   *
   * `getTreeItem` cannot await, so a cold cache returns nothing and schedules the
   * scan; the tree is redrawn when it lands. Interaction paths use
   * {@link ensureSubtree} instead so they are never subject to this race.
   */
  private filesUnder(dirPath: string): string[] {
    const cachedResult = this.subtreeCache.get(dirPath);
    if (cachedResult) {
      return cachedResult;
    }
    if (!this.pendingSubtrees.has(dirPath)) {
      this.pendingSubtrees.set(dirPath, this.scanSubtree(dirPath));
    }
    return [];
  }

  /**
   * Files beneath `dirPath`, awaiting the scan when the cache is cold.
   *
   * Concurrent callers share one in-flight scan rather than each starting their
   * own, which matters because selecting a group fans out across every root.
   */
  private ensureSubtree(dirPath: string): Promise<string[]> {
    const cachedResult = this.subtreeCache.get(dirPath);
    if (cachedResult) {
      return Promise.resolve(cachedResult);
    }
    const inflight = this.pendingSubtrees.get(dirPath);
    if (inflight) {
      return inflight;
    }
    const scan = this.scanSubtree(dirPath);
    this.pendingSubtrees.set(dirPath, scan);
    return scan;
  }

  /** Populates one subtree cache entry, then redraws so the checkbox updates. */
  private async scanSubtree(dirPath: string): Promise<string[]> {
    const budget = { count: 0, truncated: false };
    const unreadable: string[] = [];
    let files: string[] = [];
    try {
      files = await collectFilesUnder(dirPath, budget, unreadable);
    } catch {
      files = [];
    }
    this.subtreeCache.set(dirPath, files);
    this.pendingSubtrees.delete(dirPath);
    this.fireRefresh();
    return files;
  }

  /** Drops caches and asks the view to redraw. */
  refresh(): void {
    this.subtreeCache.clear();
    this.pendingSubtrees.clear();
    this.refreshOpenTabs();
  }

  private fireRefresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
  }
}
