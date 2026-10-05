import * as vscode from 'vscode';

import { Commands, SIDEBAR_VIEW_ID } from './constants';
import {
  copyContentToClipboard,
  describeSkips
} from './services/contentClipboardService';
import { describeBackend, copyUrisToOsClipboard } from './services/osClipboardService';
import { describeExportSkips, exportToDesktop } from './services/desktopExportService';
import { resolveTargetFiles } from './utils/fileScanner';
import { ExporterNode, ExporterTreeDataProvider } from './providers/exporterTreeDataProvider';

/**
 * Files chosen for an action.
 *
 * The same three commands are reachable from the sidebar toolbar, the Explorer
 * context menu and the editor tab context menu, so the source of the files differs
 * per invocation site:
 *
 *  - Sidebar toolbar: the ticked items in the tree.
 *  - Explorer context menu: the Explorer selection. VS Code passes the clicked
 *    item as the first argument and the whole multi-selection as the second.
 *  - Editor tab context menu: the open editor tabs.
 */
async function resolveTargets(
  provider: ExporterTreeDataProvider,
  clicked?: vscode.Uri,
  selected?: vscode.Uri[]
): Promise<vscode.Uri[]> {
  // Editor tab right-click passes no URIs at all.
  if (!clicked && (!selected || selected.length === 0)) {
    const checked = provider.getCheckedUris();
    if (checked.length > 0) {
      return checked;
    }
    return provider.getOpenTabUris();
  }

  const explicit = selected && selected.length > 0 ? selected : clicked ? [clicked] : [];
  return resolveTargetFiles(explicit);
}

/** A user-facing error that should not surface as a raw stack trace. */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function activate(context: vscode.ExtensionContext) {
  const provider = new ExporterTreeDataProvider();

  const treeView = vscode.window.createTreeView(SIDEBAR_VIEW_ID, {
    treeDataProvider: provider,
    // Selection is tracked per file in the provider, so VS Code's own
    // parent/child propagation would fight it. Taking it over means ticking a
    // folder expands to every file beneath it regardless of whether the children
    // have been fetched yet.
    manageCheckboxStateManually: true
  });

  context.subscriptions.push(treeView, provider);

  // Keep the Active Tabs branch in step with the editor.
  context.subscriptions.push(
    vscode.window.tabGroups.onDidChangeTabs(() => {
      provider.refreshOpenTabs();
    })
  );

  // A created or removed workspace folder changes the Workspace Explorer branch.
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      provider.refreshOpenTabs();
    })
  );

  context.subscriptions.push(
    treeView.onDidChangeCheckboxState((event) => {
      // TreeCheckboxChangeEvent exposes a flat [item, newState] tuple list rather
      // than separate checked/unchecked collections.
      const checked: ExporterNode[] = [];
      const unchecked: ExporterNode[] = [];
      for (const [node, state] of event.items) {
        if (!isExporterNode(node)) {
          continue;
        }
        if (state === vscode.TreeItemCheckboxState.Checked) {
          checked.push(node);
        } else {
          unchecked.push(node);
        }
      }
      provider.applyCheckboxChanges(checked, unchecked).catch((error: unknown) => {
        void vscode.window.showErrorMessage(`Selection failed: ${describeError(error)}`);
      });
    })
  );

  // Seed the branch with whatever is already open at activation time.
  provider.refreshOpenTabs();

  // -- Copy file contents to the clipboard as Markdown -------------------
  context.subscriptions.push(
    vscode.commands.registerCommand(Commands.copyContent, async (clicked?: vscode.Uri, selected?: vscode.Uri[]) => {
      try {
        const targets = await resolveTargets(provider, clicked, selected);
        if (targets.length === 0) {
          void vscode.window.showInformationMessage(
            'Nothing to copy. Tick files in the File Exporter view, open some tabs, or select files in the Explorer.'
          );
          return;
        }

        const result = await copyContentToClipboard(targets);
        if (!result || result.copied === 0) {
          const detail = result ? describeSkips(result) : '';
          void vscode.window.showWarningMessage(
            `No readable text files found${detail ? detail : '.'}`
          );
          return;
        }

        void vscode.window.showInformationMessage(
          `Copied ${result.copied} file(s) to the clipboard as Markdown${describeSkips(result)}`
        );
      } catch (error) {
        void vscode.window.showErrorMessage(`Copy failed: ${describeError(error)}`);
      }
    })
  );

  // -- Copy the files themselves to the OS clipboard ----------------------
  context.subscriptions.push(
    vscode.commands.registerCommand(Commands.copyFiles, async (clicked?: vscode.Uri, selected?: vscode.Uri[]) => {
      try {
        const targets = await resolveTargets(provider, clicked, selected);
        if (targets.length === 0) {
          void vscode.window.showInformationMessage('Nothing to copy. Tick files or select them in the Explorer.');
          return;
        }

        const outcome = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Copying files to the system clipboard...',
            cancellable: false
          },
          async () => copyUrisToOsClipboard(targets)
        );

        if (outcome.native) {
          void vscode.window.showInformationMessage(
            `Copied ${targets.length} file(s) via ${describeBackend(outcome.backend)}. Paste into Explorer or Finder.`
          );
        } else {
          const choice = await vscode.window.showWarningMessage(
            `Could not place files on the system clipboard, so their paths were copied instead. ${outcome.detail}`,
            'Copy paths again'
          );
          if (choice === 'Copy paths again') {
            await vscode.env.clipboard.writeText(targets.map((uri) => uri.fsPath).join('\n'));
          }
        }
      } catch (error) {
        void vscode.window.showErrorMessage(`Copy failed: ${describeError(error)}`);
      }
    })
  );

  // -- Export to the Desktop ---------------------------------------------
  context.subscriptions.push(
    vscode.commands.registerCommand(Commands.exportToDesktop, async (clicked?: vscode.Uri, selected?: vscode.Uri[]) => {
      try {
        const targets = await resolveTargets(provider, clicked, selected);
        if (targets.length === 0) {
          void vscode.window.showInformationMessage('Nothing to export. Tick files or select them in the Explorer.');
          return;
        }

        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Exporting to the Desktop...',
            cancellable: false
          },
          async (progress) => {
            progress.report({ message: `${targets.length} item(s)` });
            return exportToDesktop(targets);
          }
        );

        if (result.copied === 0) {
          void vscode.window.showWarningMessage(`Nothing was written${describeExportSkips(result)}`);
          return;
        }

        const choice = await vscode.window.showInformationMessage(
          `Exported ${result.copied} file(s) to ${result.folder}${describeExportSkips(result)}`,
          'Open Folder'
        );
        if (choice === 'Open Folder') {
          // env.openExternal() on a directory hands off to Explorer/Finder and
          // loses the editor context, so open a VS Code window instead.
          await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(result.folder));
        }
      } catch (error) {
        void vscode.window.showErrorMessage(`Export failed: ${describeError(error)}`);
      }
    })
  );

  // -- View toolbar actions ----------------------------------------------
  context.subscriptions.push(
    vscode.commands.registerCommand(Commands.refreshList, () => {
      provider.refreshOpenTabs();
      void vscode.window.showInformationMessage('File Exporter list refreshed.');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(Commands.toggleSelectAll, async () => {
      // Toggling means "select everything unless everything is already ticked".
      // Counting what the tree can reach is async, because a collapsed folder has
      // not been scanned yet.
      const everything = [
        ...provider.getOpenTabUris(),
        ...(vscode.workspace.workspaceFolders ?? []).flatMap((folder) =>
          vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*'))
        )
      ];
      const allSelected = everything.length > 0 && provider.getCheckedCount() >= everything.length;
      await provider.setAllChecked(!allSelected);
      void vscode.window.showInformationMessage(
        allSelected ? 'Cleared the selection.' : 'Selected every file in the list.'
      );
    })
  );

  // Exposed for tests and for the smoke harness.
  (context as vscode.ExtensionContext & { fileExporterProvider?: ExporterTreeDataProvider }).fileExporterProvider =
    provider;
}

/** Type guard used by the checkbox handler and the tests. */
export function isExporterNode(value: unknown): value is ExporterNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ExporterNode).id === 'string' &&
    typeof (value as ExporterNode).kind === 'string'
  );
}

export function deactivate() {
  // Everything is registered on context.subscriptions and disposed by VS Code.
}
