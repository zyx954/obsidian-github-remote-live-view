import { requestUrl, RequestUrlResponse, App } from "obsidian";

export interface GitHubTreeEntry {
  path: string;
  mode: string;
  type: "tree" | "blob";
  sha: string;
  size?: number;
}

export interface GitHubRecursiveTreeResult {
  entries: GitHubTreeEntry[];
  truncated: boolean;
}

interface GitHubRefData {
  object: { sha: string };
}

interface GitHubCommitData {
  tree: { sha: string };
}

interface GitHubTreeData {
  tree: GitHubTreeEntry[];
  truncated?: boolean;
}

interface GitHubBlobData {
  content: string;
  encoding?: string;
}

interface GitHubContentsData {
  sha: string;
}

interface GitHubCommitListItem {
  commit?: {
    author?: { date?: string };
    committer?: { date?: string };
  };
}

interface GitHubUpdateData {
  commit: { sha: string };
  content: { sha: string };
}

export class GitHubClient {
  private app: App;
  private etagCache: Map<string, { etag: string; data: unknown }> = new Map();

  /** Upper bound for `etagCache`; the oldest entry is evicted once exceeded. */
  private static readonly ETAG_CACHE_LIMIT = 200;

  constructor(app: App) {
    this.app = app;
  }

  /** LRU read: touching an entry moves it to the most-recently-used position. */
  private getCached(url: string): { etag: string; data: unknown } | undefined {
    const cached = this.etagCache.get(url);
    if (cached === undefined) return undefined;
    this.etagCache.delete(url);
    this.etagCache.set(url, cached);
    return cached;
  }

  /** LRU write with eviction, so long sessions cannot grow the cache unbounded. */
  private setCached(url: string, etag: string, data: unknown) {
    if (this.etagCache.has(url)) {
      this.etagCache.delete(url);
    }
    this.etagCache.set(url, { etag, data });
    while (this.etagCache.size > GitHubClient.ETAG_CACHE_LIMIT) {
      const oldest = this.etagCache.keys().next().value;
      if (oldest === undefined) break;
      this.etagCache.delete(oldest);
    }
  }

  private async getToken(): Promise<string | null> {
    try {
      if (this.app.secretStorage) {
        return this.app.secretStorage.getSecret("github-remote-live-view-token");
      }
    } catch (e) {
      console.warn("Failed to read from SecretStorage:", e);
    }
    return null;
  }

  private async request(
    url: string,
    method = "GET",
    headers: Record<string, string> = {},
    body?: string
  ): Promise<RequestUrlResponse> {
    const token = await this.getToken();
    const reqHeaders: Record<string, string> = {
      "Accept": "application/vnd.github.v3+json",
      "User-Agent": "Obsidian-GitHub-Remote-Live-View",
      ...headers
    };

    if (token && token.trim() !== "") {
      reqHeaders["Authorization"] = `Bearer ${token.trim()}`;
    }

    try {
      const response = await requestUrl({
        url,
        method,
        headers: reqHeaders,
        body,
        throw: false // Do not throw on non-2xx status so we can handle 304 and errors gracefully
      });
      return response;
    } catch (error) {
      console.error("Network request failed:", error);
      throw error;
    }
  }

  /**
   * Clears the in-memory ETag cache.
   */
  public clearCache() {
    this.etagCache.clear();
  }

  /**
   * Fetches the latest commit SHA for a branch.
   */
  async getBranchHead(owner: string, repo: string, branch: string): Promise<string> {
    const url = `https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${branch}`;
    
    // Check ETag cache
    const cached = this.getCached(url);
    const headers: Record<string, string> = {};
    if (cached) {
      headers["If-None-Match"] = cached.etag;
    }

    const response = await this.request(url, "GET", headers);

    if (response.status === 304 && cached) {
      return (cached.data as GitHubRefData).object.sha;
    }

    if (response.status !== 200) {
      throw new Error(`GitHub API returned status ${response.status}: ${JSON.stringify(response.json || response.text)}`);
    }

    const data = response.json as GitHubRefData | null | undefined;
    if (!data || !data.object || !data.object.sha) {
      throw new Error("Invalid response from GitHub refs API");
    }

    const etag = response.headers["etag"] || response.headers["ETag"];
    if (etag) {
      this.setCached(url, etag, data);
    }

    return data.object.sha;
  }

  /**
   * Gets the root tree SHA for a given commit.
   */
  async getCommitTreeSha(owner: string, repo: string, commitSha: string): Promise<string> {
    const url = `https://api.github.com/repos/${owner}/${repo}/git/commits/${commitSha}`;
    
    const cached = this.getCached(url);
    const headers: Record<string, string> = {};
    if (cached) {
      headers["If-None-Match"] = cached.etag;
    }

    const response = await this.request(url, "GET", headers);

    if (response.status === 304 && cached) {
      return (cached.data as GitHubCommitData).tree.sha;
    }

    if (response.status !== 200) {
      throw new Error(`GitHub API returned status ${response.status}: ${JSON.stringify(response.json || response.text)}`);
    }

    const data = response.json as GitHubCommitData | null | undefined;
    if (!data || !data.tree || !data.tree.sha) {
      throw new Error("Invalid response from GitHub commits API");
    }

    const etag = response.headers["etag"] || response.headers["ETag"];
    if (etag) {
      this.setCached(url, etag, data);
    }

    return data.tree.sha;
  }

  /**
   * Fetches tree nodes for a given tree SHA (non-recursive).
   */
  async getTree(owner: string, repo: string, treeSha: string): Promise<GitHubTreeEntry[]> {
    const url = `https://api.github.com/repos/${owner}/${repo}/git/trees/${treeSha}`;
    
    const cached = this.getCached(url);
    const headers: Record<string, string> = {};
    if (cached) {
      headers["If-None-Match"] = cached.etag;
    }

    const response = await this.request(url, "GET", headers);

    if (response.status === 304 && cached) {
      return (cached.data as GitHubTreeData).tree;
    }

    if (response.status !== 200) {
      throw new Error(`GitHub API returned status ${response.status}: ${JSON.stringify(response.json || response.text)}`);
    }

    const data = response.json as GitHubTreeData | null | undefined;
    if (!data || !Array.isArray(data.tree)) {
      throw new Error("Invalid response from GitHub trees API");
    }

    const etag = response.headers["etag"] || response.headers["ETag"];
    if (etag) {
      this.setCached(url, etag, data);
    }

    return data.tree;
  }

  /**
   * Fetches a flat recursive tree for repository-wide search. GitHub may mark
   * very large responses as truncated; callers must surface that limitation.
   */
  async getTreeRecursive(
    owner: string,
    repo: string,
    treeSha: string
  ): Promise<GitHubRecursiveTreeResult> {
    const url = `https://api.github.com/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`;

    const cached = this.getCached(url);
    const headers: Record<string, string> = {};
    if (cached) {
      headers["If-None-Match"] = cached.etag;
    }

    const response = await this.request(url, "GET", headers);

    if (response.status === 304 && cached) {
      const cachedTree = cached.data as GitHubTreeData;
      return {
        entries: cachedTree.tree,
        truncated: cachedTree.truncated === true
      };
    }

    if (response.status !== 200) {
      throw new Error(`GitHub API returned status ${response.status}: ${JSON.stringify(response.json || response.text)}`);
    }

    const data = response.json as GitHubTreeData | null | undefined;
    if (!data || !Array.isArray(data.tree)) {
      throw new Error("Invalid response from GitHub recursive trees API");
    }

    const etag = response.headers["etag"] || response.headers["ETag"];
    if (etag) {
      this.setCached(url, etag, data);
    }

    return {
      entries: data.tree,
      truncated: data.truncated === true
    };
  }

  /**
   * Fetches the raw content of a blob (file) by SHA and decodes it.
   */
  async getBlobContent(owner: string, repo: string, blobSha: string): Promise<string> {
    const url = `https://api.github.com/repos/${owner}/${repo}/git/blobs/${blobSha}`;
    
    const cached = this.getCached(url);
    const headers: Record<string, string> = {};
    if (cached) {
      headers["If-None-Match"] = cached.etag;
    }

    const response = await this.request(url, "GET", headers);

    if (response.status === 304 && cached) {
      return cached.data as string;
    }

    if (response.status !== 200) {
      throw new Error(`GitHub API returned status ${response.status}: ${JSON.stringify(response.json || response.text)}`);
    }

    const data = response.json as GitHubBlobData | null | undefined;
    if (!data || typeof data.content !== "string") {
      throw new Error("Invalid response from GitHub blobs API");
    }

    const encoding = data.encoding;
    let content: string;
    if (encoding === "base64") {
      // Decode base64 to string handling UTF-8 correctly
      const base64Clean = data.content.replace(/\s/g, "");
      content = this.base64ToUtf8(base64Clean);
    } else {
      content = data.content;
    }

    const etag = response.headers["etag"] || response.headers["ETag"];
    if (etag) {
      this.setCached(url, etag, content);
    }

    return content;
  }

  private base64ToUtf8(base64: string): string {
    // In Node/Electron environments, Buffer is available. But in browser-like environment:
    if (typeof Buffer !== "undefined") {
      return Buffer.from(base64, "base64").toString("utf8");
    }
    // Fallback using standard browser APIs
    const binString = atob(base64);
    const bytes = new Uint8Array(binString.length);
    for (let i = 0; i < binString.length; i++) {
      bytes[i] = binString.charCodeAt(i);
    }
    return new TextDecoder("utf-8").decode(bytes);
  }

  public utf8ToBase64(str: string): string {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(str, "utf8").toString("base64");
    }
    const bytes = new TextEncoder().encode(str);
    let binString = "";
    for (let i = 0; i < bytes.length; i++) {
      binString += String.fromCharCode(bytes[i]);
    }
    return btoa(binString);
  }

  /**
   * Queries the latest Blob SHA of a file on a branch (without caching)
   */
  async getFileSha(owner: string, repo: string, branch: string, path: string): Promise<string> {
    const cleanPath = path.replace(/^\/+/g, "");
    const url = `https://api.github.com/repos/${owner}/${repo}/contents/${cleanPath}?ref=${branch}`;
    const response = await this.request(url, "GET");
    
    if (response.status === 404) {
      throw new Error("File not found");
    }
    
    if (response.status !== 200) {
      throw new Error(`GitHub API returned status ${response.status}: ${JSON.stringify(response.json || response.text)}`);
    }
    
    const data = response.json as GitHubContentsData | null | undefined;
    if (!data || typeof data.sha !== "string") {
      throw new Error("Invalid response from GitHub contents API");
    }
    
    return data.sha;
  }

  /**
   * Fetches the last commit time for a specific file.
   */
  async getFileLastCommitTime(owner: string, repo: string, branch: string, path: string): Promise<string> {
    const cleanPath = path.replace(/^\/+/g, "");
    const url = `https://api.github.com/repos/${owner}/${repo}/commits?path=${encodeURIComponent(cleanPath)}&sha=${encodeURIComponent(branch)}&page=1&per_page=1`;
    const response = await this.request(url, "GET");
    if (response.status !== 200) {
      throw new Error(`GitHub API returned status ${response.status} when fetching file commit time`);
    }
    const data = response.json as unknown;
    if (Array.isArray(data) && data.length > 0) {
      const first = data[0] as GitHubCommitListItem;
      return first.commit?.author?.date || first.commit?.committer?.date || "";
    }
    return "";
  }

  /**
   * Updates an existing file content on a branch and creates a remote Commit
   */
  async updateFile(
    owner: string,
    repo: string,
    branch: string,
    path: string,
    content: string,
    message: string,
    sha: string
  ): Promise<{ commitSha: string; blobSha: string }> {
    const cleanPath = path.replace(/^\/+/g, "");
    const url = `https://api.github.com/repos/${owner}/${repo}/contents/${cleanPath}`;
    const base64Content = this.utf8ToBase64(content);
    const body = JSON.stringify({
      message,
      content: base64Content,
      sha,
      branch
    });
    
    const response = await this.request(url, "PUT", { "Content-Type": "application/json" }, body);
    
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(`GitHub API returned status ${response.status}: ${JSON.stringify(response.json || response.text)}`);
    }
    
    const data = response.json as GitHubUpdateData | null | undefined;
    if (!data || !data.commit || !data.commit.sha || !data.content || !data.content.sha) {
      throw new Error("Invalid response from GitHub update contents API");
    }
    
    return {
      commitSha: data.commit.sha,
      blobSha: data.content.sha
    };
  }
}
