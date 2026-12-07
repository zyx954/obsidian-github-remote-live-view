// Mock Obsidian module before importing our files
class MockTFileBase {}
const Module = require("module");
const originalRequire = Module.prototype.require;
Module.prototype.require = function (id: string) {
  if (id === "obsidian") {
    return {
      Notice: class {},
      TFile: MockTFileBase
    };
  }
  return originalRequire.apply(this, arguments);
};

import assert from "assert";
import type { App, TFile } from "obsidian";
import { resolveRemoteToLocal, RemoteResourceReference } from "../src/utils/reference-utils";
import { LocalPathMapping } from "../src/settings/settings";
import { compareLocalAndRemote } from "../src/utils/local-comparison";

const mappings: LocalPathMapping[] = [
  { enabled: true, owner: "test", repo: "test", branch: "main", localPathPrefix: "Root", remotePathPrefix: "" },
  { enabled: true, owner: "test", repo: "test", branch: "main", localPathPrefix: "Deep/Docs", remotePathPrefix: "docs/deep" },
  { enabled: true, owner: "test", repo: "test", branch: "main", localPathPrefix: "Docs", remotePathPrefix: "docs" },
  { enabled: false, owner: "test", repo: "test", branch: "main", localPathPrefix: "Disabled", remotePathPrefix: "disabled" },
];

// Test longest prefix mapping
const ref1: RemoteResourceReference = { owner: "test", repo: "test", branch: "main", path: "docs/deep/file.md", type: "file" };
assert.strictEqual(resolveRemoteToLocal(ref1, mappings), "Deep/Docs/file.md"); // "docs/deep" matches before "docs"

const ref2: RemoteResourceReference = { owner: "test", repo: "test", branch: "main", path: "docs/file.md", type: "file" };
assert.strictEqual(resolveRemoteToLocal(ref2, mappings), "Docs/file.md");

const ref3: RemoteResourceReference = { owner: "test", repo: "test", branch: "main", path: "other/file.md", type: "file" };
assert.strictEqual(resolveRemoteToLocal(ref3, mappings), "Root/other/file.md");

const refDisabled: RemoteResourceReference = { owner: "test", repo: "test", branch: "main", path: "disabled/file.md", type: "file" };
assert.strictEqual(resolveRemoteToLocal(refDisabled, mappings), "Root/disabled/file.md"); // Falls back to empty prefix

const refUnmapped: RemoteResourceReference = { owner: "test2", repo: "test", branch: "main", path: "file.md", type: "file" };
assert.strictEqual(resolveRemoteToLocal(refUnmapped, mappings), null); // Different owner

// Path with space and Chinese
const refSpace: RemoteResourceReference = { owner: "test", repo: "test", branch: "main", path: "docs/ün icode/tëst file.md", type: "file" };
assert.strictEqual(resolveRemoteToLocal(refSpace, mappings), "Docs/ün icode/tëst file.md");

// Test local comparison logic
class MockTFile extends MockTFileBase {
  path: string;
  extension: string;
  constructor(path: string) {
    super();
    this.path = path;
    this.extension = path.split('.').pop() || "";
  }
}

const mockFiles: Record<string, string> = {
  "Docs/file.md": "Line 1\nLine 2\n",
  "Docs/crlf.md": "Line 1\r\nLine 2\r\n",
  "Docs/empty.md": "",
  "Docs/ün icode/tëst file.md": "Это текст\nна русском",
  "Docs/image.png": "binarydata"
};

const mockApp = {
  vault: {
    getAbstractFileByPath: (path: string) => {
      // simulate ../ escape rejection (Obsidian's getAbstractFileByPath handles this or returns null for invalid paths)
      if (path.includes("../")) return null;
      if (mockFiles.hasOwnProperty(path)) return new MockTFile(path);
      return null;
    },
    cachedRead: async (file: MockTFile) => {
      if (file.path === "Docs/error.md") throw new Error("Read error");
      return mockFiles[file.path] || "";
    }
  }
} as unknown as App;

(async () => {
  // Missing file
  assert.strictEqual(await compareLocalAndRemote(mockApp, "Docs/missing.md", "content"), "local-missing");

  // Unsupported (binary)
  assert.strictEqual(await compareLocalAndRemote(mockApp, "Docs/image.png", "content"), "unsupported");

  // Same content
  assert.strictEqual(await compareLocalAndRemote(mockApp, "Docs/file.md", "Line 1\nLine 2\n"), "same");

  // CRLF vs LF
  assert.strictEqual(await compareLocalAndRemote(mockApp, "Docs/crlf.md", "Line 1\nLine 2\n"), "same");

  // Different content
  assert.strictEqual(await compareLocalAndRemote(mockApp, "Docs/file.md", "Line 1\nLine 2"), "different");

  // Empty file
  assert.strictEqual(await compareLocalAndRemote(mockApp, "Docs/empty.md", ""), "same");
  assert.strictEqual(await compareLocalAndRemote(mockApp, "Docs/empty.md", " "), "different");

  // Chinese content
  assert.strictEqual(await compareLocalAndRemote(mockApp, "Docs/ün icode/tëst file.md", "Это текст\nна русском"), "same");

  // Path escape rejected
  assert.strictEqual(await compareLocalAndRemote(mockApp, "Docs/../../escape.md", "content"), "local-missing");

  console.log("✓ Local comparison tests passed.");
})();
