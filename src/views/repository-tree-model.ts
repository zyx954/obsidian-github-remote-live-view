export type RemoteTreeNodeType = "tree" | "blob";

export interface RemoteTreeEntryLike {
  path: string;
  type: RemoteTreeNodeType;
  sha: string;
  size?: number;
}

export interface RemoteTreeNode {
  name: string;
  path: string;
  type: RemoteTreeNodeType;
  sha: string;
  size?: number;
  loaded?: boolean;
  children?: RemoteTreeNode[];
  isExpanded?: boolean;
}

export type RemoteTreeSearchMode = "name" | "folder-scope";

export function normalizeRemoteSearchText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().trim();
}

export function remoteNodeNameMatches(node: RemoteTreeNode, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  return normalizeRemoteSearchText(node.name).includes(normalizedQuery);
}

export function remoteNodeContainsMatch(
  node: RemoteTreeNode,
  normalizedQuery: string,
  mode: RemoteTreeSearchMode,
  isHidden: (node: RemoteTreeNode) => boolean = () => false
): boolean {
  if (isHidden(node)) return false;

  const ownMatch = mode === "name"
    ? remoteNodeNameMatches(node, normalizedQuery)
    : node.type === "tree" && remoteNodeNameMatches(node, normalizedQuery);

  if (ownMatch) return true;
  return (node.children || []).some((child) =>
    remoteNodeContainsMatch(child, normalizedQuery, mode, isHidden)
  );
}

export function collectExpandedRemotePaths(nodes: RemoteTreeNode[]): Set<string> {
  const expanded = new Set<string>();
  const visit = (items: RemoteTreeNode[]) => {
    for (const item of items) {
      if (item.type === "tree" && item.isExpanded) expanded.add(item.path);
      if (item.children?.length) visit(item.children);
    }
  };
  visit(nodes);
  return expanded;
}

export function collapseRemoteTree(nodes: RemoteTreeNode[]): void {
  for (const node of nodes) {
    node.isExpanded = false;
    if (node.children?.length) collapseRemoteTree(node.children);
  }
}

export function sortRemoteTree(nodes: RemoteTreeNode[]): void {
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === "tree" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  for (const node of nodes) {
    if (node.children?.length) sortRemoteTree(node.children);
  }
}

export function buildRemoteTreeFromRecursiveEntries(
  entries: RemoteTreeEntryLike[],
  expandedPaths: Set<string> = new Set()
): RemoteTreeNode[] {
  const nodesByPath = new Map<string, RemoteTreeNode>();

  const sortedEntries = [...entries]
    .filter((entry) => entry.path.trim().length > 0)
    .sort((a, b) => {
      const depthDifference = a.path.split("/").length - b.path.split("/").length;
      if (depthDifference !== 0) return depthDifference;
      if (a.type !== b.type) return a.type === "tree" ? -1 : 1;
      return a.path.localeCompare(b.path);
    });

  for (const entry of sortedEntries) {
    const cleanPath = entry.path.replace(/^\/+|\/+$/g, "");
    if (!cleanPath) continue;

    const name = cleanPath.split("/").pop() || cleanPath;
    nodesByPath.set(cleanPath, {
      name,
      path: cleanPath,
      type: entry.type,
      sha: entry.sha,
      size: entry.size,
      loaded: entry.type === "tree",
      children: entry.type === "tree" ? [] : undefined,
      isExpanded: entry.type === "tree" && expandedPaths.has(cleanPath)
    });
  }

  const roots: RemoteTreeNode[] = [];
  for (const node of nodesByPath.values()) {
    const separatorIndex = node.path.lastIndexOf("/");
    if (separatorIndex === -1) {
      roots.push(node);
      continue;
    }

    const parentPath = node.path.slice(0, separatorIndex);
    const parent = nodesByPath.get(parentPath);
    if (parent?.type === "tree") {
      parent.children = parent.children || [];
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  sortRemoteTree(roots);
  return roots;
}
