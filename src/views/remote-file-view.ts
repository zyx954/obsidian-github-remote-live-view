import { ItemView, WorkspaceLeaf, MarkdownRenderer, Component, Menu, Notice, Modal, TextComponent, TextAreaComponent, ButtonComponent, App, TFile, requestUrl, TAbstractFile, EventRef, ViewStateResult } from "obsidian";
import RemoteLiveViewPlugin from "../main";
import { formatRemotePath, formatRemotePathWithLines, getLineRange, copyTextToClipboard, annotateSourceLines, getReadModeSelectedLines, RemoteResourceReference } from "../utils/reference-utils";
import { openPluginSettings } from "../utils/open-settings";
import { asyncHandler } from "../utils/async-handler";
import * as Diff from "diff";
import { LocalComparisonStatus, compareLocalAndRemote } from "../utils/local-comparison";
import { StoredDraft, draftKey } from "../settings/settings";

export const VIEW_TYPE_GITHUB_REMOTE_FILE = "github-remote-file-view";

/** Branches that need an explicit opt-in before a direct commit is allowed. */
const PROTECTED_BRANCHES = ["main", "master"];

export interface RemoteFileViewState {
  owner: string;
  repo: string;
  branch: string;
  path: string;
  sha: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface RemoteEditBase {
  owner: string;
  repo: string;
  branch: string;
  path: string;
  baseContent: string;
  baseBlobSha: string;
  baseCommitSha?: string;
  loadedAt: number;
}

export interface RemoteEditSession {
  base: RemoteEditBase;
  draftContent: string;
  isDirty: boolean;
  isSubmitting: boolean;
  mode: "reading" | "source" | "edit" | "diff" | "local-diff";
}

export class RemoteFileView extends ItemView {
  plugin: RemoteLiveViewPlugin;
  private state: RemoteFileViewState | null = null;
  public viewMode: "reading" | "source" | "edit" | "diff" | "local-diff" = "reading";
  public content = "";
  public editSession: RemoteEditSession | null = null;
  private component: Component;
  private latestSha = "";
  private loadRequestId = 0;
  public lastCommitTime: string = "";

  public localComparisonStatus: LocalComparisonStatus = "checking";
  public localMappedPath: string | null = null;
  public localContentCache: string | null = null;
  private vaultEventRefs: EventRef[] = [];

  constructor(leaf: WorkspaceLeaf, plugin: RemoteLiveViewPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.component = new Component();
    this.component.load();
    this.viewMode = this.plugin.settings.defaultMode;
  }

  getViewType(): string {
    return VIEW_TYPE_GITHUB_REMOTE_FILE;
  }

  getDisplayText(): string {
    if (this.state) {
      const parts = this.state.path.split("/");
      return parts[parts.length - 1] || "Remote file";
    }
    return "Remote file";
  }

  getIcon(): string {
    return "file-text";
  }

  async setState(rawState: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(rawState, result);
    const state = rawState as (Partial<RemoteFileViewState> & { viewMode?: string }) | null | undefined;
    if (state && state.owner && state.repo && state.branch && state.path) {
      const isSameFile = this.state && 
        this.state.owner === state.owner && 
        this.state.repo === state.repo && 
        this.state.branch === state.branch && 
        this.state.path === state.path;

      this.state = state as RemoteFileViewState;
      this.latestSha = this.state.sha;
      void this.plugin.syncRemoteTreeSelection?.(this.state);

      if (state.viewMode && (state.viewMode === 'reading' || state.viewMode === 'source')) {
        this.viewMode = state.viewMode;
      }

      if (isSameFile) {
        if (this.state.lineStart !== undefined || this.state.lineEnd !== undefined) {
          const lineStart = this.state.lineStart || 1;
          const lineEnd = this.state.lineEnd || lineStart;
          this.scrollToLineRange(lineStart, lineEnd);
          this.state.lineStart = undefined;
          this.state.lineEnd = undefined;
        }
      } else {
        // Let Obsidian activate the leaf immediately. Remote metadata and content
        // continue loading in the background inside the already-visible view.
        void this.loadFileContent();
      }
    }
  }

  getState(): Record<string, unknown> {
    const base = super.getState();
    if (!this.state) return base;
    return {
      ...base,
      owner: this.state.owner,
      repo: this.state.repo,
      branch: this.state.branch,
      path: this.state.path,
      sha: this.state.sha,
      viewMode: this.viewMode,
    };
  }

  async loadFileContent() {
    if (!this.state) return;
    const requestId = ++this.loadRequestId;
    const { owner, repo, branch, path: filePath } = this.state;
    let sha = this.state.sha;

    const container = this.containerEl.children[1];
    container.addClass?.("remote-file-view-content");
    if (this.plugin.settings.preserveScroll) {
      this.pendingScrollTop = container.scrollTop;
    }
    container.empty();
    container.createDiv({ text: "Loading remote file...", cls: "loading-text" });

    try {
      if (!sha) {
        sha = await this.plugin.gitHubClient.getFileSha(owner, repo, branch, filePath);
      }
      if (requestId !== this.loadRequestId) return;

      const content = await this.plugin.gitHubClient.getBlobContent(owner, repo, sha);
      if (requestId !== this.loadRequestId || !this.state) return;

      this.state.sha = sha;
      this.latestSha = sha;
      this.content = content;

      const commitTime = await this.plugin.gitHubClient.getFileLastCommitTime(owner, repo, branch, filePath).catch(() => "");
      this.lastCommitTime = commitTime;

      this.editSession = {
        base: {
          owner,
          repo,
          branch,
          path: filePath,
          baseContent: content,
          baseBlobSha: sha,
          loadedAt: Date.now()
        },
        draftContent: content,
        isDirty: false,
        isSubmitting: false,
        mode: this.viewMode
      };

      void this.checkLocalComparison();
      await this.renderAll();
      await this.maybeRestoreDraft();
    } catch (err) {
      if (requestId !== this.loadRequestId) return;
      console.error(err);
      container.empty();
      const errDiv = container.createDiv({ cls: "error-div" });
      errDiv.createEl("h3", { text: "Failed to load file contents" });
      errDiv.createEl("p", { text: (err as { message?: string }).message || String(err) });
    }
  }

  /**
   * Called by the PollingService when a newer commit has changed this specific file.
   */
  public async promptDiscardChanges(): Promise<boolean> {
    if (!this.editSession) return true;
    return new Promise((resolve) => {
      const modal = new DiscardConfirmModal(this.app, this.editSession!.draftContent, (confirm) => {
        resolve(confirm);
      });
      modal.open();
    });
  }

  /**
   * Called by the PollingService when a newer commit has changed this specific file.
   * Adopts the new SHA and reloads, unless the open edit session holds an
   * uncommitted draft — in that case the draft wins and the caller falls back to
   * the banner flow (`handleFileUpdated`) instead of a silent overwrite.
   * Returns true when the content was actually reloaded.
   */
  public async applyRemoteUpdate(newSha: string): Promise<boolean> {
    if (!this.state) return false;
    if (this.editSession?.isDirty) {
      this.handleFileUpdated(newSha);
      return false;
    }
    this.state.sha = newSha;
    this.latestSha = newSha;
    await this.loadFileContent();
    return true;
  }

  /**
   * Shows the "newer version available" banner. Used when auto-refresh is off
   * and as the fallback when the open session holds an uncommitted draft.
   */
  public handleFileUpdated(newSha: string) {
    if (!this.state) return;
    this.latestSha = newSha;
    
    const banner = this.containerEl.querySelector(".remote-banner-notification");
    if (banner) {
      banner.remove();
    }

    const header = this.containerEl.querySelector(".remote-file-header");
    if (header) {
      const newBanner = this.containerEl.createDiv({ cls: "remote-banner-notification warn" });
      
      if (this.editSession?.isDirty) {
        newBanner.createDiv({ text: "The remote file was updated. Your local draft is kept; resolve the version difference before committing." });
      } else {
        newBanner.createDiv({ text: "A newer version of this file is available on GitHub." });
      }
      
      const actions = newBanner.createDiv({ cls: "remote-banner-actions" });
      
      const refreshBtn = actions.createEl("button", { cls: "remote-banner-btn", text: "Refresh" });
      refreshBtn.addEventListener("click", asyncHandler(async () => {
        if (this.editSession?.isDirty) {
          const discard = await this.promptDiscardChanges();
          if (!discard) return;
        }
        this.state!.sha = this.latestSha;
        await this.loadFileContent();
      }));

      const ignoreBtn = actions.createEl("button", { cls: "remote-banner-btn", text: "Ignore" });
      ignoreBtn.addEventListener("click", () => {
        newBanner.remove();
      });

      // Insert banner below header
      header.insertAdjacentElement("afterend", newBanner);
    }
  }

  /**
   * Called by PollingService to notify that this file has been deleted on remote.
   */
  public handleFileDeleted() {
    const banner = this.containerEl.querySelector(".remote-banner-notification");
    if (banner) {
      banner.remove();
    }

    const header = this.containerEl.querySelector(".remote-file-header");
    if (header) {
      const newBanner = this.containerEl.createDiv({ cls: "remote-banner-notification warn" });
      newBanner.createDiv({ text: "Warning: this file has been deleted from the remote repository." });
      header.insertAdjacentElement("afterend", newBanner);
    }
  }

  private isBinaryFile(path: string): boolean {
    const ext = path.split(".").pop()?.toLowerCase();
    if (!ext) return false;
    const binaryExts = ["png", "jpg", "jpeg", "gif", "pdf", "zip", "tar", "gz", "exe", "dmg", "mp4", "mp3", "wav", "woff", "woff2", "ttf", "eot"];
    return binaryExts.includes(ext);
  }

  private updateHeaderTitleEl(el: HTMLElement) {
    if (!this.state) return;
    if (this.editSession?.isDirty) {
      el.setText(`● Unsaved changes - ${this.state.path}`);
      el.addClass("remote-is-dirty");
    } else {
      el.setText(this.state.path);
      el.removeClass("remote-is-dirty");
    }
  }

  private updateHeaderTitle() {
    const titleEl = this.containerEl.querySelector(".remote-file-path-title") as HTMLElement;
    if (titleEl) {
      this.updateHeaderTitleEl(titleEl);
    }
  }

  public async checkLocalComparison() {
    if (!this.state) return;
    this.localComparisonStatus = "checking";
    this.localMappedPath = null;
    this.localContentCache = null;
    this.updateHeaderTitle(); // refresh UI if needed

    const ref: RemoteResourceReference = {
      owner: this.state.owner,
      repo: this.state.repo,
      branch: this.state.branch,
      path: this.state.path,
      type: "file"
    };

    const localPath = this.plugin.navigationService.resolveRemoteFile(ref);
    if (!localPath) {
      this.localComparisonStatus = "unmapped";
      await this.renderAll();
      return;
    }

    this.localMappedPath = localPath;
    this.localComparisonStatus = await compareLocalAndRemote(this.app, localPath, this.content);
    
    if (this.localComparisonStatus === "same" || this.localComparisonStatus === "different") {
      const file = this.app.vault.getAbstractFileByPath(localPath);
      if (file instanceof TFile) {
        this.localContentCache = await this.app.vault.cachedRead(file);
      }
    }

    await this.renderAll();
  }

  public async renderAll() {
    if (!this.state) return;
    const container = this.containerEl.children[1];
    container.addClass?.("remote-file-view-content");
    container.empty();

    const config = this.plugin.settings.repositories.find(
      r => r.owner === this.state!.owner && r.repo === this.state!.repo
    );
    const isReadWrite = config?.accessMode === "read-write";
    const isBinary = this.isBinaryFile(this.state.path);

    // 1. Header Area
    const header = container.createDiv({ cls: "remote-file-header" });
    
    const row1 = header.createDiv({ cls: "remote-file-meta-row" });
    row1.addClass("remote-is-start-aligned");

    const titleContainer = row1.createDiv({ cls: "remote-file-title-container" });

    const titleEl = titleContainer.createDiv({ cls: "remote-file-path-title" });
    this.updateHeaderTitleEl(titleEl);
    titleEl.addClass("remote-is-hidden"); // Hide path title

    // Add Comparison Badge
    const badgeEl = titleContainer.createDiv({ cls: "local-comparison-badge" });

    let badgeText: string;
    let badgeTone = "muted";

    if (this.localComparisonStatus === "checking") {
      badgeText = "Checking local...";
    } else if (this.localComparisonStatus === "same") {
      badgeText = "Local: same";
      badgeTone = "success";
    } else if (this.localComparisonStatus === "different") {
      badgeText = "Local: modified";
      badgeTone = "error";
    } else if (this.localComparisonStatus === "local-missing") {
      badgeText = "Local: missing";
      badgeTone = "warning";
    } else if (this.localComparisonStatus === "unmapped") {
      badgeText = "Local: unmapped";
    } else if (this.localComparisonStatus === "unsupported") {
      badgeText = "Local: unsupported";
    } else {
      badgeText = "Comparison failed";
      badgeTone = "error";
    }

    badgeEl.setText(badgeText);
    badgeEl.addClass(`is-${badgeTone}`);

    const actions = row1.createDiv({ cls: "remote-file-actions" });

    // Inject our new action buttons
    if (this.localComparisonStatus === "different") {
      const cmpBtn = actions.createEl("button", { text: "Compare with local" });
      cmpBtn.addEventListener("click", () => {
        this.viewMode = "local-diff";
        void this.renderAll();
      });
    }

    if (this.localComparisonStatus === "same" || this.localComparisonStatus === "different") {
      const openLocBtn = actions.createEl("button", { text: "Open local file" });
      openLocBtn.addEventListener("click", () => {
        if (this.localMappedPath) {
          const file = this.app.vault.getAbstractFileByPath(this.localMappedPath);
          if (file instanceof TFile) {
            const leaf = this.app.workspace.getLeaf('tab');
            void leaf.openFile(file);
          }
        }
      });
    }

    if (["same", "different", "local-missing"].includes(this.localComparisonStatus)) {
      const copyLocBtn = actions.createEl("button", { text: "Copy local path" });
      copyLocBtn.addEventListener("click", () => {
        if (this.localMappedPath) {
          void copyTextToClipboard(this.localMappedPath);
          new Notice("Local path copied.");
        }
      });
    }

    if (this.localComparisonStatus === "unmapped") {
      const confMapBtn = actions.createEl("button", { text: "Configure mapping" });
      confMapBtn.addEventListener("click", () => {
        openPluginSettings(this.app, this.plugin.manifest.id, this.plugin.manifest.name);
      });
    }

    if (!isReadWrite) {
      actions.createSpan({ cls: "remote-read-only-label", text: "This repository is read-only" });
    }

    if (this.viewMode === "edit" || this.viewMode === "diff") {
      const editBtn = actions.createEl("button", { text: "Edit" });
      const diffBtn = actions.createEl("button", { text: "Diff" });
      const commitBtn = actions.createEl("button", { text: "Commit" });
      const cancelBtn = actions.createEl("button", { text: "Cancel" });

      if (this.viewMode === "edit") {
        editBtn.addClass("mod-cta");
      } else {
        diffBtn.addClass("mod-cta");
      }

      editBtn.addEventListener("click", asyncHandler(async () => {
        this.viewMode = "edit";
        await this.renderAll();
      }));

      diffBtn.addEventListener("click", asyncHandler(async () => {
        this.viewMode = "diff";
        await this.renderAll();
      }));

      commitBtn.addEventListener("click", () => {
        this.openCommitModal();
      });

      cancelBtn.addEventListener("click", asyncHandler(async () => {
        if (this.editSession?.isDirty) {
          const discard = await this.promptDiscardChanges();
          if (!discard) return;
        }
        if (this.editSession) {
          this.editSession.draftContent = this.editSession.base.baseContent;
          this.editSession.isDirty = false;
        }
        this.viewMode = this.plugin.settings.defaultMode;
        await this.renderAll();
      }));
    } else if (this.viewMode === "local-diff") {
      const cancelCmpBtn = actions.createEl("button", { text: "Close comparison" });
      cancelCmpBtn.addEventListener("click", asyncHandler(async () => {
        this.viewMode = this.plugin.settings.defaultMode;
        await this.renderAll();
      }));
    } else {
      const readBtn = actions.createEl("button", { text: "Reading view" });
      const srcBtn = actions.createEl("button", { text: "Source view" });
      
      if (this.viewMode === "reading") {
        readBtn.addClass("mod-cta");
      } else {
        srcBtn.addClass("mod-cta");
      }

      readBtn.addEventListener("click", asyncHandler(async () => {
        this.viewMode = "reading";
        await this.renderAll();
      }));

      srcBtn.addEventListener("click", asyncHandler(async () => {
        this.viewMode = "source";
        await this.renderAll();
      }));

      if (isReadWrite && !isBinary) {
        const editBtn = actions.createEl("button", { text: "Edit" });
        editBtn.addEventListener("click", asyncHandler(async () => {
          const sizeMB = new TextEncoder().encode(this.content).length / (1024 * 1024);
          const blockMB = this.plugin.settings.largeFileBlock;
          const warnMB = this.plugin.settings.largeFileConfirm;
          if (sizeMB > blockMB) {
            new Notice(`This file is larger than ${blockMB} MB. It can be viewed but not edited.`);
            return;
          } else if (sizeMB > warnMB) {
            new Notice(`Warning: this file is larger than ${warnMB} MB. Remote editing may be slow.`);
          }

          this.viewMode = "edit";
          if (this.editSession) {
            this.editSession.mode = "edit";
          }
          await this.renderAll();
        }));
      }
    }

    const refreshBtn = actions.createEl("button", { text: "Refresh" });
    refreshBtn.addEventListener("click", asyncHandler(async () => {
      if (this.editSession?.isDirty) {
        const discard = await this.promptDiscardChanges();
        if (!discard) return;
      }
      try {
        const latestSha = await this.plugin.gitHubClient.getFileSha(
          this.state!.owner,
          this.state!.repo,
          this.state!.branch,
          this.state!.path
        );
        this.state!.sha = latestSha;
        this.latestSha = latestSha;
      } catch (err) {
        console.error("Failed to fetch latest file SHA on manual refresh:", err);
      }
      await this.loadFileContent();
    }));

    const ghBtn = actions.createEl("button", { text: "Open on GitHub" });
    ghBtn.addEventListener("click", () => {
      const url = `https://github.com/${this.state!.owner}/${this.state!.repo}/blob/${this.state!.branch}/${this.state!.path}`;
      window.open(url, "_blank");
    });

    const row2 = header.createDiv({ cls: "remote-file-meta-row" });
    const timeStr = this.lastCommitTime ? ` | Modified: ${new Date(this.lastCommitTime).toLocaleString()}` : "";
    row2.createDiv({ 
      cls: "remote-file-commit-info", 
      text: `Repository: ${this.state.owner}/${this.state.repo} | Branch: ${this.state.branch} | SHA: ${this.state.sha.substring(0, 7)}${timeStr}` 
    });

    // 2. Content Area
    const contentWrapper = container.createDiv({ cls: "remote-file-content-container" });

    // Context Menu
    contentWrapper.addEventListener("contextmenu", (e) => {
      if (!this.state) return;
      
      e.preventDefault();
      e.stopPropagation();

      const menu = new Menu();
      
      menu.addItem((item) =>
        item
          .setTitle("Copy remote path")
          .setIcon("copy")
          .onClick(async () => {
            if (!this.state) return;
            const ref: RemoteResourceReference = {
              owner: this.state.owner,
              repo: this.state.repo,
              branch: this.state.branch,
              path: this.state.path,
              type: "file"
            };
            const text = formatRemotePath(ref);
            try {
              await copyTextToClipboard(text);
              new Notice("Remote path copied.");
            } catch {
              new Notice("Copy failed.");
            }
          })
      );

      menu.addItem((item) =>
        item
          .setTitle("Copy remote path with line range")
          .setIcon("copy")
          .onClick(async () => {
            if (!this.state) return;
            const ref: RemoteResourceReference = {
              owner: this.state.owner,
              repo: this.state.repo,
              branch: this.state.branch,
              path: this.state.path,
              type: "file"
            };

            if (this.viewMode === "source") {
              const textarea = contentWrapper.querySelector(".remote-raw-textarea") as HTMLTextAreaElement;
              if (!textarea || !this.content) {
                new Notice("No line range is available to copy for this file.");
                return;
              }

              const selectionStart = textarea.selectionStart;
              const selectionEnd = textarea.selectionEnd;
              const { startLine, endLine } = getLineRange(this.content, selectionStart, selectionEnd);

              const text = formatRemotePathWithLines(ref, startLine, endLine);
              try {
                await copyTextToClipboard(text);
                new Notice(`Remote path with line range copied: #L${startLine}${startLine !== endLine ? `-L${endLine}` : ""}`);
              } catch {
                new Notice("Copy failed.");
              }
            } else {
              const lines = getReadModeSelectedLines(contentWrapper, e.target as HTMLElement, this.content);
              if (lines) {
                const text = formatRemotePathWithLines(ref, lines.startLine, lines.endLine);
                try {
                  await copyTextToClipboard(text);
                  new Notice(`Remote path with line range copied: #L${lines.startLine}${lines.startLine !== lines.endLine ? `-L${lines.endLine}` : ""}`);
                } catch {
                  new Notice("Copy failed.");
                }
              } else {
                const text = formatRemotePath(ref);
                try {
                  await copyTextToClipboard(text);
                  new Notice("Could not determine source lines. Copied the file path instead.");
                } catch {
                  new Notice("Copy failed.");
                }
              }
            }
          })
      );

      if (isReadWrite && !isBinary) {
        if (this.viewMode !== "edit" && this.viewMode !== "diff") {
          menu.addItem((item) =>
            item
              .setTitle("Edit remote file")
              .setIcon("pencil")
              .onClick(async () => {
                const sizeMB = new TextEncoder().encode(this.content).length / (1024 * 1024);
                const blockMB = this.plugin.settings.largeFileBlock;
                if (sizeMB > blockMB) {
                  new Notice(`This file is larger than ${blockMB} MB. It can be viewed but not edited.`);
                  return;
                }
                this.viewMode = "edit";
                await this.renderAll();
              })
          );
        }

        if (this.editSession?.isDirty) {
          menu.addItem((item) =>
            item
              .setTitle("View changes")
              .setIcon("diff")
              .onClick(async () => {
                this.viewMode = "diff";
                await this.renderAll();
              })
          );

          menu.addItem((item) =>
            item
              .setTitle("Commit changes")
              .setIcon("git-commit")
              .onClick(() => {
                this.openCommitModal();
              })
          );

          menu.addItem((item) =>
            item
              .setTitle("Discard changes")
              .setIcon("trash")
              .onClick(async () => {
                const discard = await this.promptDiscardChanges();
                if (!discard) return;
                if (this.editSession) {
                  this.editSession.draftContent = this.editSession.base.baseContent;
                  this.editSession.isDirty = false;
                }
                this.viewMode = this.plugin.settings.defaultMode;
                await this.renderAll();
              })
          );
        }
      }

      menu.showAtPosition({ x: e.clientX, y: e.clientY });
    });

    if (this.viewMode === "source") {
      const textarea = contentWrapper.createEl("textarea", { cls: "remote-raw-textarea" });
      textarea.value = this.content;
      textarea.readOnly = true;
    } else if (this.viewMode === "edit") {
      const textarea = contentWrapper.createEl("textarea", { cls: "remote-raw-textarea" });
      textarea.value = this.editSession?.draftContent || this.content;
      textarea.placeholder = "Start editing the remote file...";
      textarea.addEventListener("input", () => {
        if (this.editSession) {
          this.editSession.draftContent = textarea.value;
          const wasDirty = this.editSession.isDirty;
          this.editSession.isDirty = (textarea.value !== this.editSession.base.baseContent);
          if (wasDirty !== this.editSession.isDirty) {
            this.updateHeaderTitle();
          }
        }
      });
    } else if (this.viewMode === "diff") {
      const diffContainer = contentWrapper.createDiv({ cls: "remote-file-diff-view" });
      this.renderDiffView(diffContainer);
    } else if (this.viewMode === "local-diff") {
      const diffContainer = contentWrapper.createDiv({ cls: "remote-file-diff-view" });
      this.renderLocalDiffView(diffContainer);
    } else {
      // Reading View
      const ext = this.state.path.split(".").pop()?.toLowerCase();
      if (ext === "md") {
        const renderEl = contentWrapper.createDiv({ cls: "markdown-preview-view" });
        await MarkdownRenderer.renderMarkdown(this.content, renderEl, this.state.path, this.component);
        
        this.resolveRelativeLinks(renderEl);
        if (this.plugin.settings.resolveImages) {
          this.resolveRelativeImages(renderEl);
        }
        annotateSourceLines(this.content, renderEl);
      } else {
        const codeEl = contentWrapper.createEl("pre", { cls: "remote-plain-text" });
        codeEl.setText(this.content);
      }
    }

    // Restore the viewport captured before the reload; an explicit line-range
    // navigation below still wins over it.
    if (this.pendingScrollTop !== null) {
      container.scrollTop = this.pendingScrollTop;
      this.pendingScrollTop = null;
    }

    if (this.state && (this.state.lineStart !== undefined || this.state.lineEnd !== undefined)) {
      const lineStart = this.state.lineStart || 1;
      const lineEnd = this.state.lineEnd || lineStart;
      this.scrollToLineRange(lineStart, lineEnd);
      this.state.lineStart = undefined;
      this.state.lineEnd = undefined;
    }

    this.app.workspace.getLeavesOfType("github-remote-outline-view").forEach((leaf) => {
      const outlineView = leaf.view as unknown as {
        updateOutline: (fileView?: RemoteFileView) => void;
      };
      outlineView.updateOutline?.(this);
    });
  }

  public scrollToLineRange(lineStart: number, lineEnd: number) {
    if (this.viewMode === "source" || this.viewMode === "edit") {
      const textarea = this.containerEl.querySelector(".remote-raw-textarea") as HTMLTextAreaElement;
      if (textarea && this.content) {
        const lines = this.content.split(/\r?\n/);
        let startCharIndex = 0;
        for (let i = 0; i < Math.min(lineStart - 1, lines.length); i++) {
          startCharIndex += lines[i].length + 1; // +1 for newline character
        }
        let endCharIndex = startCharIndex;
        for (let i = Math.min(lineStart - 1, lines.length); i < Math.min(lineEnd, lines.length); i++) {
          endCharIndex += lines[i].length + 1;
        }
        if (endCharIndex > startCharIndex) {
          endCharIndex -= 1; // remove trailing newline
        }

        textarea.focus();
        textarea.setSelectionRange(startCharIndex, endCharIndex);

        // Scroll selection into viewport
        const lineHeight = 18;
        textarea.scrollTop = Math.max(0, (lineStart - 5) * lineHeight);
      }
    } else if (this.viewMode === "reading") {
      let headingIndex = -1;
      const lines = (this.content || "").split(/\r?\n/);
      let inCodeBlock = false;
      let count = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.trim().startsWith("```")) {
          inCodeBlock = !inCodeBlock;
          continue;
        }
        if (!inCodeBlock && line.match(/^(#{1,6})\s+(.*)$/)) {
          if (i + 1 === lineStart) { // lineStart is 1-indexed
            headingIndex = count;
            break;
          }
          count++;
        }
      }

      let targetEl: HTMLElement | null = null;

      if (headingIndex !== -1) {
        const headings = this.containerEl.querySelectorAll(".markdown-preview-view h1, .markdown-preview-view h2, .markdown-preview-view h3, .markdown-preview-view h4, .markdown-preview-view h5, .markdown-preview-view h6");
        if (headingIndex < headings.length) {
          targetEl = headings[headingIndex] as HTMLElement;
        }
      }

      if (targetEl) {
        targetEl.scrollIntoView({ block: "start", behavior: "smooth" });

        // Dynamic temporary highlight transitions
        targetEl.addClass("remote-line-flash", "is-flashing");

        window.setTimeout(() => {
          if (targetEl) {
            targetEl.removeClass("is-flashing");
            window.setTimeout(() => {
              if (targetEl) {
                targetEl.removeClass("remote-line-flash");
              }
            }, 300);
          }
        }, 2000);
      }
    }
  }

  private resolveRelativeLinks(parentEl: HTMLElement) {
    if (!this.state) return;
    const links = parentEl.querySelectorAll("a.internal-link, a:not(.internal-link)");
    links.forEach((el: Element) => {
      const link = el as HTMLAnchorElement;
      const href = link.getAttribute("href");
      if (!href) return;

      // Only handle relative file links
      if (href.startsWith("http://") || href.startsWith("https://") || href.startsWith("obsidian://")) {
        return;
      }

      link.addEventListener("click", asyncHandler(async (e) => {
        e.preventDefault();
        e.stopPropagation();

        if (!this.state) return;

        // Resolve path relative to current file path
        const resolvedPath = this.resolveRelativePath(this.state.path, href);
        
        // Find this file SHA in the repository via Contents API since we don't have a full tree loaded
        try {
          link.addClass("remote-is-resolving");
          const headers: Record<string, string> = {
            "Accept": "application/vnd.github.v3+json",
            "User-Agent": "Obsidian-GitHub-Remote-Live-View",
          };
          const token = this.app.secretStorage ? this.app.secretStorage.getSecret("github-remote-live-view-token") : "";
          if (token) {
            headers["Authorization"] = `Bearer ${token.trim()}`;
          }

          const response = await requestUrl({
            url: `https://api.github.com/repos/${this.state.owner}/${this.state.repo}/contents/${resolvedPath}?ref=${this.state.branch}`,
            headers,
            throw: false
          });

          if (response.status >= 200 && response.status < 300) {
            const data = response.json as { sha?: string } | null | undefined;
            if (data && data.sha) {
              void this.plugin.openRemoteFile(
                this.state.owner,
                this.state.repo,
                this.state.branch,
                resolvedPath,
                data.sha
              );
            }
          } else {
            console.error("Failed to resolve link path:", response.status);
          }
        } catch (err) {
          console.error("Error resolving path:", err);
        } finally {
          link.removeClass("remote-is-resolving");
        }
      }));
    });
  }

  private resolveRelativeImages(parentEl: HTMLElement) {
    if (!this.state) return;
    const imgs = parentEl.querySelectorAll("img");
    imgs.forEach(asyncHandler(async (el: Element) => {
      const img = el as HTMLImageElement;
      const src = img.getAttribute("src");
      if (!src) return;

      // Only process relative image paths
      if (src.startsWith("http://") || src.startsWith("https://") || src.startsWith("data:")) {
        return;
      }

      const resolvedPath = this.resolveRelativePath(this.state!.path, src);
      const ext = resolvedPath.split(".").pop()?.toLowerCase();
      const mimeType = ext === "png" ? "image/png" : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "application/octet-stream";

      try {
        // First get metadata (SHA) for the image file
        const token = this.app.secretStorage ? this.app.secretStorage.getSecret("github-remote-live-view-token") : "";
        const headers: Record<string, string> = {
          "Accept": "application/vnd.github.v3+json",
          "User-Agent": "Obsidian-GitHub-Remote-Live-View",
        };
        if (token) {
          headers["Authorization"] = `Bearer ${token.trim()}`;
        }

        const response = await requestUrl({
          url: `https://api.github.com/repos/${this.state!.owner}/${this.state!.repo}/contents/${resolvedPath}?ref=${this.state!.branch}`,
          headers,
          throw: false
        });

        if (response.status >= 200 && response.status < 300) {
          const data = response.json as { sha?: string } | null | undefined;
          if (data && data.sha) {
            // Now fetch actual content base64 using Blobs API
            const base64Content = await this.plugin.gitHubClient.getBlobContent(
              this.state!.owner,
              this.state!.repo,
              data.sha
            );
            // Replace with data URI
            img.src = `data:${mimeType};base64,${base64Content}`;
          }
        }
      } catch (err) {
        console.error("Failed to load image:", resolvedPath, err);
      }
    }));
  }

  private resolveRelativePath(currentPath: string, relativePath: string): string {
    const currentParts = currentPath.split("/");
    currentParts.pop(); // Remove file name to get directory

    // If relative path is absolute (starts with /)
    if (relativePath.startsWith("/")) {
      return relativePath.substring(1);
    }

    const relParts = relativePath.split("/");
    for (const part of relParts) {
      if (part === "." || part === "") {
        continue;
      } else if (part === "..") {
        currentParts.pop();
      } else {
        currentParts.push(part);
      }
    }
    return currentParts.join("/");
  }

  async onOpen() {
    window.addEventListener("beforeunload", this.handleBeforeUnload);
    const handler = (file: TAbstractFile) => this.onVaultModify(file);
    this.vaultEventRefs = [
      this.app.vault.on("modify", handler),
      this.app.vault.on("rename", handler),
      this.app.vault.on("delete", handler),
    ];
  }

  async onClose() {
    this.loadRequestId++;
    window.removeEventListener("beforeunload", this.handleBeforeUnload);
    for (const ref of this.vaultEventRefs) {
      this.app.vault.offref(ref);
    }
    this.vaultEventRefs = [];
    this.component.unload();
    await this.persistDraftIfDirty();
  }

  /**
   * `ItemView.onClose` is async but cannot veto a tab close, so a confirm dialog
   * here would fire after the tab is already gone. Instead the draft is handed to
   * the plugin and offered back the next time this remote file is opened.
   */
  private async persistDraftIfDirty() {
    const session = this.editSession;
    if (!session?.isDirty) return;
    await this.plugin.saveDraft({
      owner: session.base.owner,
      repo: session.base.repo,
      branch: session.base.branch,
      path: session.base.path,
      baseBlobSha: session.base.baseBlobSha,
      baseContent: session.base.baseContent,
      draftContent: session.draftContent,
      savedAt: Date.now()
    });
  }

  /**
   * Offers back a draft that was persisted when a previous tab was closed.
   */
  private async maybeRestoreDraft() {
    if (!this.state || !this.editSession) return;
    const { owner, repo, branch, path } = this.state;
    const key = draftKey(owner, repo, branch, path);
    const draft = this.plugin.settings.drafts[key];
    if (!draft) return;

    // Nothing was actually changed in that draft — drop it silently.
    if (draft.draftContent === this.editSession.base.baseContent) {
      await this.plugin.deleteDraft(owner, repo, branch, path);
      return;
    }

    const restore = await new Promise<boolean>((resolve) => {
      new RestoreDraftModal(this.app, draft, resolve).open();
    });
    await this.plugin.deleteDraft(owner, repo, branch, path);
    if (!restore || !this.editSession) return;

    this.editSession.draftContent = draft.draftContent;
    this.editSession.isDirty = draft.draftContent !== this.editSession.base.baseContent;
    this.editSession.mode = "edit";
    this.viewMode = "edit";
    new Notice("Restored the unsaved draft from the previous session.");
    await this.renderAll();
  }

  private debounceTimer: number | null = null;
  private pendingScrollTop: number | null = null;
  private onVaultModify(file: TAbstractFile) {
    if (this.localMappedPath && file instanceof TFile && file.path === this.localMappedPath) {
      if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
      this.debounceTimer = window.setTimeout(() => {
        void this.checkLocalComparison();
      }, 500);
    }
  }

  private handleBeforeUnload = (e: BeforeUnloadEvent) => {
    if (this.editSession?.isDirty) {
      e.preventDefault();
      const message = "You have unsaved remote edit changes. Are you sure you want to exit?";
      e.returnValue = message;
      return message;
    }
  };

  private renderDiffView(container: HTMLElement) {
    if (!this.editSession) return;
    const oldContent = this.editSession.base.baseContent;
    const newContent = this.editSession.draftContent;

    const summary = container.createDiv({ cls: "remote-diff-summary" });
    summary.createSpan({ text: `Base SHA: ${this.editSession.base.baseBlobSha.substring(0, 7)} | ` });
    summary.createSpan({ text: `Branch: ${this.editSession.base.branch} | ` });
    summary.createSpan({ text: `Path: ${this.editSession.base.path}` });

    const diff = Diff.diffLines(oldContent, newContent);
    const pre = container.createEl("pre", { cls: "remote-diff-pre" });

    let addedLines = 0;
    let removedLines = 0;

    diff.forEach((part) => {
      const isAdded = part.added;
      const isRemoved = part.removed;
      const lineCls = isAdded ? "is-added" : isRemoved ? "is-removed" : "is-unchanged";
      const prefix = isAdded ? "+" : isRemoved ? "-" : " ";
      
      const lines = part.value.split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
      }
      
      lines.forEach((line) => {
        if (isAdded) addedLines++;
        if (isRemoved) removedLines++;

        const lineEl = pre.createDiv({ cls: `remote-diff-line ${lineCls}` });
        lineEl.setText(`${prefix} ${line}`);
      });
    });

    const stats = summary.createDiv({ cls: "remote-diff-stats" });
    stats.setText(`+${addedLines} additions, -${removedLines} deletions`);
  }

  private renderLocalDiffView(container: HTMLElement) {
    const oldContent = this.localContentCache || "";
    const newContent = this.content;

    const summary = container.createDiv({ cls: "remote-diff-summary" });
    summary.createSpan({ text: `Local (BASE): ${this.localMappedPath} | ` });
    summary.createSpan({ text: `Remote (NEW): ${this.state!.path}` });

    const diff = Diff.diffLines(oldContent, newContent);
    const pre = container.createEl("pre", { cls: "remote-diff-pre" });

    let addedLines = 0;
    let removedLines = 0;

    diff.forEach((part) => {
      const isAdded = part.added;
      const isRemoved = part.removed;
      const lineCls = isAdded ? "is-added" : isRemoved ? "is-removed" : "is-unchanged";
      const prefix = isAdded ? "+" : isRemoved ? "-" : " ";
      
      const lines = part.value.split(/\r?\n/);
      if (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
      }
      
      lines.forEach((line) => {
        if (isAdded) addedLines++;
        if (isRemoved) removedLines++;

        const lineEl = pre.createDiv({ cls: `remote-diff-line ${lineCls}` });
        lineEl.setText(`${prefix} ${line}`);
      });
    });

    const stats = summary.createDiv({ cls: "remote-diff-stats" });
    stats.setText(`+${addedLines} additions, -${removedLines} deletions`);
  }

  public openCommitModal() {
    if (!this.editSession || !this.state) return;
    const modal = new CommitConfirmModal(this.app, this.state, asyncHandler(async (title, extDesc) => {
      this.editSession!.isSubmitting = true;
      new Notice("Committing to GitHub...");

      try {
        const owner = this.state!.owner;
        const repo = this.state!.repo;
        const branch = this.state!.branch;
        const path = this.state!.path;
        
        // 1. Concurrency Check
        const latestRemoteSha = await this.plugin.gitHubClient.getFileSha(owner, repo, branch, path);
        const baseBlobSha = this.editSession!.base.baseBlobSha;

        if (latestRemoteSha !== baseBlobSha) {
          new Notice("Conflict detected: the remote version has changed.");
          let latestRemoteContent = "";
          try {
            latestRemoteContent = await this.plugin.gitHubClient.getBlobContent(owner, repo, latestRemoteSha);
          } catch (e) {
            console.error("Failed to load latest remote content:", e);
          }

          this.openConflictModal(latestRemoteSha, latestRemoteContent);
          return;
        }

        // 2. Commit Update
        const fullMessage = extDesc ? `${title}\n\n${extDesc}` : title;
        const result = await this.plugin.gitHubClient.updateFile(
          owner,
          repo,
          branch,
          path,
          this.editSession!.draftContent,
          fullMessage,
          baseBlobSha
        );

        // 3. Success
        new Notice(`Remote commit created: ${result.commitSha.substring(0, 7)}`);
        
        this.content = this.editSession!.draftContent;
        this.editSession!.base.baseContent = this.content;
        this.editSession!.base.baseBlobSha = result.blobSha;
        this.editSession!.base.baseCommitSha = result.commitSha;
        this.editSession!.isDirty = false;
        
        this.state!.sha = result.blobSha;
        this.latestSha = result.blobSha;

        void this.plugin.pollingService.triggerRefresh();

        this.viewMode = this.plugin.settings.defaultMode;
        await this.renderAll();

      } catch (err) {
        console.error("Commit failed:", err);
        const status = (err as { status?: number }).status;
        this.handleCommitError(status, err);
      } finally {
        if (this.editSession) {
          this.editSession.isSubmitting = false;
        }
      }
    }));
    modal.open();
  }

  private openConflictModal(latestRemoteSha: string, latestRemoteContent: string) {
    if (!this.editSession || !this.state) return;
    
    const baseContent = this.editSession.base.baseContent;
    const draftContent = this.editSession.draftContent;

    const modal = new ConflictConfirmModal(
      this.app,
      baseContent,
      draftContent,
      latestRemoteContent,
      latestRemoteSha,
      asyncHandler(async (action) => {
        if (action === "reload") {
          this.state!.sha = latestRemoteSha;
          await this.loadFileContent();
        } else if (action === "keep") {
          new Notice("Your draft is kept. Choose how to continue.");
        }
      })
    );
    modal.open();
  }

  private handleCommitError(status: number | undefined, err: unknown) {
    if (status === 401) {
      new Notice("Commit failed: the token is invalid, expired or not saved. (401 Unauthorized)");
    } else if (status === 403) {
      new Notice("Commit failed: missing Contents write permission, rate limited, or blocked by branch protection. (403 Forbidden)");
    } else if (status === 404) {
      new Notice("Commit failed: the branch or file path does not exist, or the token lacks access. (404 Not Found)");
    } else if (status === 409) {
      new Notice("Commit failed: branch conflict or the remote SHA changed. (409 Conflict)");
    } else if (status === 422) {
      new Notice("Commit failed: the commit was rejected by validation or branch protection rules. (422 Validation Failed)");
    } else {
      new Notice(`Commit failed: ${(err as { message?: string }).message || String(err)}`);
    }
  }
}

class RestoreDraftModal extends Modal {
  private draft: StoredDraft;
  private onResolve: (restore: boolean) => void;
  private resolved = false;

  constructor(app: App, draft: StoredDraft, onResolve: (restore: boolean) => void) {
    super(app);
    this.draft = draft;
    this.onResolve = onResolve;
  }

  private resolve(restore: boolean) {
    if (this.resolved) return;
    this.resolved = true;
    this.onResolve(restore);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Unsaved draft found" });

    const desc = contentEl.createEl("p");
    desc.setText(
      `This remote file had uncommitted changes when it was last closed: ${this.draft.path}@${this.draft.branch} (saved ${new Date(this.draft.savedAt).toLocaleString()}).`
    );

    const stats = contentEl.createDiv({ cls: "remote-modal-stats" });
    stats.createDiv({ text: `Draft length: ${this.draft.draftContent.length} characters` });
    stats.createDiv({ text: `Base SHA at the time: ${this.draft.baseBlobSha.substring(0, 7)}` });

    const buttonContainer = contentEl.createDiv({ cls: "remote-modal-buttons" });

    new ButtonComponent(buttonContainer)
      .setButtonText("Copy draft")
      .onClick(async () => {
        await copyTextToClipboard(this.draft.draftContent);
        new Notice("Draft copied to clipboard.");
      });

    new ButtonComponent(buttonContainer)
      .setButtonText("Discard")
      .setWarning()
      .onClick(() => {
        this.close();
        this.resolve(false);
      });

    new ButtonComponent(buttonContainer)
      .setButtonText("Restore")
      .setCta()
      .onClick(() => {
        this.close();
        this.resolve(true);
      });
  }

  onClose() {
    this.contentEl.empty();
    // Escape / backdrop click must not leave the caller awaiting forever.
    this.resolve(false);
  }
}

class DiscardConfirmModal extends Modal {
  private onSubmit: (confirm: boolean) => void;
  private draftContent: string;

  constructor(app: App, draftContent: string, onSubmit: (confirm: boolean) => void) {
    super(app);
    this.draftContent = draftContent;
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Discard unsaved changes?" });
    contentEl.createEl("p", { 
      text: "You have unsaved changes. Discarding them will lose your edits." 
    });

    const buttonContainer = contentEl.createDiv({ cls: "remote-modal-buttons has-top-margin" });

    new ButtonComponent(buttonContainer)
      .setButtonText("Copy draft")
      .onClick(async () => {
        await copyTextToClipboard(this.draftContent);
        new Notice("Draft copied to clipboard.");
      });

    new ButtonComponent(buttonContainer)
      .setButtonText("Keep editing")
      .onClick(() => {
        this.close();
        this.onSubmit(false);
      });

    new ButtonComponent(buttonContainer)
      .setButtonText("Discard changes")
      .setWarning()
      .onClick(() => {
        this.close();
        this.onSubmit(true);
      });
  }
}

class CommitConfirmModal extends Modal {
  private state: RemoteFileViewState;
  private onSubmit: (title: string, description: string) => void;

  constructor(app: App, state: RemoteFileViewState, onSubmit: (title: string, description: string) => void) {
    super(app);
    this.state = state;
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Commit changes to GitHub" });

    const meta = contentEl.createDiv({ cls: "remote-commit-meta" });
    meta.createDiv({ text: `Repository: ${this.state.owner}/${this.state.repo}` });
    meta.createDiv({ text: `Branch: ${this.state.branch}` });
    meta.createDiv({ text: `Path: ${this.state.path}` });
    meta.createDiv({ text: `Base blob SHA: ${this.state.sha.substring(0, 7)}` });

    contentEl.createEl("label", { cls: "remote-commit-label", text: "Commit message (title) *" });
    const titleContainer = contentEl.createDiv({ cls: "remote-commit-field" });
    const titleInput = new TextComponent(titleContainer);
    titleInput.inputEl.addClass("remote-commit-input");
    titleInput.setValue(`docs: update ${this.state.path.split("/").pop()}`);
    titleInput.setPlaceholder("Summary of your change (e.g. docs: update README)");

    contentEl.createEl("label", { cls: "remote-commit-label", text: "Extended description (optional)" });
    const descContainer = contentEl.createDiv({ cls: "remote-commit-field is-last" });
    const descInput = new TextAreaComponent(descContainer);
    descInput.inputEl.addClass("remote-commit-input");
    descInput.inputEl.rows = 4;
    descInput.setPlaceholder("Add an optional extended description...");

    const dest = contentEl.createDiv({ cls: "remote-commit-target" });
    dest.setText(`Target: ${this.state.owner}/${this.state.repo}@${this.state.branch}`);

    const isProtectedBranch = PROTECTED_BRANCHES.includes(this.state.branch.toLowerCase());

    let commitButton: ButtonComponent | null = null;
    if (isProtectedBranch) {
      const guard = contentEl.createEl("label", { cls: "remote-commit-guard" });

      const guardCheck = guard.createEl("input", { type: "checkbox" });
      guard.createSpan({
        text: `I understand this pushes directly to ${this.state.branch}`
      });

      guardCheck.addEventListener("change", () => {
        commitButton?.setDisabled(!guardCheck.checked);
      });
    }

    const buttonContainer = contentEl.createDiv({ cls: "remote-modal-buttons" });

    new ButtonComponent(buttonContainer)
      .setButtonText("Cancel")
      .onClick(() => {
        this.close();
      });

    commitButton = new ButtonComponent(buttonContainer)
      .setButtonText("Commit changes")
      .setCta()
      .onClick(() => {
        const title = titleInput.getValue().trim();
        if (!title) {
          new Notice("Commit message is required.");
          return;
        }
        this.close();
        this.onSubmit(title, descInput.getValue().trim());
      });

    if (isProtectedBranch) {
      commitButton.setDisabled(true);
    }
  }
}

class ConflictConfirmModal extends Modal {
  private baseContent: string;
  private oursContent: string;
  private theirsContent: string;
  private theirsSha: string;
  private onResolve: (action: "reload" | "keep") => void;

  constructor(
    app: App,
    baseContent: string,
    oursContent: string,
    theirsContent: string,
    theirsSha: string,
    onResolve: (action: "reload" | "keep") => void
  ) {
    super(app);
    this.baseContent = baseContent;
    this.oursContent = oursContent;
    this.theirsContent = theirsContent;
    this.theirsSha = theirsSha;
    this.onResolve = onResolve;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Version conflict: commit blocked" });
    
    const desc = contentEl.createEl("p");
    desc.setText("The remote file changed while you were editing. The commit was stopped to avoid overwriting it.");
    
    const stats = contentEl.createDiv({ cls: "remote-modal-stats" });
    stats.createDiv({ text: `BASE (version you opened): ${this.baseContent.length} characters` });
    stats.createDiv({ text: `OURS (your local draft): ${this.oursContent.length} characters` });
    stats.createDiv({ text: `THEIRS (latest remote version): ${this.theirsContent.length} characters (SHA: ${this.theirsSha.substring(0, 7)})` });

    const copyContainer = contentEl.createDiv({ cls: "remote-modal-copy-buttons" });
    
    new ButtonComponent(copyContainer)
      .setButtonText("Copy my draft (OURS)")
      .onClick(async () => {
        await copyTextToClipboard(this.oursContent);
        new Notice("Local draft (OURS) copied to clipboard.");
      });

    new ButtonComponent(copyContainer)
      .setButtonText("Copy latest remote (THEIRS)")
      .onClick(async () => {
        await copyTextToClipboard(this.theirsContent);
        new Notice("Latest remote (THEIRS) copied to clipboard.");
      });

    const buttonContainer = contentEl.createDiv({ cls: "remote-modal-buttons" });

    new ButtonComponent(buttonContainer)
      .setButtonText("Keep my draft")
      .onClick(() => {
        this.close();
        this.onResolve("keep");
      });

    new ButtonComponent(buttonContainer)
      .setButtonText("Discard and pull latest")
      .setWarning()
      .onClick(() => {
        this.close();
        this.onResolve("reload");
      });
  }
}
