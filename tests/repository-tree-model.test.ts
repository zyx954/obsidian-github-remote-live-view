import assert from "assert";
import {
  buildRemoteTreeFromRecursiveEntries,
  collectExpandedRemotePaths,
  collapseRemoteTree,
  normalizeRemoteSearchText,
  remoteNodeContainsMatch,
  remoteNodeNameMatches
} from "../src/views/repository-tree-model";

console.log("=== Starting repository tree model tests ===");

const tree = buildRemoteTreeFromRecursiveEntries([
  { path: "src", type: "tree", sha: "tree-src" },
  { path: "src/views", type: "tree", sha: "tree-views" },
  { path: "src/views/Tree.ts", type: "blob", sha: "blob-tree" },
  { path: "src/index.ts", type: "blob", sha: "blob-index" },
  { path: "README.md", type: "blob", sha: "blob-readme" },
  { path: "docs", type: "tree", sha: "tree-docs" },
  { path: "docs/Überblick", type: "tree", sha: "tree-flow" },
  { path: "docs/Überblick/Ergebnis.md", type: "blob", sha: "blob-result" }
], new Set(["src"]));

assert.deepStrictEqual(tree.map((node) => node.name), ["docs", "src", "README.md"]);

const src = tree.find((node) => node.path === "src");
assert.ok(src);
assert.strictEqual(src!.isExpanded, true);
assert.deepStrictEqual(src!.children!.map((node) => node.name), ["views", "index.ts"]);

assert.strictEqual(normalizeRemoteSearchText("  ＴＲＥＥ  "), "tree");
assert.strictEqual(remoteNodeNameMatches(src!.children![0], "view"), true);
assert.strictEqual(remoteNodeContainsMatch(src!, "tree.ts", "name"), true);
assert.strictEqual(remoteNodeContainsMatch(src!, "missing", "name"), false);

const docs = tree.find((node) => node.path === "docs")!;
assert.strictEqual(remoteNodeContainsMatch(docs, "über", "folder-scope"), true);
assert.strictEqual(remoteNodeContainsMatch(docs, "ergebnis", "folder-scope"), false);
assert.strictEqual(remoteNodeContainsMatch(docs, "ergebnis", "name"), true);

const hiddenMatcher = (node: { name: string }) => node.name === "Überblick";
assert.strictEqual(remoteNodeContainsMatch(docs, "über", "folder-scope", hiddenMatcher), false);

assert.deepStrictEqual([...collectExpandedRemotePaths(tree)], ["src"]);
collapseRemoteTree(tree);
assert.deepStrictEqual([...collectExpandedRemotePaths(tree)], []);

console.log("✓ Repository tree model tests passed.");
