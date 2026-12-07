export interface RepositoryConfig {
  owner: string;
  repo: string;
  branch: string;
  displayName: string;
  autoRefresh: boolean;
  interval: number; // in seconds
  accessMode: "read-only" | "read-write";
}

export interface LocalPathMapping {
  localPathPrefix: string;
  remotePathPrefix: string;
  owner: string;
  repo: string;
  branch: string;
  enabled: boolean;
}

/**
 * An uncommitted remote edit that survived a tab close.
 * Persisted into data.json keyed by `owner/repo@branch:path`.
 */
export interface StoredDraft {
  owner: string;
  repo: string;
  branch: string;
  path: string;
  baseBlobSha: string;
  baseContent: string;
  draftContent: string;
  savedAt: number;
}

export const DRAFT_LIMIT = 20;

/** Identity of a stored draft: one draft per remote file on a given branch. */
export function draftKey(owner: string, repo: string, branch: string, path: string): string {
  return `${owner}/${repo}@${branch}:${path}`;
}

export interface RemoteLiveViewSettings {
  repositories: RepositoryConfig[];
  localMappings: LocalPathMapping[];
  defaultMode: "reading" | "source";
  preserveScroll: boolean;
  resolveImages: boolean;
  resolveLinks: boolean;
  largeFileConfirm: number; // in MB, warn before entering edit mode
  largeFileBlock: number; // in MB, refuse to enter edit mode
  drafts: Record<string, StoredDraft>;
  filterHidePatterns: string[];  // glob-like hide rules (e.g. ["node_modules", "*.lock"])
  filterShowExtensions: string[];  // empty = show all; non-empty = only show these extensions
  recentChangesCollapsed: boolean;
}

export const DEFAULT_SETTINGS: RemoteLiveViewSettings = {
  repositories: [],
  localMappings: [],
  defaultMode: "reading",
  preserveScroll: true,
  resolveImages: true,
  resolveLinks: true,
  largeFileConfirm: 1,
  largeFileBlock: 2,
  drafts: {},
  filterHidePatterns: ["node_modules", ".git"],
  filterShowExtensions: [],
  recentChangesCollapsed: false
};
