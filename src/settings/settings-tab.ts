import { App, ButtonComponent, PluginSettingTab, Setting, requestUrl, Notice } from "obsidian";
import RemoteLiveViewPlugin from "../main";
import { RepositoryConfig } from "./settings";

function handleTestError(btn: ButtonComponent, status: number) {
  if (status === 401) {
    btn.setButtonText("401 Unauthorized: the token is invalid, expired or malformed.");
  } else if (status === 403) {
    btn.setButtonText("403 Forbidden: missing permissions, rate limited, or awaiting organization approval.");
  } else if (status === 404) {
    btn.setButtonText("404 Not Found: the repository does not exist, is misconfigured, or the token has no access to it.");
  } else {
    btn.setButtonText(`Connection test failed: HTTP ${status}`);
  }
}

export class RemoteLiveViewSettingTab extends PluginSettingTab {
  plugin: RemoteLiveViewPlugin;

  constructor(app: App, plugin: RemoteLiveViewPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    // Authentication settings
    new Setting(containerEl).setName("Authentication").setHeading();

    let currentToken = "";
    if (this.app.secretStorage) {
      currentToken = this.app.secretStorage.getSecret("github-remote-live-view-token") || "";
    }

    // Construct detailed instructions and security notices
    const descEl = createFragment();
    descEl.createDiv({ 
      text: "Optional for public repositories, required for private ones. Create a token in GitHub under Settings → Developer settings → Personal access tokens → Fine-grained tokens, and limit Repository access to the repositories you need. For browsing, grant Contents: Read-only. Grant Contents: Read and write only if you want to commit from Obsidian. Metadata: Read-only is required in both cases." 
    });
    
    descEl.createDiv({
      cls: "remote-setting-note",
      text: "The token is stored in Obsidian's secret storage, not in your vault files or the plugin's data.json. Do not paste it into notes, code, logs or chats."
    });

    if (currentToken && currentToken.startsWith("ghp_")) {
      descEl.createDiv({
        cls: "remote-setting-error",
        text: "A classic personal access token is configured. Consider replacing it with a fine-grained token with limited permissions."
      });
    }

    const tokenSetting = new Setting(containerEl)
      .setName("GitHub fine-grained personal access token")
      .setDesc(descEl);

    tokenSetting.addText((text) => {
      text.inputEl.type = "password";
      
      if (currentToken) {
        if (currentToken.startsWith("github_pat_")) {
          text.setPlaceholder("Configured: github_pat_••••••••");
        } else if (currentToken.startsWith("ghp_")) {
          text.setPlaceholder("Configured: ghp_•••••••• (deprecated)");
        } else {
          text.setPlaceholder("Token configured");
        }
      } else {
        text.setPlaceholder("github_pat_...");
      }

      text.setValue("")
        .onChange(async (value) => {
          const trimmed = value.trim();
          if (trimmed === "") {
            if (this.app.secretStorage) {
              this.app.secretStorage.setSecret("github-remote-live-view-token", "");
            }
            void this.display();
            return;
          }
          if (this.app.secretStorage) {
            this.app.secretStorage.setSecret("github-remote-live-view-token", trimmed);
          }
          void this.display();
        });
    });

    tokenSetting.addButton((btn) =>
      btn
        .setButtonText("Test connection")
        .onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("Testing...");
          
          try {
            const token = this.app.secretStorage ? (this.app.secretStorage.getSecret("github-remote-live-view-token") || "") : "";
            if (!token) {
              btn.setButtonText("Error: no token configured");
              window.setTimeout(() => {
                btn.setDisabled(false);
                btn.setButtonText("Test connection");
              }, 4000);
              return;
            }

            const repoConfig = this.plugin.settings.repositories[0];
            if (!repoConfig || !repoConfig.owner || !repoConfig.repo) {
              btn.setButtonText("Error: add a repository first");
              window.setTimeout(() => {
                btn.setDisabled(false);
                btn.setButtonText("Test connection");
              }, 4000);
              return;
            }

            const headers: Record<string, string> = {
              "Accept": "application/vnd.github.v3+json",
              "User-Agent": "Obsidian-GitHub-Remote-Live-View",
              "Authorization": `Bearer ${token}`
            };

            // Stage 1: Get repository basic info
            const repoUrl = `https://api.github.com/repos/${repoConfig.owner}/${repoConfig.repo}`;
            const repoRes = await requestUrl({ url: repoUrl, headers, throw: false });
            
            if (repoRes.status !== 200) {
              handleTestError(btn, repoRes.status);
              return;
            }

            // Stage 2: Get branch HEAD ref
            const refUrl = `https://api.github.com/repos/${repoConfig.owner}/${repoConfig.repo}/git/refs/heads/${repoConfig.branch}`;
            const refRes = await requestUrl({ url: refUrl, headers, throw: false });
            
            if (refRes.status !== 200) {
              handleTestError(btn, refRes.status);
              return;
            }

            const headSha = (refRes.json as { object?: { sha?: string } } | null | undefined)?.object?.sha;
            if (!headSha) {
              btn.setButtonText("Error: branch HEAD not found");
              return;
            }

            // Stage 3: Get root tree
            const treeUrl = `https://api.github.com/repos/${repoConfig.owner}/${repoConfig.repo}/git/trees/${headSha}`;
            const treeRes = await requestUrl({ url: treeUrl, headers, throw: false });

            if (treeRes.status !== 200) {
              handleTestError(btn, treeRes.status);
              return;
            }

            // Connection success! Read remaining rate limit
            const remaining = repoRes.headers["x-ratelimit-remaining"] || "unknown";
            const shortSha = headSha.substring(0, 7);
            
            btn.setButtonText(`Connected | ${repoConfig.owner}/${repoConfig.repo} | ${repoConfig.branch} (HEAD: ${shortSha}) | Rate limit remaining: ${remaining}`);
          } catch (err) {
            console.error("Test connection exception:", err);
            btn.setButtonText("Connection error: " + String((err as { message?: unknown }).message));
          }

          window.setTimeout(() => {
            btn.setDisabled(false);
            btn.setButtonText("Test connection");
          }, 6000);
        })
    );


    // Repositories List
    new Setting(containerEl).setName("Repositories").setHeading();

    if (this.plugin.settings.repositories.length === 0) {
      containerEl.createEl("p", {
        cls: "remote-setting-hint",
        text: "No repositories yet. Select Add below, then enter the repository owner, name and branch (for example: owner \"octocat\", repository \"Hello-World\", branch \"main\")."
      });
    }

    this.plugin.settings.repositories.forEach((repo, index) => {
      const repoDiv = containerEl.createDiv({ cls: "remote-repo-setting-item" });

      new Setting(repoDiv)
        .setName(`Repository #${index + 1}`)
        .setDesc(repo.owner && repo.repo ? `${repo.owner}/${repo.repo} (${repo.branch})` : "Not configured yet: enter the owner and repository name")
        .addButton((btn) =>
          btn
            .setButtonText("Remove")
            .setWarning()
            .onClick(async () => {
              this.plugin.settings.repositories.splice(index, 1);
              await this.plugin.saveSettings();
              void this.display();
            })
        );

      new Setting(repoDiv)
        .setName("Display name")
        .addText((text) =>
          text
            .setValue(repo.displayName)
            .onChange(async (val) => {
              repo.displayName = val;
              await this.plugin.saveSettings();
            })
        );

      new Setting(repoDiv)
        .setName("Owner or organization")
        .addText((text) =>
          text
            .setPlaceholder("owner")
            .setValue(repo.owner)
            .onChange(async (val) => {
              repo.owner = val;
              await this.plugin.saveSettings();
            })
        );

      new Setting(repoDiv)
        .setName("Repository name")
        .addText((text) =>
          text
            .setPlaceholder("repository")
            .setValue(repo.repo)
            .onChange(async (val) => {
              repo.repo = val;
              await this.plugin.saveSettings();
            })
        );

      new Setting(repoDiv)
        .setName("Branch")
        .addText((text) =>
          text
            .setValue(repo.branch)
            .onChange(async (val) => {
              repo.branch = val;
              await this.plugin.saveSettings();
            })
        );

      new Setting(repoDiv)
        .setName("Auto refresh")
        .setDesc("Poll GitHub for new commits on this branch")
        .addToggle((toggle) =>
          toggle
            .setValue(repo.autoRefresh)
            .onChange(async (val) => {
              repo.autoRefresh = val;
              await this.plugin.saveSettings();
            })
        );

      new Setting(repoDiv)
        .setName("Refresh interval (seconds)")
        .addText((text) =>
          text
            .setValue(repo.interval.toString())
            .onChange(async (val) => {
              const num = parseInt(val);
              if (!isNaN(num) && num > 0) {
                repo.interval = num;
                await this.plugin.saveSettings();
              }
            })
        );

      new Setting(repoDiv)
        .setName("Access mode")
        .setDesc("Read-only: browse only. Read-write: allow editing files and committing to GitHub from Obsidian.")
        .addDropdown((dropdown) =>
          dropdown
            .addOption("read-only", "Read-only")
            .addOption("read-write", "Read-write")
            .setValue(repo.accessMode || "read-only")
            .onChange(async (val) => {
              repo.accessMode = val as "read-only" | "read-write";
              await this.plugin.saveSettings();
            })
        );
    });

    // Add New Repository Setting
    new Setting(containerEl)
      .setName("Add repository")
      .setDesc("Add a GitHub repository to browse")
      .addButton((btn) =>
        btn
          .setButtonText("Add")
          .setCta()
          .onClick(async () => {
            const newRepo: RepositoryConfig = {
              owner: "",
              repo: "",
              branch: "main",
              displayName: "New repository",
              autoRefresh: true,
              interval: 15,
              accessMode: "read-only"
            };
            this.plugin.settings.repositories.push(newRepo);
            await this.plugin.saveSettings();
            void this.display();
          })
      );

    // Display settings
    new Setting(containerEl).setName("Display").setHeading();

    new Setting(containerEl)
      .setName("Default view")
      .setDesc("View used when opening a remote file")
      .addDropdown((drop) =>
        drop
          .addOption("reading", "Reading (rendered Markdown)")
          .addOption("source", "Source (raw text)")
          .setValue(this.plugin.settings.defaultMode)
          .onChange(async (val) => {
            this.plugin.settings.defaultMode = val as "reading" | "source";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Preserve scroll position")
      .setDesc("Keep the viewport position when content is reloaded (manual refresh, auto-refresh, post-commit)")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.preserveScroll)
          .onChange(async (val) => {
            this.plugin.settings.preserveScroll = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Resolve relative images")
      .setDesc("Fetch and render images located in the remote repository relative to Markdown files")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.resolveImages)
          .onChange(async (val) => {
            this.plugin.settings.resolveImages = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Resolve Markdown links")
      .setDesc("Resolve relative Markdown links to navigate within the remote repository")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.resolveLinks)
          .onChange(async (val) => {
            this.plugin.settings.resolveLinks = val;
            await this.plugin.saveSettings();
          })
      );

    // Cache limits
    new Setting(containerEl).setName("Large file guard").setHeading();

    new Setting(containerEl)
      .setName("Large file warning (MB)")
      .setDesc("Warn when a file larger than this is opened in edit mode. Read-only viewing is never blocked.")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.largeFileConfirm.toString())
          .onChange(async (val) => {
            const num = parseFloat(val);
            if (!isNaN(num) && num > 0) {
              this.plugin.settings.largeFileConfirm = num;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Large file block (MB)")
      .setDesc("Files larger than this cannot enter edit mode; read-only viewing and copying stay available")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.largeFileBlock.toString())
          .onChange(async (val) => {
            const num = parseFloat(val);
            if (!isNaN(num) && num > 0) {
              this.plugin.settings.largeFileBlock = num;
              await this.plugin.saveSettings();
            }
          })
      );

    const draftCount = Object.keys(this.plugin.settings.drafts || {}).length;
    new Setting(containerEl)
      .setName("Stored drafts")
      .setDesc(`Uncommitted remote edits kept from closed tabs: ${draftCount}. They are offered back when the same file is reopened.`)
      .addButton((btn) =>
        btn
          .setButtonText("Clear all")
          .setWarning()
          .setDisabled(draftCount === 0)
          .onClick(async () => {
            await this.plugin.clearDrafts();
            new Notice("All stored drafts cleared.");
            void this.display();
          })
      );

    // Path Mappings List
    new Setting(containerEl).setName("Local to remote path mappings").setHeading();
    const descMappings = containerEl.createEl("p");
    descMappings.createDiv({ text: "Map a folder in this vault to a path in a configured repository, so you can jump between the local note and its remote copy." });
    descMappings.createDiv({
      cls: "remote-setting-warning",
      text: "The local path must be relative to the vault root (for example: Projects/my-repo), not an absolute path on your computer."
    });

    if (!this.plugin.settings.localMappings) {
      this.plugin.settings.localMappings = [];
    }

    this.plugin.settings.localMappings.forEach((mapping, index) => {
      const mappingDiv = containerEl.createDiv({ cls: "remote-mapping-setting-item" });

      new Setting(mappingDiv)
        .setName(`Mapping #${index + 1}`)
        .addButton((btn) =>
          btn
            .setButtonText("Remove")
            .setWarning()
            .onClick(async () => {
              this.plugin.settings.localMappings.splice(index, 1);
              await this.plugin.saveSettings();
              void this.display();
            })
        );

      // Repo Dropdown Selector
      new Setting(mappingDiv)
        .setName("Target repository")
        .setDesc("Select the repository this mapping applies to")
        .addDropdown((dropdown) => {
          this.plugin.settings.repositories.forEach((repo, idx) => {
            dropdown.addOption(`${repo.owner}/${repo.repo}/${repo.branch}`, repo.displayName || `${repo.owner}/${repo.repo}`);
          });
          
          const currentVal = `${mapping.owner}/${mapping.repo}/${mapping.branch}`;
          dropdown.setValue(currentVal);
          
          dropdown.onChange(async (val) => {
            const parts = val.split("/");
            if (parts.length >= 3) {
              mapping.owner = parts[0];
              mapping.repo = parts[1];
              mapping.branch = parts.slice(2).join("/");
              await this.plugin.saveSettings();
            }
          });
        });

      new Setting(mappingDiv)
        .setName("Local vault path prefix")
        .setDesc("Path prefix relative to the vault root (e.g. RemoteRepos/my-repo)")
        .addText((text) =>
          text
            .setValue(mapping.localPathPrefix)
            .setPlaceholder("e.g. Projects or folder/subfolder")
            .onChange(async (val) => {
              let sanitized = val.trim();
              if (sanitized.includes("..")) {
                new Notice("'..' is not allowed in paths.");
                sanitized = sanitized.replace(/\.\./g, "");
              }
              while (sanitized.startsWith("/")) sanitized = sanitized.slice(1);
              while (sanitized.endsWith("/")) sanitized = sanitized.slice(0, -1);
              
              mapping.localPathPrefix = sanitized;
              await this.plugin.saveSettings();
            })
        );

      new Setting(mappingDiv)
        .setName("Remote path prefix")
        .setDesc("Path prefix in the repository (leave empty for the repository root)")
        .addText((text) =>
          text
            .setValue(mapping.remotePathPrefix)
            .setPlaceholder("e.g. src or empty")
            .onChange(async (val) => {
              let sanitized = val.trim();
              if (sanitized.includes("..")) {
                new Notice("'..' is not allowed in paths.");
                sanitized = sanitized.replace(/\.\./g, "");
              }
              while (sanitized.startsWith("/")) sanitized = sanitized.slice(1);
              while (sanitized.endsWith("/")) sanitized = sanitized.slice(0, -1);

              mapping.remotePathPrefix = sanitized;
              await this.plugin.saveSettings();
            })
        );

      new Setting(mappingDiv)
        .setName("Enabled")
        .addToggle((toggle) =>
          toggle
            .setValue(mapping.enabled)
            .onChange(async (val) => {
              mapping.enabled = val;
              await this.plugin.saveSettings();
            })
        );
    });

    new Setting(containerEl)
      .setName("Add path mapping")
      .setDesc("Add a new path mapping entry")
      .addButton((btn) =>
        btn
          .setButtonText("Add mapping")
          .setCta()
          .onClick(async () => {
            const firstRepo = this.plugin.settings.repositories[0] || { owner: "", repo: "", branch: "main" };
            this.plugin.settings.localMappings.push({
              localPathPrefix: "",
              remotePathPrefix: "",
              owner: firstRepo.owner,
              repo: firstRepo.repo,
              branch: firstRepo.branch,
              enabled: true
            });
            await this.plugin.saveSettings();
            void this.display();
          })
      );
  }
}
