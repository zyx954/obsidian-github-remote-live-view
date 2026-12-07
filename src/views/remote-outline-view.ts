import { ItemView, WorkspaceLeaf, setIcon } from "obsidian";
import RemoteLiveViewPlugin from "../main";
import { VIEW_TYPE_GITHUB_REMOTE_FILE, RemoteFileView } from "./remote-file-view";
import {
  findActiveHeadingLine,
  matchRenderedHeadingPositions,
  ParsedOutlineHeading
} from "../utils/outline-scroll-spy";

export const VIEW_TYPE_GITHUB_REMOTE_OUTLINE = "github-remote-outline-view";

interface HeadingItem {
  level: number;
  text: string;
  line: number;
  children: HeadingItem[];
}

export class RemoteOutlineView extends ItemView {
  plugin: RemoteLiveViewPlugin;
  private container!: HTMLElement;
  private activeFileView: RemoteFileView | null = null;
  private activeHeadingLine: number | null = null;
  private currentFileKey = "";
  private collapsedHeadingLines = new Set<number>();
  private headingsInOrder: ParsedOutlineHeading[] = [];
  private scrollContainer: HTMLElement | null = null;
  private scrollFrame: number | null = null;
  private scrollSyncTimers: number[] = [];

  constructor(leaf: WorkspaceLeaf, plugin: RemoteLiveViewPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_GITHUB_REMOTE_OUTLINE;
  }

  getDisplayText(): string {
    return "Remote outline";
  }

  getIcon(): string {
    return "list";
  }

  async onOpen() {
    this.container = this.containerEl.children[1] as HTMLElement;
    this.container.empty();
    this.container.addClass("remote-outline-container");
    
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", this.handleActiveLeafChange.bind(this))
    );
    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.handleActiveLeafChange(this.app.workspace.getActiveViewOfType(ItemView)?.leaf || null);
      })
    );

    // Initial load
    this.handleActiveLeafChange(this.app.workspace.getActiveViewOfType(ItemView)?.leaf || null);
  }

  async onClose() {
    this.unbindScrollSpy();
    this.container.empty();
  }

  private handleActiveLeafChange(leaf: WorkspaceLeaf | null) {
    if (!leaf) return;
    const view = leaf.view;
    if (view && view.getViewType() === VIEW_TYPE_GITHUB_REMOTE_FILE) {
      this.activeFileView = view as RemoteFileView;
      this.renderOutline();
    } else if (
      view && (
        view.getViewType() === VIEW_TYPE_GITHUB_REMOTE_OUTLINE ||
        view.getViewType() === "github-remote-tree-view" ||
        view.getViewType() === "quiet-outline" ||
        view.getViewType() === "outline" ||
        view.containerEl.closest(".mod-left-split, .mod-right-split")
      )
    ) {
      // Sidebar focus must not erase the last active remote document.
    } else {
      this.activeFileView = null;
      this.renderEmptyState();
    }
  }

  public updateOutline(fileView?: RemoteFileView) {
    if (fileView) this.activeFileView = fileView;
    this.renderOutline();
  }

  private renderEmptyState() {
    this.unbindScrollSpy();
    this.container.empty();
    const emptyState = this.container.createDiv({ cls: "remote-outline-empty" });
    emptyState.setText("No remote file active");
  }

  private bindScrollSpy() {
    const contentWrapper = this.activeFileView?.containerEl.querySelector(
      ".remote-file-content-container"
    ) as HTMLElement | null;
    const nextContainer = contentWrapper?.querySelector<HTMLElement>(
      ".markdown-preview-view"
    ) || contentWrapper;

    if (this.scrollContainer !== nextContainer) {
      this.unbindScrollSpy();
      this.activeHeadingLine = null;
      this.scrollContainer = nextContainer;
      this.scrollContainer?.addEventListener("scroll", this.handleContentScroll, { passive: true });
    }

    this.scheduleScrollSpyUpdate();
    [120, 500, 1200].forEach((delay) => {
      this.scrollSyncTimers.push(window.setTimeout(() => {
        this.scheduleScrollSpyUpdate();
      }, delay));
    });
  }

  private unbindScrollSpy() {
    this.scrollContainer?.removeEventListener("scroll", this.handleContentScroll);
    this.scrollContainer = null;
    if (this.scrollFrame !== null) {
      window.cancelAnimationFrame(this.scrollFrame);
      this.scrollFrame = null;
    }
    this.scrollSyncTimers.forEach((timer) => window.clearTimeout(timer));
    this.scrollSyncTimers = [];
  }

  private handleContentScroll = () => {
    this.scheduleScrollSpyUpdate();
  };

  private scheduleScrollSpyUpdate() {
    if (!this.scrollContainer || this.scrollFrame !== null) return;
    this.scrollFrame = window.requestAnimationFrame(() => {
      this.scrollFrame = null;
      this.updateActiveHeadingFromScroll();
    });
  }

  private updateActiveHeadingFromScroll() {
    if (!this.scrollContainer) return;

    const containerTop = this.scrollContainer.getBoundingClientRect().top;
    const threshold = containerTop + 32;
    const renderedHeadings = Array.from(
      this.scrollContainer.querySelectorAll<HTMLElement>(
        ".markdown-preview-view h1, .markdown-preview-view h2, .markdown-preview-view h3, " +
        ".markdown-preview-view h4, .markdown-preview-view h5, .markdown-preview-view h6"
      )
    ).map((heading) => ({
      level: Number.parseInt(heading.tagName.slice(1), 10),
      text: heading.textContent || "",
      top: heading.getBoundingClientRect().top
    }));

    const headings = matchRenderedHeadingPositions(this.headingsInOrder, renderedHeadings);

    const line = findActiveHeadingLine(headings, threshold);
    if (line !== null) this.setActiveHeadingLine(line, true);
  }

  private setActiveHeadingLine(line: number, reveal: boolean) {
    if (this.activeHeadingLine === line) return;
    this.activeHeadingLine = line;

    this.container.querySelectorAll(".remote-outline-item-self.is-active").forEach((element) => {
      element.classList.remove("is-active");
      element.setAttribute("aria-current", "false");
    });

    const target = this.container.querySelector<HTMLElement>(
      `.remote-outline-item-self[data-line="${line}"]`
    );
    if (!target) return;

    target.classList.add("is-active");
    target.setAttribute("aria-current", "location");

    if (!reveal) return;

    let parentItem = target.closest(".remote-outline-tree-item")?.parentElement
      ?.closest<HTMLElement>(".remote-outline-tree-item") || null;
    while (parentItem) {
      if (parentItem.classList.contains("is-collapsed")) {
        parentItem.classList.remove("is-collapsed");
        const parentSelf = parentItem.querySelector<HTMLElement>(
          ":scope > .remote-outline-item-self"
        );
        const parentLine = Number.parseInt(parentSelf?.dataset.line || "", 10);
        if (Number.isFinite(parentLine)) this.collapsedHeadingLines.delete(parentLine);
      }
      parentItem = parentItem.parentElement?.closest<HTMLElement>(
        ".remote-outline-tree-item"
      ) || null;
    }

    const tree = this.container.querySelector<HTMLElement>(".remote-outline-tree-container");
    if (!tree) return;
    const treeRect = tree.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    if (targetRect.top < treeRect.top) {
      tree.scrollTop += targetRect.top - treeRect.top - 4;
    } else if (targetRect.bottom > treeRect.bottom) {
      tree.scrollTop += targetRect.bottom - treeRect.bottom + 4;
    }
  }

  private parseHeadings(content: string): HeadingItem[] {
    const lines = content.split(/\r?\n/);
    const flatHeadings: HeadingItem[] = [];
    let inCodeBlock = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim().startsWith("```")) {
        inCodeBlock = !inCodeBlock;
        continue;
      }
      
      if (!inCodeBlock) {
        const match = line.match(/^(#{1,6})\s+(.*)$/);
        if (match) {
          flatHeadings.push({
            level: match[1].length,
            text: match[2].trim(),
            line: i + 1, // 1-indexed
            children: []
          });
        }
      }
    }

    return this.buildTree(flatHeadings);
  }

  private buildTree(headings: HeadingItem[]): HeadingItem[] {
    const root: HeadingItem[] = [];
    const stack: HeadingItem[] = [];

    headings.forEach(heading => {
      while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) {
        stack.pop();
      }

      if (stack.length === 0) {
        root.push(heading);
      } else {
        stack[stack.length - 1].children.push(heading);
      }
      stack.push(heading);
    });

    return root;
  }

  private countHeadings(items: HeadingItem[]): number {
    return items.reduce((count, item) => count + 1 + this.countHeadings(item.children), 0);
  }

  private collectHeadings(
    items: HeadingItem[],
    headings: ParsedOutlineHeading[] = []
  ): ParsedOutlineHeading[] {
    items.forEach((item) => {
      headings.push({ line: item.line, level: item.level, text: item.text });
      this.collectHeadings(item.children, headings);
    });
    return headings;
  }

  private collectCollapsibleLines(items: HeadingItem[], lines: Set<number>) {
    items.forEach((item) => {
      if (item.children.length > 0) {
        lines.add(item.line);
        this.collectCollapsibleLines(item.children, lines);
      }
    });
  }

  private renderHeader(path: string, treeData: HeadingItem[]) {
    const header = this.container.createDiv({ cls: "remote-outline-header" });
    const context = header.createDiv({ cls: "remote-outline-context" });
    const fileName = path.split("/").pop() || path;
    const title = context.createDiv({ cls: "remote-outline-file-name", text: fileName });
    title.title = path;
    context.createDiv({
      cls: "remote-outline-heading-count",
      text: `${this.countHeadings(treeData)} headings`
    });

    const actions = header.createDiv({ cls: "remote-outline-actions" });
    const collapseButton = actions.createEl("button", {
      cls: "clickable-icon remote-outline-action",
      attr: {
        type: "button",
        "aria-label": "Collapse all remote outline headings",
        title: "Collapse all"
      }
    });
    setIcon(collapseButton, "chevrons-down-up");
    collapseButton.addEventListener("click", () => {
      const lines = new Set<number>();
      this.collectCollapsibleLines(treeData, lines);
      this.collapsedHeadingLines = lines;
      this.renderOutline();
    });

    const expandButton = actions.createEl("button", {
      cls: "clickable-icon remote-outline-action",
      attr: {
        type: "button",
        "aria-label": "Expand all remote outline headings",
        title: "Expand all"
      }
    });
    setIcon(expandButton, "chevrons-up-down");
    expandButton.addEventListener("click", () => {
      this.collapsedHeadingLines.clear();
      this.renderOutline();
    });
  }

  private renderTree(container: HTMLElement, items: HeadingItem[], depth = 0) {
    items.forEach(item => {
      const isCollapsed = this.collapsedHeadingLines.has(item.line);
      const treeItemEl = container.createDiv({
        cls: `tree-item remote-outline-tree-item${isCollapsed ? " is-collapsed" : ""}`
      });

      const isActive = this.activeHeadingLine === item.line;
      const selfEl = treeItemEl.createDiv({
        cls: `tree-item-self is-clickable remote-outline-item-self${isActive ? " is-active" : ""}`,
        attr: {
          role: "treeitem",
          "aria-level": String(depth + 1),
          "aria-current": isActive ? "location" : "false",
          "data-heading-level": String(item.level),
          "data-line": String(item.line)
        }
      });

      const indentEl = selfEl.createSpan({
        cls: "remote-outline-indents",
        attr: { "aria-hidden": "true" }
      });
      for (let level = 0; level < depth; level++) {
        indentEl.createSpan({ cls: "remote-outline-indent-guide" });
      }

      // Icon slot (for collapse/expand)
      const iconEl = selfEl.createDiv({ cls: "tree-item-icon collapse-icon" });
      if (item.children.length > 0) {
        setIcon(iconEl, "right-triangle");
        if (isCollapsed) iconEl.classList.add("is-collapsed");

        iconEl.addEventListener("click", (e) => {
          e.stopPropagation(); // prevent clicking the heading itself
          const isCollapsed = iconEl.classList.contains("is-collapsed");
          if (isCollapsed) {
            iconEl.classList.remove("is-collapsed");
            treeItemEl.classList.remove("is-collapsed");
            this.collapsedHeadingLines.delete(item.line);
          } else {
            iconEl.classList.add("is-collapsed");
            treeItemEl.classList.add("is-collapsed");
            this.collapsedHeadingLines.add(item.line);
          }
        });
      } else {
        // Placeholder for alignment if no children
        iconEl.addClass("remote-is-invisible");
      }

      const innerEl = selfEl.createDiv({ cls: "tree-item-inner remote-outline-item-inner" });
      innerEl.setText(item.text);
      innerEl.title = `${item.text} · H${item.level} · line ${item.line}`;

      selfEl.addEventListener("click", () => {
        if (this.activeFileView) {
          this.setActiveHeadingLine(item.line, false);
          this.activeFileView.scrollToLineRange(item.line, item.line);
        }
      });

      if (item.children.length > 0) {
        const childrenEl = treeItemEl.createDiv({ cls: "tree-item-children remote-outline-children" });
        this.renderTree(childrenEl, item.children, depth + 1);
      }
    });
  }

  private renderOutline() {
    this.unbindScrollSpy();
    this.headingsInOrder = [];
    this.container.empty();

    if (!this.activeFileView || !this.activeFileView.content) {
      this.renderEmptyState();
      return;
    }

    const state = this.activeFileView.getState();
    const path = state?.path as string || "Unknown file";
    const fileKey = [state?.owner, state?.repo, state?.branch, path].filter(Boolean).join("/");
    if (fileKey !== this.currentFileKey) {
      this.currentFileKey = fileKey;
      this.activeHeadingLine = null;
      this.collapsedHeadingLines.clear();
    }
    const isMarkdown = path.toLowerCase().endsWith(".md");

    if (!isMarkdown) {
      const msg = this.container.createDiv({ cls: "remote-outline-empty" });
      msg.setText("Outline is only available for Markdown files");
      return;
    }

    const treeData = this.parseHeadings(this.activeFileView.content);
    this.headingsInOrder = this.collectHeadings(treeData);

    if (treeData.length === 0) {
      const msg = this.container.createDiv({ cls: "remote-outline-empty" });
      msg.setText("No headings found");
      return;
    }

    this.renderHeader(path, treeData);
    const treeContainer = this.container.createDiv({
      cls: "remote-outline-tree-container",
      attr: { role: "tree", "aria-label": `Outline for ${path}` }
    });
    this.renderTree(treeContainer, treeData);
    this.bindScrollSpy();
  }
}
