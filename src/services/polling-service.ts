import { App, requestUrl } from "obsidian";
import RemoteLiveViewPlugin from "../main";
import { VIEW_TYPE_GITHUB_REMOTE_FILE, RemoteFileView } from "../views/remote-file-view";
import type { RepositoryTreeView } from "../views/repository-tree-view";

interface CommitChangedFile {
  filename: string;
  status: string;
  sha: string;
}

interface CommitDetailsResponse {
  files?: CommitChangedFile[];
}

export class PollingService {
  private app: App;
  private plugin: RemoteLiveViewPlugin;
  private timer: number | null = null;

  // Active repository state
  private owner = "";
  private repo = "";
  private branch = "";
  private currentHeadSha = "";
  private autoRefresh = true;
  private intervalSeconds = 15;

  private isWindowFocused = true;

  constructor(app: App, plugin: RemoteLiveViewPlugin) {
    this.app = app;
    this.plugin = plugin;

    // Listen to window focus/blur
    window.addEventListener("focus", this.handleFocus);
    window.addEventListener("blur", this.handleBlur);
  }

  public destroy() {
    this.stopPolling();
    window.removeEventListener("focus", this.handleFocus);
    window.removeEventListener("blur", this.handleBlur);
  }

  public setActiveRepository(
    owner: string,
    repo: string,
    branch: string,
    currentHeadSha: string,
    autoRefresh: boolean,
    intervalSeconds: number
  ) {
    this.owner = owner;
    this.repo = repo;
    this.branch = branch;
    this.currentHeadSha = currentHeadSha;
    this.autoRefresh = autoRefresh;
    this.intervalSeconds = intervalSeconds;

    this.startPolling();
  }

  private handleFocus = (): void => {
    this.isWindowFocused = true;
    this.adjustPollingInterval();
  };

  private handleBlur = (): void => {
    this.isWindowFocused = false;
    this.adjustPollingInterval();
  };

  private startPolling() {
    this.stopPolling();
    if (!this.owner || !this.repo) return;

    const intervalMs = this.getPollingIntervalMs();
    this.timer = window.setInterval(() => {
      void this.checkRemoteHead();
    }, intervalMs);
  }

  private stopPolling() {
    if (this.timer) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private adjustPollingInterval() {
    if (!this.owner || !this.repo) return;
    this.startPolling();
  }

  private getPollingIntervalMs(): number {
    if (!this.isWindowFocused) {
      return 120 * 1000; // 120 seconds when out of focus
    }
    
    // Check if Remote Tree view is visible
    const treeLeaves = this.app.workspace.getLeavesOfType("github-remote-tree-view");
    const isTreeVisible = treeLeaves.some((leaf) => leaf.view.containerEl.clientWidth > 0);

    if (!isTreeVisible) {
      return 60 * 1000; // 60 seconds when tree is hidden
    }

    return this.intervalSeconds * 1000; // default interval when active
  }

  private async checkRemoteHead() {
    if (!this.owner || !this.repo || !this.branch) return;

    try {
      const latestSha = await this.plugin.gitHubClient.getBranchHead(
        this.owner,
        this.repo,
        this.branch
      );

      if (latestSha !== this.currentHeadSha) {
        this.currentHeadSha = latestSha;

        // Fetch commit details to identify changes
        const token = this.app.secretStorage ? this.app.secretStorage.getSecret("github-remote-live-view-token") : "";
        const headers: Record<string, string> = {
          "Accept": "application/vnd.github.v3+json",
          "User-Agent": "Obsidian-GitHub-Remote-Live-View",
        };
        if (token) {
          headers["Authorization"] = `Bearer ${token.trim()}`;
        }

        const response = await requestUrl({
          url: `https://api.github.com/repos/${this.owner}/${this.repo}/commits/${latestSha}`,
          headers,
          throw: false
        });

        if (response.status >= 200 && response.status < 300) {
          const commitData = response.json as CommitDetailsResponse;
          const files = commitData.files || [];

          // Notify tree view to display status badges
          const treeViews = this.app.workspace.getLeavesOfType("github-remote-tree-view");
          treeViews.forEach((leaf) => {
            (leaf.view as RepositoryTreeView).updateChangedFiles(
              files,
              latestSha,
              this.owner,
              this.repo,
              this.branch
            );
          });

          // Check if any open remote file tabs are affected
          await this.notifyOpenFileViews(files);
        }
      }
    } catch (err) {
      console.warn("Polling HEAD check failed:", err);
    }
  }

  private async notifyOpenFileViews(files: CommitChangedFile[]) {
    const fileLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_GITHUB_REMOTE_FILE);
    
    for (const leaf of fileLeaves) {
      const view = leaf.view as RemoteFileView;
      const state = view.getState();
      if (!state) continue;

      // Check if this open file is in the list of changed files
      const match = files.find((f) => f.filename === state.path);
      if (match) {
        if (match.status === "removed") {
          view.handleFileDeleted();
        } else {
          // File modified or renamed
          if (this.autoRefresh) {
            // Reloads only when the view holds no uncommitted draft; a dirty view
            // falls back to the banner flow instead of being overwritten.
            await view.applyRemoteUpdate(match.sha);
          } else {
            // Warn/notify user to refresh manually
            view.handleFileUpdated(match.sha);
          }
        }
      }
    }
  }

  public async triggerRefresh(): Promise<void> {
    await this.checkRemoteHead();
  }
}
