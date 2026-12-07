import { Plugin, Notice, TFile, MarkdownView } from "obsidian";
import { RemoteLiveViewSettings, DEFAULT_SETTINGS, StoredDraft, DRAFT_LIMIT, draftKey } from "./settings/settings";
import { RemoteLiveViewSettingTab } from "./settings/settings-tab";
import { GitHubClient } from "./github/github-client";
import { PollingService } from "./services/polling-service";
import { RemoteNavigationService } from "./services/navigation-service";
import { VIEW_TYPE_GITHUB_REMOTE_TREE, RepositoryTreeView } from "./views/repository-tree-view";
import { VIEW_TYPE_GITHUB_REMOTE_FILE, RemoteFileView, RemoteFileViewState } from "./views/remote-file-view";
import { VIEW_TYPE_GITHUB_REMOTE_OUTLINE, RemoteOutlineView } from "./views/remote-outline-view";
import { formatRemotePath, formatRemotePathWithLines, getLineRange, copyTextToClipboard, getReadModeSelectedLines, RemoteResourceReference } from "./utils/reference-utils";

export default class RemoteLiveViewPlugin extends Plugin {
  settings!: RemoteLiveViewSettings;
  gitHubClient!: GitHubClient;
  pollingService!: PollingService;
  navigationService!: RemoteNavigationService;

  async onload() {
    await this.loadSettings();

    this.gitHubClient = new GitHubClient(this.app);
    this.pollingService = new PollingService(this.app, this);
    this.navigationService = new RemoteNavigationService(this.app, this);

    // Register View creators
    this.registerView(
      VIEW_TYPE_GITHUB_REMOTE_TREE,
      (leaf) => new RepositoryTreeView(leaf, this)
    );

    this.registerView(
      VIEW_TYPE_GITHUB_REMOTE_FILE,
      (leaf) => new RemoteFileView(leaf, this)
    );

    this.registerView(
      VIEW_TYPE_GITHUB_REMOTE_OUTLINE,
      (leaf) => new RemoteOutlineView(leaf, this)
    );

    // Add settings tab
    this.addSettingTab(new RemoteLiveViewSettingTab(this.app, this));


    // Ribbon icon: toggle local/remote view
    this.addRibbonIcon("globe", "Toggle local and remote view", async () => {
      const remoteView = this.app.workspace.getActiveViewOfType(RemoteFileView);
      if (remoteView && remoteView.getState()) {
        const state = remoteView.getState() as unknown as RemoteFileViewState;
        const ref: RemoteResourceReference = {
          owner: state.owner, repo: state.repo, branch: state.branch, path: state.path, type: "file"
        };
        const localPath = this.navigationService.resolveRemoteFile(ref);
        if (!localPath) {
          new Notice("No local path mapping is configured for this remote file.");
          return;
        }

        let lineStart: number | undefined;
        let lineEnd: number | undefined;

        if (remoteView.viewMode === "source") {
          const textarea = remoteView.containerEl.querySelector(".remote-raw-textarea") as HTMLTextAreaElement;
          if (textarea && remoteView.content) {
            const { startLine, endLine } = getLineRange(remoteView.content, textarea.selectionStart, textarea.selectionEnd);
            lineStart = startLine; lineEnd = endLine;
          }
        } else {
           const contentWrapper = remoteView.containerEl.querySelector(".remote-file-content-container") as HTMLElement;
           if (contentWrapper) {
               const lines = getReadModeSelectedLines(contentWrapper, undefined, remoteView.content);
               if (lines) { lineStart = lines.startLine; lineEnd = lines.endLine; }
           }
        }
        await this.navigationService.navigateRemoteFile(ref, { lineStart, lineEnd });
        return;
      }

      const file = this.app.workspace.getActiveFile();
      if (!file) {
        new Notice("No file is open.");
        return;
      }

      const ref = this.navigationService.resolveLocalFile(file);
      if (!ref) {
        new Notice("No remote path mapping is configured for the current file.");
        return;
      }

      let lineStart: number | undefined;
      let lineEnd: number | undefined;

      const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (mdView && mdView.editor) {
        const editor = mdView.editor;
        if (editor.somethingSelected()) {
          lineStart = editor.getCursor("from").line + 1;
          lineEnd = editor.getCursor("to").line + 1;
        } else {
          lineStart = editor.getCursor().line + 1;
          lineEnd = lineStart;
        }
      }

      await this.navigationService.navigateLocalFile(file, { lineStart, lineEnd });
    });

    // Register commands
    this.addCommand({
      id: "open-github-remote-explorer",
      name: "Open remote repository explorer",
      callback: () => this.activateTreeView(),
    });

    this.addCommand({
      id: "open-github-remote-outline",
      name: "Open remote outline",
      callback: () => this.activateOutlineView(),
    });

    this.addCommand({
      id: "clear-github-cache",
      name: "Clear remote cache",
      callback: () => {
        this.gitHubClient.clearCache();
        const treeViews = this.app.workspace.getLeavesOfType(VIEW_TYPE_GITHUB_REMOTE_TREE);
        treeViews.forEach((leaf) => {
          void (leaf.view as RepositoryTreeView).loadAllRepositories();
        });
      },
    });

    this.addCommand({
      id: "search-remote-files",
      name: "Search remote files",
      callback: () => {
        const treeViews = this.app.workspace.getLeavesOfType(VIEW_TYPE_GITHUB_REMOTE_TREE);
        if (treeViews.length > 0) {
          void this.activateTreeView();
          (treeViews[0].view as RepositoryTreeView).focusSearch();
        }
      },
    });

    this.addCommand({
      id: "collapse-all-remote-folders",
      name: "Collapse all remote folders",
      callback: () => {
        const treeViews = this.app.workspace.getLeavesOfType(VIEW_TYPE_GITHUB_REMOTE_TREE);
        treeViews.forEach((leaf) => {
          (leaf.view as RepositoryTreeView).collapseAllFolders();
        });
      },
    });

    this.addCommand({
      id: "copy-remote-path",
      name: "Copy remote path",
      checkCallback: (checking: boolean) => {
        const fileView = this.app.workspace.getActiveViewOfType(RemoteFileView);
        if (fileView && fileView.getState()) {
          if (!checking) {
            const state = fileView.getState() as unknown as RemoteFileViewState;
            const ref: RemoteResourceReference = {
              owner: state.owner,
              repo: state.repo,
              branch: state.branch,
              path: state.path,
              type: "file"
            };
            const text = formatRemotePath(ref);
            void copyTextToClipboard(text).then(() => {
              new Notice("Remote path copied.");
            });
          }
          return true;
        }

        const treeView = this.app.workspace.getActiveViewOfType(RepositoryTreeView);
        if (treeView && treeView.lastSelectedNode) {
          if (!checking) {
            const repoConfig = treeView.getSelectedRepoConfig();
            if (repoConfig) {
              const ref: RemoteResourceReference = {
                owner: repoConfig.owner,
                repo: repoConfig.repo,
                branch: repoConfig.branch,
                path: treeView.lastSelectedNode.path,
                type: treeView.lastSelectedNode.type === "tree" ? "folder" : "file"
              };
              const text = formatRemotePath(ref);
              void copyTextToClipboard(text).then(() => {
                new Notice("Remote path copied.");
              });
            }
          }
          return true;
        }

        return false;
      }
    });

    this.addCommand({
      id: "copy-remote-path-with-line-range",
      name: "Copy remote path with line range",
      checkCallback: (checking: boolean) => {
        const fileView = this.app.workspace.getActiveViewOfType(RemoteFileView);
        if (fileView && fileView.getState()) {
          if (!checking) {
            const state = fileView.getState() as unknown as RemoteFileViewState;
            const ref: RemoteResourceReference = {
              owner: state.owner,
              repo: state.repo,
              branch: state.branch,
              path: state.path,
              type: "file"
            };

            const isSourceMode = fileView.viewMode === "source";
            if (isSourceMode) {
              const textarea = fileView.containerEl.querySelector(".remote-raw-textarea") as HTMLTextAreaElement;
              if (!textarea || !fileView.content) {
                new Notice("No line range is available to copy for this file.");
                return;
              }
              const selectionStart = textarea.selectionStart;
              const selectionEnd = textarea.selectionEnd;
              const { startLine, endLine } = getLineRange(fileView.content, selectionStart, selectionEnd);

              const text = formatRemotePathWithLines(ref, startLine, endLine);
              void copyTextToClipboard(text).then(() => {
                new Notice(`Remote path with line range copied: #L${startLine}${startLine !== endLine ? `-L${endLine}` : ""}`);
              });
            } else {
              // Read Mode
              const contentWrapper = fileView.containerEl.querySelector(".remote-file-content-container") as HTMLElement;
              const lines = getReadModeSelectedLines(contentWrapper, undefined, fileView.content);
              if (lines) {
                const text = formatRemotePathWithLines(ref, lines.startLine, lines.endLine);
                void copyTextToClipboard(text).then(() => {
                  new Notice(`Remote path with line range copied: #L${lines.startLine}${lines.startLine !== lines.endLine ? `-L${lines.endLine}` : ""}`);
                });
              } else {
                const text = formatRemotePath(ref);
                void copyTextToClipboard(text).then(() => {
                  new Notice("Could not determine source lines. Copied the file path instead.");
                });
              }
            }
          }
          return true;
        }
        return false;
      }
    });

    // Edit current remote file
    this.addCommand({
      id: "edit-current-remote-file",
      name: "Edit current remote file",
      checkCallback: (checking: boolean) => {
        const fileView = this.app.workspace.getActiveViewOfType(RemoteFileView);
        if (fileView && fileView.getState()) {
          const state = fileView.getState() as unknown as RemoteFileViewState;
          const config = this.settings.repositories.find(
            r => r.owner === state.owner && r.repo === state.repo
          );
          const isReadWrite = config?.accessMode === "read-write";
          
          const ext = state.path.split(".").pop()?.toLowerCase();
          const binaryExts = ["png", "jpg", "jpeg", "gif", "pdf", "zip", "tar", "gz", "exe", "dmg", "mp4", "mp3", "wav", "woff", "woff2", "ttf", "eot"];
          const isBinary = ext ? binaryExts.includes(ext) : false;

          if (isReadWrite && !isBinary && fileView.viewMode !== "edit") {
            if (!checking) {
              fileView.viewMode = "edit";
              void fileView.renderAll();
            }
            return true;
          }
        }
        return false;
      }
    });

    // Show remote file diff
    this.addCommand({
      id: "show-remote-file-diff",
      name: "Show remote file changes",
      checkCallback: (checking: boolean) => {
        const fileView = this.app.workspace.getActiveViewOfType(RemoteFileView);
        if (fileView && fileView.editSession?.isDirty && fileView.viewMode !== "diff") {
          if (!checking) {
            fileView.viewMode = "diff";
            void fileView.renderAll();
          }
          return true;
        }
        return false;
      }
    });

    // Commit remote file changes
    this.addCommand({
      id: "commit-remote-file-changes",
      name: "Commit remote file changes",
      checkCallback: (checking: boolean) => {
        const fileView = this.app.workspace.getActiveViewOfType(RemoteFileView);
        if (fileView && fileView.editSession?.isDirty) {
          if (!checking) {
            fileView.openCommitModal();
          }
          return true;
        }
        return false;
      }
    });

    // Cancel remote file editing
    this.addCommand({
      id: "cancel-remote-file-editing",
      name: "Cancel remote file editing",
      checkCallback: (checking: boolean) => {
        const fileView = this.app.workspace.getActiveViewOfType(RemoteFileView);
        if (fileView && (fileView.viewMode === "edit" || fileView.viewMode === "diff")) {
          if (!checking) {
            void (async () => {
              if (fileView.editSession?.isDirty) {
                const discard = await fileView.promptDiscardChanges();
                if (!discard) return;
              }
              if (fileView.editSession) {
                fileView.editSession.draftContent = fileView.editSession.base.baseContent;
                fileView.editSession.isDirty = false;
              }
              fileView.viewMode = this.settings.defaultMode;
              void fileView.renderAll();
            })();
          }
          return true;
        }
        return false;
      }
    });

    // Toggle between the local file and its remote counterpart
    this.addCommand({
      id: "toggle-local-remote-view",
      name: "Toggle between local and remote file",
      checkCallback: (checking: boolean) => {
        // Try Remote to Local first
        const remoteView = this.app.workspace.getActiveViewOfType(RemoteFileView);
        if (remoteView && remoteView.getState()) {
          const state = remoteView.getState() as unknown as RemoteFileViewState;
          const ref: RemoteResourceReference = {
            owner: state.owner, repo: state.repo, branch: state.branch, path: state.path, type: "file"
          };
          const localPath = this.navigationService.resolveRemoteFile(ref);
          if (localPath) {
            if (!checking) {
              let lineStart: number | undefined;
              let lineEnd: number | undefined;

              if (remoteView.viewMode === "source") {
                const textarea = remoteView.containerEl.querySelector(".remote-raw-textarea") as HTMLTextAreaElement;
                if (textarea && remoteView.content) {
                  const { startLine, endLine } = getLineRange(remoteView.content, textarea.selectionStart, textarea.selectionEnd);
                  lineStart = startLine; lineEnd = endLine;
                }
              } else {
                 const contentWrapper = remoteView.containerEl.querySelector(".remote-file-content-container") as HTMLElement;
                 if (contentWrapper) {
                     const lines = getReadModeSelectedLines(contentWrapper, undefined, remoteView.content);
                     if (lines) { lineStart = lines.startLine; lineEnd = lines.endLine; }
                 }
              }
              void this.navigationService.navigateRemoteFile(ref, { lineStart, lineEnd });
            }
            return true;
          }
        }

        // Try Local to Remote
        const file = this.app.workspace.getActiveFile();
        if (file) {
          const ref = this.navigationService.resolveLocalFile(file);
          if (ref) {
            if (!checking) {
              let lineStart: number | undefined;
              let lineEnd: number | undefined;
              
              const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
              if (mdView && mdView.editor) {
                const editor = mdView.editor;
                const hasSelection = editor.somethingSelected();
                if (hasSelection) {
                  lineStart = editor.getCursor("from").line + 1;
                  lineEnd = editor.getCursor("to").line + 1;
                } else {
                  lineStart = editor.getCursor().line + 1;
                  lineEnd = lineStart;
                }
              }
              void this.navigationService.navigateLocalFile(file, { lineStart, lineEnd });
            }
            return true;
          }
        }
        
        return false;
      }
    });

    // File Explorer context menu hook
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof TFile) {
          const ref = this.navigationService.resolveLocalFile(file);
          if (ref) {
            menu.addItem((item) => {
              item
                .setTitle("Open matching remote file")
                .setIcon("globe")
                .onClick(() => {
                  void this.navigationService.navigateLocalFile(file);
                });
            });
          }
        }
      })
    );

    // Editor context menu hook
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor, view) => {
        const file = view.file;
        if (file instanceof TFile) {
          const ref = this.navigationService.resolveLocalFile(file);
          if (ref) {
            menu.addItem((item) => {
              item
                .setTitle("Reveal current line in remote file")
                .setIcon("globe")
                .onClick(() => {
                  const hasSelection = editor.somethingSelected();
                  let lineStart: number;
                  let lineEnd: number;
                  if (hasSelection) {
                    lineStart = editor.getCursor("from").line + 1;
                    lineEnd = editor.getCursor("to").line + 1;
                  } else {
                    lineStart = editor.getCursor().line + 1;
                    lineEnd = lineStart;
                  }
                  void this.navigationService.navigateLocalFile(file, { lineStart, lineEnd });
                });
            });
          }
        }
      })
    );

    // No forced activation on startup to prevent overriding default file explorer.
    // Obsidian's workspace manager will naturally reconstruct the registered view if it was left open.
  }

  public async syncRemoteTreeSelection(state: RemoteFileViewState): Promise<void> {
    const treeLeaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_GITHUB_REMOTE_TREE)[0];
    if (!treeLeaf) return;

    const treeView = treeLeaf.view as RepositoryTreeView;
    try {
      await treeView.selectRepositoryAndReveal(
        state.owner,
        state.repo,
        state.branch,
        state.path
      );
    } catch (error) {
      console.error("GitHub Repo Browser: failed to sync tree selection", error);
    }
  }

  onunload() {
    this.pollingService.destroy();
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, (await this.loadData()) as Partial<RemoteLiveViewSettings> | null);
    // Always own a fresh drafts map: DEFAULT_SETTINGS.drafts is a module-level
    // object and must never be mutated through a shared reference.
    this.settings.drafts = Object.assign({}, this.settings.drafts || {});
    // Same for the default arrays, which would otherwise be shared and mutated in place.
    this.settings.repositories = [...(this.settings.repositories || [])];
    this.settings.localMappings = [...(this.settings.localMappings || [])];
    this.settings.filterHidePatterns = [...(this.settings.filterHidePatterns || [])];
    this.settings.filterShowExtensions = [...(this.settings.filterShowExtensions || [])];
  }

  /**
   * Persists an uncommitted draft so closing a tab cannot silently destroy it.
   * Writes straight to data.json (saveSettings would also reload every tree view).
   */
  async saveDraft(draft: StoredDraft) {
    const key = draftKey(draft.owner, draft.repo, draft.branch, draft.path);
    this.settings.drafts[key] = draft;

    const keys = Object.keys(this.settings.drafts);
    if (keys.length > DRAFT_LIMIT) {
      keys
        .sort((a, b) => this.settings.drafts[a].savedAt - this.settings.drafts[b].savedAt)
        .slice(0, keys.length - DRAFT_LIMIT)
        .forEach((stale) => delete this.settings.drafts[stale]);
    }

    await this.saveData(this.settings);
  }

  async deleteDraft(owner: string, repo: string, branch: string, path: string) {
    const key = draftKey(owner, repo, branch, path);
    if (!this.settings.drafts[key]) return;
    delete this.settings.drafts[key];
    await this.saveData(this.settings);
  }

  async clearDrafts() {
    this.settings.drafts = {};
    await this.saveData(this.settings);
  }

  async saveSettings() {
    await this.saveData(this.settings);
    // Refresh the repository list in active tree views
    const treeViews = this.app.workspace.getLeavesOfType(VIEW_TYPE_GITHUB_REMOTE_TREE);
    treeViews.forEach((leaf) => {
      void (leaf.view as RepositoryTreeView).loadAllRepositories();
    });
  }

  public async activateTreeView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_GITHUB_REMOTE_TREE)[0];
    if (!leaf) {
      // Create a dedicated left leaf so the native File Explorer and its
      // search/customizations are never replaced by this plugin view.
      const leftLeaf = workspace.getLeftLeaf(true);
      if (leftLeaf) {
        leaf = leftLeaf;
        await leaf.setViewState({
          type: VIEW_TYPE_GITHUB_REMOTE_TREE,
          active: true
        });
      }
    }
    if (leaf) {
      void workspace.revealLeaf(leaf);
    }
  }

  public async activateOutlineView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_GITHUB_REMOTE_OUTLINE)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        leaf = rightLeaf;
        await leaf.setViewState({
          type: VIEW_TYPE_GITHUB_REMOTE_OUTLINE,
          active: true
        });
      }
    }
    if (leaf) {
      void workspace.revealLeaf(leaf);
    }
  }

  public async openRemoteFile(
    owner: string,
    repo: string,
    branch: string,
    path: string,
    sha: string,
    lineStart?: number,
    lineEnd?: number,
    source: 'user' | 'history-restore' | 'initial-load' = 'user'
  ) {
    const { workspace } = this.app;
    let fileChanged = false;
    
    // Find if file is already open
    const leaves = workspace.getLeavesOfType(VIEW_TYPE_GITHUB_REMOTE_FILE);
    let targetLeaf = leaves.find((leaf) => {
      const view = leaf.view as RemoteFileView;
      const state = view.getState();
      return state && state.owner === owner && state.repo === repo && state.path === path;
    });

    if (!targetLeaf) {
      // Open new tab
      targetLeaf = workspace.getLeaf("tab");
      await targetLeaf.setViewState({
        type: VIEW_TYPE_GITHUB_REMOTE_FILE,
        active: true,
        state: { owner, repo, branch, path, sha, lineStart, lineEnd }
      });
      fileChanged = true;
    } else {
      // Update state to trigger scroll
      const view = targetLeaf.view as RemoteFileView;
      const state = view.getState();
      await targetLeaf.setViewState({
        type: VIEW_TYPE_GITHUB_REMOTE_FILE,
        active: true,
        state: { ...state, lineStart, lineEnd }
      });
    }

    workspace.setActiveLeaf(targetLeaf, { focus: true });

    if (source !== 'history-restore' && fileChanged) {
      const view = targetLeaf.view as RemoteFileView;
      const viewState = view.getState();
      if (viewState && viewState.owner) {
        this.app.workspace.trigger(
          'github-remote-live-view:navigate',
          targetLeaf,
          {
            type: VIEW_TYPE_GITHUB_REMOTE_FILE,
            state: viewState,
          },
          source
        );
      }
    }
  }
}
