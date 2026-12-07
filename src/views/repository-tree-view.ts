import { ItemView, WorkspaceLeaf, Menu, Notice, setIcon, debounce } from "obsidian";
import RemoteLiveViewPlugin from "../main";
import { formatRemotePath, copyTextToClipboard, RemoteResourceReference } from "../utils/reference-utils";
import { openPluginSettings } from "../utils/open-settings";
import { asyncHandler } from "../utils/async-handler";
import { RemoteFileView } from "./remote-file-view";
import { RepositoryConfig } from "../settings/settings";
import {
  RemoteTreeNode,
  RemoteTreeSearchMode,
  buildRemoteTreeFromRecursiveEntries,
  collectExpandedRemotePaths,
  collapseRemoteTree,
  normalizeRemoteSearchText,
  remoteNodeContainsMatch,
  remoteNodeNameMatches,
  sortRemoteTree
} from "./repository-tree-model";

export type { RemoteTreeNode } from "./repository-tree-model";

export const VIEW_TYPE_GITHUB_REMOTE_TREE = "github-remote-tree-view";

export interface RepoTreeState {
  config: RepositoryConfig;
  configIndex: number;
  rootNodes: RemoteTreeNode[];
  rootTreeSha: string;
  searchRootNodes: RemoteTreeNode[];
  searchIndexLoaded: boolean;
  searchIndexTreeSha: string;
  searchIndexTruncated: boolean;
  searchIndexError: string;
  searchLoadPromise?: Promise<void>;
  changedFiles: Map<string, "m" | "a" | "d">;
  currentHeadSha: string;
  isCollapsed: boolean;
  isLoaded: boolean;
  isLoading: boolean;
}

/** Simple glob-like matching: supports * wildcard and plain substring */
function matchesPattern(name: string, pattern: string): boolean {
  if (!pattern) return false;
  if (pattern === "*") return true;
  // Convert simple glob to regex
  const regexStr = "^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$";
  try {
    return new RegExp(regexStr, "i").test(name);
  } catch {
    return name.toLowerCase().includes(pattern.toLowerCase());
  }
}

export class RepositoryTreeView extends ItemView {
  plugin: RemoteLiveViewPlugin;
  public lastSelectedNode: RemoteTreeNode | null = null;
  private selectedPath = "";
  private selectedRepoKey = "";
  private selectedRepoIndex = -1; // For backward compat with context menu

  // Multi-repo state
  private repoStates: RepoTreeState[] = [];

  // Search & filter
  private searchQuery = "";
  private searchMode: RemoteTreeSearchMode = "name";
  private searchGeneration = 0;
  private isSearchIndexLoading = false;
  private searchLimitNoticeShown = false;
  private searchInputEl: HTMLInputElement | null = null;
  private searchModeBtnEl: HTMLButtonElement | null = null;

  // DOM refs
  private toolbarEl: HTMLElement | null = null;
  private recentChangesEl: HTMLElement | null = null;
  private treeAreaEl: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: RemoteLiveViewPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string { return VIEW_TYPE_GITHUB_REMOTE_TREE; }
  getDisplayText(): string { return "GitHub remote"; }
  getIcon(): string { return "globe"; }

  getSelectedRepoConfig(): RepositoryConfig | null {
    if (this.selectedRepoIndex >= 0) {
      return this.plugin.settings.repositories[this.selectedRepoIndex] || null;
    }
    return null;
  }

  async onOpen(): Promise<void> {
    this.renderLayout();
    await this.loadAllRepositories();
  }

  async onClose(): Promise<void> { /* cleanup */ }

  // ────── Layout ──────

  private renderLayout() {
    const container = this.containerEl.children[1];
    container.empty();
    container.addClass("nav-files-container");

    const wrapper = container.createDiv({ cls: "remote-tree-container" });

    // Toolbar: Search + Filter
    this.toolbarEl = wrapper.createDiv({ cls: "remote-tree-toolbar" });
    this.renderToolbar(this.toolbarEl);

    // Recent Changes panel
    this.recentChangesEl = wrapper.createDiv({ cls: "remote-recent-changes" });

    // Tree area (scrollable)
    this.treeAreaEl = wrapper.createDiv({
      cls: "remote-tree-area",
      attr: { role: "tree", "aria-label": "GitHub remote repositories" }
    });
  }

  private renderToolbar(el: HTMLElement) {
    el.empty();
    const searchWrap = el.createDiv({ cls: "remote-search-wrap" });

    // Search input
    this.searchInputEl = searchWrap.createEl("input", {
      cls: "remote-search-input",
      attr: { type: "text", placeholder: "Search files and folders...", spellcheck: "false" }
    });

    const debouncedSearch = debounce(() => {
      void this.applySearch(this.searchInputEl?.value || "");
    }, 200, true);

    this.searchInputEl.addEventListener("input", debouncedSearch);
    this.searchInputEl.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        this.searchInputEl!.value = "";
        void this.applySearch("");
        this.searchInputEl!.blur();
      }
    });

    // Search mode toggle, aligned with the compact File Explorer search control.
    this.searchModeBtnEl = searchWrap.createEl("button", {
      cls: "remote-search-mode-toggle",
      attr: { type: "button" }
    });
    this.searchModeBtnEl.addEventListener("click", () => {
      if (this.isSearchIndexLoading) return;
      this.searchMode = this.searchMode === "name" ? "folder-scope" : "name";
      this.updateSearchModeButton();
      this.renderAllTrees();
    });
    this.updateSearchModeButton();

    // Clear button (shown when there is input)
    const clearBtn = searchWrap.createEl("button", {
      cls: "remote-search-clear",
      attr: { type: "button", "aria-label": "Clear remote search" }
    });
    clearBtn.addClass("remote-is-hidden");
    setIcon(clearBtn, "x");
    clearBtn.addEventListener("click", () => {
      if (this.searchInputEl) this.searchInputEl.value = "";
      clearBtn.addClass("remote-is-hidden");
      void this.applySearch("");
      this.searchInputEl?.focus();
    });

    this.searchInputEl.addEventListener("input", () => {
      clearBtn.toggleClass("remote-is-hidden", !this.searchInputEl?.value);
    });

    // Filter toggle
    const filterBtn = el.createEl("button", {
      cls: "remote-toolbar-btn",
      attr: { type: "button", "aria-label": "Filter settings" }
    });
    setIcon(filterBtn, "filter");
    filterBtn.addEventListener("click", (e) => {
      this.showFilterMenu(e);
    });

    // Collapse folders without hiding repository roots.
    const collapseBtn = el.createEl("button", {
      cls: "remote-toolbar-btn",
      attr: { type: "button", "aria-label": "Collapse all remote folders" }
    });
    setIcon(collapseBtn, "chevrons-up");
    collapseBtn.addEventListener("click", () => this.collapseAllFolders());

    // Refresh all button
    const refreshBtn = el.createEl("button", {
      cls: "remote-toolbar-btn",
      attr: { type: "button", "aria-label": "Refresh all repositories" }
    });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.addEventListener("click", asyncHandler(async () => {
      this.plugin.gitHubClient.clearCache();
      await this.loadAllRepositories();
    }));
  }

  private updateSearchModeButton() {
    if (!this.searchModeBtnEl) return;

    this.searchModeBtnEl.empty();
    if (this.isSearchIndexLoading) {
      setIcon(this.searchModeBtnEl, "loader-circle");
      this.searchModeBtnEl.addClass("is-loading");
      this.searchModeBtnEl.title = "Indexing remote repositories...";
      this.searchModeBtnEl.setAttribute("aria-label", "Indexing remote repositories");
      return;
    }

    this.searchModeBtnEl.removeClass("is-loading");
    const isNameMode = this.searchMode === "name";
    setIcon(this.searchModeBtnEl, isNameMode ? "type" : "folder");
    this.searchModeBtnEl.title = isNameMode
      ? "Mode: name match (click for folder scope)"
      : "Mode: folder scope (click for name match)";
    this.searchModeBtnEl.setAttribute("aria-label", this.searchModeBtnEl.title);
  }

  private async applySearch(value: string) {
    const generation = ++this.searchGeneration;
    this.searchQuery = normalizeRemoteSearchText(value);

    if (!this.searchQuery) {
      this.isSearchIndexLoading = false;
      this.updateSearchModeButton();
      this.renderAllTrees();
      return;
    }

    this.isSearchIndexLoading = true;
    this.updateSearchModeButton();

    const results = await Promise.allSettled(
      this.repoStates.map((state) => this.ensureRepoSearchIndex(state))
    );

    if (generation !== this.searchGeneration) return;

    this.isSearchIndexLoading = false;
    this.updateSearchModeButton();

    const failedCount = results.filter((result) => result.status === "rejected").length;
    if (failedCount > 0) {
      new Notice(`Failed to load the full search index for ${failedCount} remote repositories. Results may be incomplete.`);
    }

    const truncatedRepos = this.repoStates.filter((state) => state.searchIndexTruncated);
    if (truncatedRepos.length > 0 && !this.searchLimitNoticeShown) {
      this.searchLimitNoticeShown = true;
      new Notice("Some repositories exceed the GitHub recursive tree limit. Search results may be incomplete.");
    }

    this.renderAllTrees();
  }

  private async ensureRepoSearchIndex(rs: RepoTreeState): Promise<void> {
    while (true) {
      if (rs.searchIndexLoaded && rs.searchIndexTreeSha === rs.rootTreeSha) return;
      if (!rs.rootTreeSha) {
        throw new Error(`Missing root tree SHA for ${rs.config.owner}/${rs.config.repo}`);
      }

      if (rs.searchLoadPromise) {
        await rs.searchLoadPromise;
        continue;
      }

      const requestedTreeSha = rs.rootTreeSha;
      let loadPromise: Promise<void> = Promise.resolve();
      loadPromise = (async () => {
        try {
          const recursiveTree = await this.plugin.gitHubClient.getTreeRecursive(
            rs.config.owner,
            rs.config.repo,
            requestedTreeSha
          );

          // A concurrent refresh may have moved the repository to a newer tree.
          if (rs.rootTreeSha !== requestedTreeSha) return;

          const expandedPaths = collectExpandedRemotePaths(rs.rootNodes);
          rs.searchRootNodes = buildRemoteTreeFromRecursiveEntries(
            recursiveTree.entries,
            expandedPaths
          );
          rs.searchIndexTreeSha = requestedTreeSha;
          rs.searchIndexTruncated = recursiveTree.truncated;
          rs.searchIndexError = "";
          rs.searchIndexLoaded = true;
        } catch (error) {
          if (rs.rootTreeSha !== requestedTreeSha) return;
          rs.searchIndexTreeSha = requestedTreeSha;
          rs.searchIndexError = error instanceof Error ? error.message : String(error);
          rs.searchRootNodes = rs.rootNodes;
          rs.searchIndexLoaded = true;
          throw error;
        } finally {
          if (rs.searchLoadPromise === loadPromise) {
            rs.searchLoadPromise = undefined;
          }
        }
      })();

      rs.searchLoadPromise = loadPromise;
      await loadPromise;
    }
  }

  public collapseAllFolders() {
    for (const state of this.repoStates) {
      collapseRemoteTree(state.rootNodes);
      collapseRemoteTree(state.searchRootNodes);
      state.isCollapsed = false;
    }
    this.renderAllTrees();
  }

  private showFilterMenu(e: MouseEvent) {
    const menu = new Menu();

    menu.addItem(item => item.setTitle("Hide patterns").setDisabled(true));
    const patterns = this.plugin.settings.filterHidePatterns;
    patterns.forEach((p, idx) => {
      menu.addItem(item =>
        item.setTitle(`  ✕ ${p}`).onClick(async () => {
          patterns.splice(idx, 1);
          await this.plugin.saveSettings();
          this.renderAllTrees();
        })
      );
    });

    menu.addSeparator();

    const commonHidePatterns = ["node_modules", ".git", ".github", "__pycache__", ".DS_Store", "*.lock"];
    menu.addItem(item => item.setTitle("Add common patterns").setDisabled(true));
    commonHidePatterns.forEach(p => {
      if (!patterns.includes(p)) {
        menu.addItem(item =>
          item.setTitle(`  + ${p}`).onClick(async () => {
            patterns.push(p);
            await this.plugin.saveSettings();
            this.renderAllTrees();
          })
        );
      }
    });

    menu.showAtPosition({ x: e.clientX, y: e.clientY });
  }

  // ────── Recent Changes Panel ──────

  private renderRecentChanges() {
    if (!this.recentChangesEl) return;
    this.recentChangesEl.empty();

    // Collect changes from all repos
    const allChanges: { path: string; status: string; repoLabel: string; state: RepoTreeState }[] = [];
    this.repoStates.forEach(rs => {
      rs.changedFiles.forEach((status, path) => {
        allChanges.push({
          path, status,
          repoLabel: rs.config.displayName || `${rs.config.owner}/${rs.config.repo}`,
          state: rs
        });
      });
    });

    if (allChanges.length === 0) return;

    const isCollapsed = this.plugin.settings.recentChangesCollapsed;

    const header = this.recentChangesEl.createDiv({ cls: "remote-recent-header tree-item-self" });
    const chevron = header.createDiv({ cls: "remote-recent-chevron tree-item-icon collapse-icon" });
    setIcon(chevron, "chevron-down");
    if (isCollapsed) chevron.addClass("is-collapsed");

    header.createDiv({ cls: "tree-item-inner", text: `Recent changes (${allChanges.length})` });

    const body = this.recentChangesEl.createDiv({ cls: "remote-recent-body" });
    body.toggleClass("remote-is-hidden", isCollapsed);

    header.addEventListener("click", asyncHandler(async () => {
      this.plugin.settings.recentChangesCollapsed = !this.plugin.settings.recentChangesCollapsed;
      await this.plugin.saveSettings();
      this.renderRecentChanges();
    }));

    allChanges.forEach(change => {
      const row = body.createDiv({ cls: "remote-recent-row" });

      const badge = row.createDiv({ cls: `remote-node-badge badge-${change.status}` });
      badge.textContent = change.status.toUpperCase();

      const nameEl = row.createDiv({ cls: "tree-item-inner" });
      const fileName = change.path.split("/").pop() || change.path;
      nameEl.textContent = fileName;
      nameEl.title = `${change.repoLabel}: ${change.path}`;

      row.addEventListener("click", () => {
        const rs = change.state;
        void this.plugin.openRemoteFile(
          rs.config.owner, rs.config.repo, rs.config.branch,
          change.path, ""
        );
      });
    });
  }

  // ────── Multi-Repo Loading ──────

  public async loadAllRepositories() {
    const repos = this.plugin.settings.repositories;
    this.repoStates = repos.map((config, idx) => {
      // Preserve existing state if available
      const existing = this.repoStates.find(rs =>
        rs.config.owner === config.owner && rs.config.repo === config.repo && rs.config.branch === config.branch
      );
      if (existing) {
        existing.config = config;
        existing.configIndex = idx;
        return existing;
      }
      return {
        config,
        configIndex: idx,
        rootNodes: [],
        rootTreeSha: "",
        searchRootNodes: [],
        searchIndexLoaded: false,
        searchIndexTreeSha: "",
        searchIndexTruncated: false,
        searchIndexError: "",
        changedFiles: new Map(),
        currentHeadSha: "",
        isCollapsed: false,
        isLoaded: false,
        isLoading: false,
      };
    });

    // Update configIndex for all states
    this.repoStates.forEach((rs, i) => rs.configIndex = i);

    // Load all repos in parallel
    await Promise.all(this.repoStates.map(rs => this.loadRepoTree(rs)));

    if (this.searchQuery) {
      this.isSearchIndexLoading = true;
      this.updateSearchModeButton();
      await Promise.allSettled(this.repoStates.map((state) => this.ensureRepoSearchIndex(state)));
      this.isSearchIndexLoading = false;
      this.updateSearchModeButton();
    }

    this.renderAllTrees();
    this.renderRecentChanges();

    // Set up polling for the first repo (backward compat)
    if (this.repoStates.length > 0) {
      const first = this.repoStates[0];
      this.plugin.pollingService.setActiveRepository(
        first.config.owner, first.config.repo, first.config.branch,
        first.currentHeadSha,
        first.config.autoRefresh, first.config.interval
      );
    }
  }

  private async loadRepoTree(rs: RepoTreeState): Promise<void> {
    rs.isLoading = true;
    try {
      const headSha = await this.plugin.gitHubClient.getBranchHead(
        rs.config.owner, rs.config.repo, rs.config.branch
      );
      rs.currentHeadSha = headSha;

      const treeSha = await this.plugin.gitHubClient.getCommitTreeSha(
        rs.config.owner, rs.config.repo, headSha
      );

      if (treeSha !== rs.rootTreeSha) {
        rs.searchRootNodes = [];
        rs.searchIndexLoaded = false;
        rs.searchIndexTreeSha = "";
        rs.searchIndexTruncated = false;
        rs.searchIndexError = "";
      }
      rs.rootTreeSha = treeSha;

      const entries = await this.plugin.gitHubClient.getTree(
        rs.config.owner, rs.config.repo, treeSha
      );

      rs.rootNodes = entries.map(e => ({
        name: e.path, path: e.path, type: e.type,
        sha: e.sha, size: e.size, loaded: false, children: []
      }));
      sortRemoteTree(rs.rootNodes);
      rs.isLoaded = true;
    } catch (err) {
      console.error(`Failed to load ${rs.config.owner}/${rs.config.repo}:`, err);
    } finally {
      rs.isLoading = false;
    }
  }

  // ────── Legacy compat for polling service ──────

  // Called by polling-service when it detects changed files on the active repo
  public updateChangedFiles(
    files: { filename: string; status: string }[],
    headSha: string,
    owner?: string,
    repo?: string,
    branch?: string
  ) {
    const rs = this.repoStates.find((state) =>
      (!owner || state.config.owner === owner) &&
      (!repo || state.config.repo === repo) &&
      (!branch || state.config.branch === branch)
    );
    if (!rs) return;

    rs.changedFiles.clear();
    rs.currentHeadSha = headSha;
    files.forEach(f => {
      let status: "m" | "a" | "d" | null = null;
      if (f.status === "modified" || f.status === "renamed") status = "m";
      else if (f.status === "added") status = "a";
      else if (f.status === "removed") status = "d";
      if (status) rs.changedFiles.set(f.filename, status);
    });
    this.renderAllTrees();
    this.renderRecentChanges();
  }

  /** Legacy compat: called by main.ts saveSettings */
  public refreshRepoList() {
    void this.loadAllRepositories();
  }

  /** Backward compat for loadActiveRepository (used by clear-cache command) */
  public async loadActiveRepository() {
    await this.loadAllRepositories();
  }

  // ────── Tree Rendering ──────

  private renderAllTrees(options: { revealSelection?: boolean } = {}) {
    if (!this.treeAreaEl) return;
    const previousScrollTop = this.treeAreaEl.scrollTop;
    this.treeAreaEl.empty();

    this.repoStates.forEach(rs => {
      this.renderRepoSection(rs, this.treeAreaEl!);
    });

    if (this.searchQuery && !this.treeAreaEl.querySelector(".remote-tree-item")) {
      this.treeAreaEl.createDiv({
        cls: "remote-empty-state",
        text: `No matches for “${this.searchInputEl?.value.trim() || this.searchQuery}”`
      });
    } else if (this.repoStates.length === 0) {
      const emptyEl = this.treeAreaEl.createDiv({
        cls: "remote-empty-state",
        text: "No repositories configured yet. Add a GitHub repository (owner, name and branch) to start browsing."
      });
      const openBtn = emptyEl.createEl("button", { cls: "mod-cta remote-empty-state-button", text: "Add a repository" });
      openBtn.addEventListener("click", () => {
        openPluginSettings(this.app, this.plugin.manifest.id, this.plugin.manifest.name);
      });
    }

    window.requestAnimationFrame(() => {
      if (!this.treeAreaEl) return;
      if (options.revealSelection) {
        const selected = this.treeAreaEl.querySelector(".is-selected");
        selected?.scrollIntoView({ block: "center", behavior: "smooth" });
      } else {
        this.treeAreaEl.scrollTop = previousScrollTop;
      }
    });
  }

  private renderRepoSection(rs: RepoTreeState, parentEl: HTMLElement) {
    const section = parentEl.createDiv({ cls: "remote-repo-section" });

    // Header
    const header = section.createDiv({ cls: "remote-repo-header tree-item-self" });

    // Collapse chevron
    const chevron = header.createDiv({ cls: "tree-item-icon collapse-icon" });
    setIcon(chevron, "chevron-down");
    if (rs.isCollapsed) chevron.addClass("is-collapsed");

    // Repo name
    const labelEl = header.createDiv({ cls: "tree-item-inner remote-repo-label" });
    labelEl.textContent = rs.config.displayName || `${rs.config.owner}/${rs.config.repo}`;

    // Branch badge
    const branchEl = header.createDiv({ cls: "remote-repo-branch" });
    branchEl.textContent = rs.config.branch;

    if (this.searchQuery && rs.searchIndexTruncated) {
      const limitEl = header.createDiv({ cls: "remote-repo-status warning", text: "!" });
      limitEl.title = "GitHub truncated this repository's recursive tree; search may be incomplete.";
    } else if (this.searchQuery && rs.searchIndexError) {
      const searchErrorEl = header.createDiv({ cls: "remote-repo-status error", text: "!" });
      searchErrorEl.title = `Full search index failed: ${rs.searchIndexError}`;
    }

    // Status indicator
    if (rs.isLoading) {
      const loadEl = header.createDiv({ cls: "remote-repo-status" });
      loadEl.textContent = "⟳";
    } else if (!rs.isLoaded) {
      const errEl = header.createDiv({ cls: "remote-repo-status error" });
      errEl.textContent = "✕";
    }

    // Header click → toggle collapse
    header.addEventListener("click", () => {
      rs.isCollapsed = !rs.isCollapsed;
      this.renderAllTrees();
    });

    // Tree body
    if (!rs.isCollapsed) {
      const treeBody = section.createDiv({
        cls: "tree-item-children nav-folder-children remote-repo-tree-body",
        attr: { role: "group" }
      });

      if (rs.isLoading) {
        const loading = treeBody.createDiv({ cls: "remote-loading-msg" });
        loading.textContent = "Loading...";
      } else if (!rs.isLoaded) {
        const errMsg = treeBody.createDiv({ cls: "remote-error-msg" });
        errMsg.textContent = `Failed to load ${rs.config.owner}/${rs.config.repo}`;
      } else {
        const nodes = this.searchQuery ? rs.searchRootNodes : rs.rootNodes;
        this.renderNodeList(nodes, treeBody, rs);
      }
    }
  }

  private renderNodeList(
    nodes: RemoteTreeNode[],
    parentEl: HTMLElement,
    rs: RepoTreeState,
    insideMatchedFolderScope = false,
    depth = 0
  ) {
    const query = this.searchQuery;
    nodes.forEach(node => {
      if (this.isNodeHiddenByFilters(node)) return;

      const isFolder = node.type === "tree";
      const ownNameMatch = query ? remoteNodeNameMatches(node, query) : false;
      const ownModeMatch = this.searchMode === "name"
        ? ownNameMatch
        : isFolder && ownNameMatch;
      const descendantMatch = query
        ? (node.children || []).some((child) => this.nodeMatchesSearch(child, query))
        : false;

      if (query && !insideMatchedFolderScope && !ownModeMatch && !descendantMatch) return;

      const childInsideMatchedScope = insideMatchedFolderScope || (
        this.searchMode === "folder-scope" && isFolder && ownNameMatch
      );
      const forceExpandedForSearch = !!query && descendantMatch && !insideMatchedFolderScope;
      const isDisplayedExpanded = isFolder && (!!node.isExpanded || forceExpandedForSearch);
      const repoKey = this.getRepoKey(rs.config);
      const isSelected = this.selectedRepoKey === repoKey && this.selectedPath === node.path;
      const extension = node.name.split(".").pop()?.toLowerCase() || "";
      const kindClass = isFolder
        ? "remote-node-folder"
        : extension === "md" ? "remote-node-markdown" : "remote-node-other";

      // ── Outer wrapper ──
      const treeItem = parentEl.createDiv({
        cls: `tree-item ${isFolder ? "nav-folder" : "nav-file"} remote-tree-item ${kindClass}`
      });

      // ── Row (self) ──
      const row = treeItem.createDiv({
        cls: `tree-item-self ${isFolder ? "nav-folder-title" : "nav-file-title"} remote-node-row${isDisplayedExpanded ? " is-expanded" : ""}${isSelected ? " is-selected is-active" : ""}`,
        attr: {
          "data-path": node.path,
          role: "treeitem",
          "aria-level": String(depth + 1),
          "aria-selected": isSelected ? "true" : "false",
          ...(isFolder ? { "aria-expanded": isDisplayedExpanded ? "true" : "false" } : {})
        }
      });

      // Explicit depth slots make indentation stable across themes. Relying on
      // Obsidian's nested nav-folder containers caused child rows to collapse
      // back onto the same visual column as their parents in some themes.
      const indentEl = row.createSpan({
        cls: "remote-node-indents",
        attr: { "aria-hidden": "true" }
      });
      for (let level = 0; level < depth; level++) {
        indentEl.createSpan({ cls: "remote-node-indent-guide" });
      }

      // One leading icon/marker slot after the explicit depth slots.
      if (isFolder) {
        const collapseIcon = row.createDiv({
          cls: "remote-node-leading tree-item-icon collapse-icon nav-folder-collapse-indicator"
        });
        setIcon(collapseIcon, "chevron-down");
        if (!isDisplayedExpanded) collapseIcon.addClass("is-collapsed");
      } else {
        row.createSpan({
          cls: "remote-node-leading remote-file-marker",
          text: extension === "md" ? "#" : "●",
          attr: { "aria-hidden": "true" }
        });
      }

      // Name (with search highlight)
      const nameEl = row.createDiv({
        cls: `tree-item-inner remote-node-name ${isFolder ? "nav-folder-title-content" : "nav-file-title-content"}`
      });
      nameEl.title = node.path;
      if (query && ownNameMatch) {
        this.renderHighlightedName(nameEl, node.name, query);
      } else {
        nameEl.textContent = node.name;
      }

      // Change badge
      const status = rs.changedFiles.get(node.path);
      if (status) {
        const badge = row.createDiv({ cls: `remote-node-badge badge-${status}` });
        badge.textContent = status.toUpperCase();
        if (status === "d") row.addClass("remote-is-deleted");
      }

      // Context menu
      row.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.lastSelectedNode = node;
        this.selectedRepoIndex = rs.configIndex;
        this.selectedRepoKey = repoKey;
        this.selectedPath = node.path;
        this.showNodeContextMenu(e, node, rs);
      });

      // ── Children (folders) ──
      if (isFolder) {
        const childrenEl = treeItem.createDiv({
          cls: "tree-item-children nav-folder-children",
          attr: { role: "group" }
        });
        childrenEl.toggleClass("remote-is-hidden", !isDisplayedExpanded);

        if (isDisplayedExpanded && node.children && node.children.length > 0) {
          this.renderNodeList(node.children, childrenEl, rs, childInsideMatchedScope, depth + 1);
        }

        row.addEventListener("click", asyncHandler(async (e) => {
          e.stopPropagation();
          this.lastSelectedNode = node;
          this.selectedRepoIndex = rs.configIndex;
          this.selectedRepoKey = repoKey;
          this.selectedPath = node.path;
          node.isExpanded = !node.isExpanded;

          if (node.isExpanded && !node.loaded) {
            row.addClass("remote-is-fetching");
            try {
              const entries = await this.plugin.gitHubClient.getTree(
                rs.config.owner, rs.config.repo, node.sha
              );
              node.children = entries.map(e => ({
                name: e.path, path: `${node.path}/${e.path}`,
                type: e.type, sha: e.sha, size: e.size,
                loaded: false, children: []
              }));
              sortRemoteTree(node.children);
              node.loaded = true;
            } catch (err) {
              console.error(err);
              childrenEl.empty();
              childrenEl.createDiv({ cls: "remote-error-msg", text: "Error loading folder" });
            } finally {
              row.removeClass("remote-is-fetching");
            }
          }

          // Re-render this section efficiently
          this.renderAllTrees();
        }));
      } else {
        // File click
        row.addEventListener("click", (e) => {
          e.stopPropagation();
          this.lastSelectedNode = node;
          this.selectedRepoIndex = rs.configIndex;
          this.selectedRepoKey = repoKey;
          this.selectedPath = node.path;
          this.renderAllTrees();
          void this.plugin.openRemoteFile(
            rs.config.owner, rs.config.repo, rs.config.branch,
            node.path, node.sha
          );
        });
      }
    });
  }

  private renderHighlightedName(el: HTMLElement, name: string, query: string) {
    const normalizedName = normalizeRemoteSearchText(name);
    const idx = normalizedName.indexOf(query);
    if (idx === -1) {
      el.textContent = name;
      return;
    }
    el.appendText(name.substring(0, idx));
    el.createEl("mark", { text: name.substring(idx, idx + query.length) });
    el.appendText(name.substring(idx + query.length));
  }

  private showNodeContextMenu(e: MouseEvent, node: RemoteTreeNode, rs: RepoTreeState) {
    const isDeleted = rs.changedFiles.get(node.path) === "d";
    const menu = new Menu();

    menu.addItem(item =>
      item.setTitle("Copy remote path").setIcon("copy")
        .onClick(async () => {
          if (isDeleted) { new Notice("This remote file or folder no longer exists. Refresh and try again."); return; }
          const ref: RemoteResourceReference = {
            owner: rs.config.owner, repo: rs.config.repo, branch: rs.config.branch,
            path: node.path, type: node.type === "tree" ? "folder" : "file"
          };
          try { await copyTextToClipboard(formatRemotePath(ref)); new Notice("Remote path copied."); }
          catch { new Notice("Copy failed. Check clipboard permissions."); }
        })
    );

    // Edit (read-write repos, non-binary files)
    const isRW = rs.config.accessMode === "read-write";
    const isBlob = node.type === "blob";
    const ext = node.path.split(".").pop()?.toLowerCase();
    const binaryExts = ["png","jpg","jpeg","gif","pdf","zip","tar","gz","exe","dmg","mp4","mp3","wav","woff","woff2","ttf","eot"];
    const isBinary = ext ? binaryExts.includes(ext) : false;

    if (isRW && isBlob && !isBinary && !isDeleted) {
      menu.addItem(item =>
        item.setTitle("Edit remote file").setIcon("pencil")
          .onClick(async () => {
            await this.plugin.openRemoteFile(
              rs.config.owner, rs.config.repo, rs.config.branch,
              node.path, node.sha
            );
            const activeView = this.app.workspace.getActiveViewOfType(RemoteFileView);
            if (activeView) {
              activeView.viewMode = "edit";
              if (activeView.editSession) activeView.editSession.mode = "edit";
              await activeView.renderAll();
            }
          })
      );
    }

    menu.showAtPosition({ x: e.clientX, y: e.clientY });
  }

  // ────── Search Helpers ──────

  private nodeMatchesSearch(node: RemoteTreeNode, query: string): boolean {
    return remoteNodeContainsMatch(
      node,
      query,
      this.searchMode,
      (candidate) => this.isNodeHiddenByFilters(candidate)
    );
  }

  private isNodeHiddenByFilters(node: RemoteTreeNode): boolean {
    const hidePatterns = this.plugin.settings.filterHidePatterns;
    if (hidePatterns.some((pattern) => matchesPattern(node.name, pattern))) return true;

    const showExtensions = this.plugin.settings.filterShowExtensions;
    if (showExtensions.length > 0 && node.type === "blob") {
      const extension = node.name.split(".").pop()?.toLowerCase() || "";
      return !showExtensions.includes(extension);
    }

    return false;
  }

  // ────── Utilities ──────

  private getRepoKey(config: RepositoryConfig): string {
    return `${config.owner.toLowerCase()}/${config.repo.toLowerCase()}#${config.branch.toLowerCase()}`;
  }

  public focusSearch() {
    if (this.searchInputEl) {
      this.searchInputEl.focus();
      this.searchInputEl.select();
    }
  }

  // ────── revealPath (cross-repo navigation) ──────

  public async revealPath(path: string, rs?: RepoTreeState): Promise<RemoteTreeNode | null> {
    const targetState = rs || this.repoStates[0];
    if (!targetState) return null;

    const parts = path.split("/");
    let currentNodes = targetState.rootNodes;
    let currentPath = "";
    let targetNode: RemoteTreeNode | null = null;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      const foundNode = currentNodes.find(n => n.name === part || n.path === currentPath);
      if (!foundNode) return null;

      targetNode = foundNode;

      if (foundNode.type === "tree") {
        foundNode.isExpanded = true;
        if (!foundNode.loaded) {
          try {
            const entries = await this.plugin.gitHubClient.getTree(
              targetState.config.owner, targetState.config.repo, foundNode.sha
            );
            foundNode.children = entries.map(e => ({
              name: e.path, path: `${foundNode.path}/${e.path}`,
              type: e.type, sha: e.sha, size: e.size,
              loaded: false, children: []
            }));
            sortRemoteTree(foundNode.children);
            foundNode.loaded = true;
          } catch (err) {
            console.error(`Error lazy loading folder ${foundNode.path} during reveal:`, err);
            return null;
          }
        }
        currentNodes = foundNode.children || [];
      }
    }

    if (targetNode) {
      this.selectedPath = targetNode.path;
      this.selectedRepoKey = this.getRepoKey(targetState.config);
      this.lastSelectedNode = targetNode;
      this.selectedRepoIndex = targetState.configIndex;
      targetState.isCollapsed = false; // Ensure section is expanded
      this.renderAllTrees({ revealSelection: true });
    }

    return targetNode;
  }

  public async selectRepositoryAndReveal(
    owner: string, repo: string, branch: string, path: string
  ): Promise<RemoteTreeNode | null> {
    const rs = this.repoStates.find(s =>
      s.config.owner.toLowerCase() === owner.toLowerCase() &&
      s.config.repo.toLowerCase() === repo.toLowerCase() &&
      s.config.branch.toLowerCase() === branch.toLowerCase()
    );

    if (!rs) {
      new Notice(`The repository referenced by this path mapping is not configured: ${owner}/${repo} (${branch})`);
      return null;
    }

    if (!rs.isLoaded) {
      await this.loadRepoTree(rs);
    }

    return await this.revealPath(path, rs);
  }
}
