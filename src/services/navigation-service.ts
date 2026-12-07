import { App, TFile, Notice, MarkdownView } from "obsidian";
import RemoteLiveViewPlugin from "../main";
import { VIEW_TYPE_GITHUB_REMOTE_TREE, RepositoryTreeView } from "../views/repository-tree-view";
import { resolveLocalToRemote, resolveRemoteToLocal, RemoteResourceReference } from "../utils/reference-utils";

export interface RemoteFileRef {
  owner: string;
  repo: string;
  branch: string;
  path: string;
}

export interface RemoteNavigationOptions {
  lineStart?: number;
  lineEnd?: number;
  revealInTree?: boolean;
  openFile?: boolean;
  focusExplorer?: boolean;
}

export class RemoteNavigationService {
  private app: App;
  private plugin: RemoteLiveViewPlugin;

  constructor(app: App, plugin: RemoteLiveViewPlugin) {
    this.app = app;
    this.plugin = plugin;
  }

  public resolveLocalFile(file: TFile): RemoteFileRef | null {
    if (!this.plugin.settings.localMappings) return null;
    return resolveLocalToRemote(file.path, this.plugin.settings.localMappings);
  }

  public async navigateLocalFile(file: TFile, options: RemoteNavigationOptions = {}): Promise<void> {
    const ref = this.resolveLocalFile(file);
    if (!ref) {
      new Notice("No remote path mapping is configured for the current file.");
      return;
    }

    // A. Open and activate the remote file leaf before any GitHub request.
    // RemoteFileView resolves the SHA and content after the loading shell is visible.
    if (options.openFile !== false) {
      await this.plugin.openRemoteFile(
        ref.owner,
        ref.repo,
        ref.branch,
        ref.path,
        "",
        options.lineStart,
        options.lineEnd
      );
    }

    // B. Tree reveal is secondary UI work. Never create a Remote Tree here:
    // doing so could replace Obsidian's native File Explorer leaf.
    if (options.focusExplorer === false && options.revealInTree === false) return;

    void (async () => {
      const treeLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_GITHUB_REMOTE_TREE);
      if (treeLeaves.length === 0) return;

      if (options.focusExplorer !== false) {
        void this.app.workspace.revealLeaf(treeLeaves[0]);
      }

      if (options.revealInTree !== false) {
        const treeView = treeLeaves[0].view as RepositoryTreeView;
        const revealedNode = await treeView.selectRepositoryAndReveal(
          ref.owner,
          ref.repo,
          ref.branch,
          ref.path
        );
        if (!revealedNode) {
          new Notice("Remote file opened, but it could not be fully revealed in the repository tree.");
        }
      }
    })().catch((err) => {
      console.error("Remote tree reveal failed during navigation:", err);
    });
  }

  public resolveRemoteFile(ref: RemoteResourceReference): string | null {
    if (!this.plugin.settings.localMappings) return null;
    return resolveRemoteToLocal(ref, this.plugin.settings.localMappings);
  }

  public async navigateRemoteFile(ref: RemoteResourceReference, options: RemoteNavigationOptions = {}): Promise<void> {
    const localPath = this.resolveRemoteFile(ref);
    if (!localPath) {
      new Notice("No local path mapping is configured for this remote file.");
      return;
    }

    const file = this.app.vault.getAbstractFileByPath(localPath);
    if (!file || !(file instanceof TFile)) {
      new Notice(`Local file not found: ${localPath}`);
      return;
    }

    if (options.openFile !== false) {
      const leaf = this.app.workspace.getLeaf('tab');
      await leaf.openFile(file);
      this.app.workspace.setActiveLeaf(leaf, { focus: true });
      
      if (options.focusExplorer !== false) {
        // Uses an internal API; ignore failures if it changes.
        try {
          (this.app as unknown as {
            commands?: { executeCommandById?: (id: string) => boolean };
          }).commands?.executeCommandById?.("file-explorer:reveal-active-file");
        } catch (err) {
          console.error("Failed to reveal file in file explorer:", err);
        }
      }
      
      if (options.lineStart !== undefined) {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (view && view.editor) {
          const lineStart = Math.max(0, options.lineStart - 1);
          const lineEnd = options.lineEnd !== undefined ? Math.max(0, options.lineEnd - 1) : lineStart;
          view.editor.setCursor(lineStart, 0);
          view.editor.setSelection({ line: lineStart, ch: 0 }, { line: lineEnd, ch: view.editor.getLine(lineEnd)?.length || 0 });
          view.editor.scrollIntoView({ from: { line: lineStart, ch: 0 }, to: { line: lineEnd, ch: 0 } }, true);
        }
      }
    }
  }
}
