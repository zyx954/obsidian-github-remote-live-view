# GitHub Remote Live View

Browse a GitHub repository inside your vault without cloning it: rendered Markdown, an outline, a file tree, live updates when new commits land, and optional editing with commits straight to GitHub.

![Demo](assets/demo.gif)

![Screenshot](assets/screenshot.png)

## Features

- **Repository explorer**: a side panel with the file tree of one or more repositories, file and folder search, hide patterns, and a "Recent changes" list.
- **Rendered remote files**: Markdown files open in a tab in reading view (rendered) or source view. Relative links and images inside the repository are resolved.
- **Remote outline**: a heading outline for the open remote Markdown file that follows your scroll position.
- **Live polling**: optionally checks the branch for new commits at a set interval, marks changed files in the tree, and offers to refresh open files.
- **Local mapping**: map a vault folder to a path in a repository, then jump between the local note and the remote file (with line numbers), and see whether the local copy is the same, modified or missing.
- **Optional editing**: for repositories set to read-write, edit a file, review the diff and commit it to the branch. Commits are blocked if the remote file changed while you were editing, and pushing to `main` or `master` needs an extra confirmation. Uncommitted drafts survive closing the tab.
- **Copy references**: copy `owner/repo/path` or `owner/repo/path#L10-L20` for the current file or selection.

## Getting started

1. Run **Open remote repository explorer** from the Command palette.
2. The first time, the panel is empty. Select **Add a repository** (or go to **Settings → GitHub Remote Live View**) and enter the owner, repository name and branch.
3. For private repositories, or to raise the GitHub rate limit, add a token (see [Token](#token)).
4. Click a file in the tree to open it.

## Commands

- **Open remote repository explorer**
- **Open remote outline**
- **Search remote files**
- **Collapse all remote folders**
- **Clear remote cache**
- **Copy remote path**
- **Copy remote path with line range**
- **Toggle between local and remote file**
- **Edit current remote file** (read-write repositories only)
- **Show remote file changes**, **Commit remote file changes**, **Cancel remote file editing**

The ribbon icon toggles between the local file and its remote counterpart. The file and editor context menus also offer to open the matching remote file when a mapping applies. No hotkeys are assigned by default; add them in **Settings → Hotkeys**.

## Settings

- **GitHub fine-grained personal access token**: optional for public repositories. Includes a **Test connection** button.
- **Repositories**: display name, owner, repository name, branch, auto refresh, refresh interval and access mode (read-only or read-write) for each repository.
- **Display**: default view (reading or source), preserve scroll position, resolve relative images, resolve Markdown links.
- **Large file guard**: warn or block editing above a file size. Viewing is never blocked.
- **Stored drafts**: see and clear uncommitted drafts kept from closed tabs.
- **Local to remote path mappings**: vault folder (relative to the vault root), target repository and remote path prefix.

## Token

Create a fine-grained token in GitHub under **Settings → Developer settings → Personal access tokens → Fine-grained tokens**, and limit **Repository access** to the repositories you want to browse.

- **Browsing only**: `Contents: Read-only` and `Metadata: Read-only` are enough.
- **Editing and committing**: `Contents: Read and write` and `Metadata: Read-only`.

Public repositories can be browsed without a token, within GitHub's unauthenticated rate limit.

## Data and privacy

- **Network requests**: the plugin sends requests only to the GitHub REST API at `https://api.github.com`, to read repository trees, files and commits for the repositories you configure, to poll for new commits when auto refresh is on, and to create commits when you commit in read-write mode. Your token is sent only to `api.github.com`, in the `Authorization` header. **Open on GitHub** opens `github.com` in your browser. Rendered remote Markdown may display images from external URLs written in that file, like any Markdown note.
- **Token storage**: the token is kept in Obsidian's secret storage (available since Obsidian 1.11.4). It is not written to your vault notes or to the plugin's `data.json`.
- **Plugin data**: repository settings, path mappings, filter patterns and uncommitted drafts (the edited file content, up to 20 drafts) are stored in the plugin's `data.json` in your vault's plugin folder.
- **No telemetry**: nothing is sent anywhere other than GitHub, and no analytics are collected.

## Installation

### From the community plugin directory

1. Open **Settings → Community plugins** and turn off restricted mode if needed.
2. Select **Browse**, search for "GitHub Remote Live View" and install it.
3. Enable the plugin.

### Manual installation

1. Download `main.js`, `manifest.json` and `styles.css` from the latest release.
2. Create the folder `<your vault>/.obsidian/plugins/github-remote-live-view/` and copy the three files into it.
3. Reload the app and enable the plugin in **Settings → Community plugins**.

## Development

```bash
npm install
npm run build   # type-check and bundle main.js
npm test        # unit tests
```

## License

[MIT](LICENSE)
