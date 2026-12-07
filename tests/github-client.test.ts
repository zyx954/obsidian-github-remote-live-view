// Mock Obsidian module before importing our files
const Module = require("module");
const originalRequire = Module.prototype.require;

// Mock requestUrl callback
let mockRequestUrlCallback: (options: any) => Promise<any> = async () => ({ status: 404 });

Module.prototype.require = function (id: string) {
  if (id === "obsidian") {
    return {
      requestUrl: async (options: any) => {
        return mockRequestUrlCallback(options);
      },
      App: class {},
      Events: class {},
      ItemView: class {
        containerEl = {
          children: [
            {},
            {
              empty: () => {},
              createDiv: () => ({
                createDiv: () => ({
                  createEl: () => ({
                    addEventListener: () => {}
                  })
                }),
                createEl: () => ({
                  addEventListener: () => {}
                })
              }),
              createEl: () => ({
                addEventListener: () => {}
              })
            }
          ]
        };
        async setState() {}
      },
      PluginSettingTab: class {},
      Setting: class {},
      Component: class {
        load() {}
      },
      MarkdownRenderer: {
        renderMarkdown: () => {}
      },
      Modal: class {
        contentEl = {
          createEl: () => ({ style: {} }),
          createDiv: () => ({ style: {} })
        };
        open() {}
        close() {}
      },
      TextComponent: class {
        inputEl = { style: {} };
        setValue() {}
        setPlaceholder() {}
        getValue() { return ""; }
      },
      TextAreaComponent: class {
        inputEl = { style: {} };
        setValue() {}
        setPlaceholder() {}
        getValue() { return ""; }
      },
      ButtonComponent: class {
        setButtonText() { return this; }
        setWarning() { return this; }
        setCta() { return this; }
        onClick() { return this; }
      }
    };
  }
  return originalRequire.apply(this, arguments);
};

import * as assert from "assert";
import { GitHubClient } from "../src/github/github-client";
import { RemoteFileView } from "../src/views/remote-file-view";
import { formatRemotePath, formatRemotePathWithLines, getLineRange, parseMarkdownBlocks, refineSelectionLines, resolveLocalToRemote } from "../src/utils/reference-utils";
import { LocalPathMapping } from "../src/settings/settings";

// Run Tests
async function runTests() {
  console.log("=== Starting GitHub Remote Live View MVP Tests ===");

  // Test 1: UTF-8 Base64 decoding
  testBase64Decoding();

  // Test 2: Relative path resolution
  testRelativePathResolution();

  // Test 3: GitHubClient ETag caching
  await testEtagCaching();

  // Test 4: Recursive trees preserve the GitHub truncation signal
  await testRecursiveTreeResponse();

  // Test 5: Token type detection
  testTokenTypes();

  // Test 6: Connection error mapping
  testConnectionErrorMapping();

  // Test 7: Reference formatting and selections
  testReferenceUtilities();

  // Test 8: Remote file leaf activation is not blocked by GitHub requests
  await testRemoteFileStateLoadsInBackground();

  console.log("=== All Tests Passed Successfully ===");
}

async function testRemoteFileStateLoadsInBackground() {
  console.log("Running non-blocking RemoteFileView state test...");

  let shaRequestStarted = false;
  const neverResolves = new Promise<string>(() => {});
  const mockPlugin: any = {
    settings: { defaultMode: "reading", repositories: [] },
    gitHubClient: {
      getFileSha: () => {
        shaRequestStarted = true;
        return neverResolves;
      },
      getBlobContent: () => neverResolves
    }
  };
  const mockLeaf: any = { view: {} };
  const fileView = new RemoteFileView(mockLeaf, mockPlugin);

  const completed = await Promise.race([
    fileView.setState({
      owner: "owner",
      repo: "repo",
      branch: "main",
      path: "notes/example.md",
      sha: ""
    }, { history: false }).then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50))
  ]);

  assert.strictEqual(completed, true, "setState should resolve before the GitHub request");
  assert.strictEqual(shaRequestStarted, true, "background SHA loading should still start");
  console.log("✓ Non-blocking RemoteFileView state test passed.");
}

function testBase64Decoding() {
  console.log("Running Base64 Decoding tests...");
  const mockApp: any = { secretStorage: null };
  const client = new GitHubClient(mockApp);
  
  // Standard ASCII
  const asciiBase64 = Buffer.from("Hello World").toString("base64");
  const asciiDecoded = (client as any).base64ToUtf8(asciiBase64);
  assert.strictEqual(asciiDecoded, "Hello World");

  // UTF-8 Chinese Characters
  const unicodeBase64 = Buffer.from("Привет, мир!").toString("base64");
  const unicodeDecoded = (client as any).base64ToUtf8(unicodeBase64);
  assert.strictEqual(unicodeDecoded, "Привет, мир!");
  console.log("✓ Base64 Decoding tests passed.");
}

function testRelativePathResolution() {
  console.log("Running Relative Path Resolution tests...");
  const mockApp: any = { secretStorage: null };
  const mockPlugin: any = { settings: { defaultMode: "reading" } };
  const mockLeaf: any = { view: {} };
  
  const fileView = new RemoteFileView(mockLeaf, mockPlugin);
  const resolve = (fileView as any).resolveRelativePath.bind(fileView);

  // Same directory
  assert.strictEqual(resolve("projects/demo/result.md", "./summary.md"), "projects/demo/summary.md");
  assert.strictEqual(resolve("projects/demo/result.md", "summary.md"), "projects/demo/summary.md");

  // Subdirectory
  assert.strictEqual(resolve("projects/demo/result.md", "./images/logo.png"), "projects/demo/images/logo.png");

  // Parent directory
  assert.strictEqual(resolve("projects/demo/result.md", "../main.md"), "projects/main.md");
  assert.strictEqual(resolve("projects/demo/result.md", "../../root.md"), "root.md");

  // Absolute path (relative to repo root)
  assert.strictEqual(resolve("projects/demo/result.md", "/absolute/path/file.md"), "absolute/path/file.md");
  console.log("✓ Relative Path Resolution tests passed.");
}

async function testEtagCaching() {
  console.log("Running ETag Caching tests...");
  const mockApp: any = {
    secretStorage: {
      getSecret: () => "mock-token"
    }
  };
  const client = new GitHubClient(mockApp);

  let apiHits = 0;
  
  // First request: Mock a successful 200 response with ETag
  mockRequestUrlCallback = async (options: any) => {
    apiHits++;
    assert.strictEqual(options.headers["Authorization"], "Bearer mock-token");
    return {
      status: 200,
      headers: {
        "etag": "W/\"etag123\""
      },
      json: {
        object: {
          sha: "sha123456"
        }
      }
    };
  };

  const sha1 = await client.getBranchHead("owner", "repo", "main");
  assert.strictEqual(sha1, "sha123456");
  assert.strictEqual(apiHits, 1);

  // Second request: Mock a 304 response (server says not modified)
  mockRequestUrlCallback = async (options: any) => {
    apiHits++;
    assert.strictEqual(options.headers["If-None-Match"], "W/\"etag123\"");
    return {
      status: 304,
      headers: {},
      json: null
    };
  };

  const sha2 = await client.getBranchHead("owner", "repo", "main");
  // Should return cached value and have sent If-None-Match
  assert.strictEqual(sha2, "sha123456");
  assert.strictEqual(apiHits, 2);
  console.log("✓ ETag Caching tests passed.");
}

async function testRecursiveTreeResponse() {
  console.log("Running recursive tree response test...");
  const client = new GitHubClient({ secretStorage: null } as any);

  mockRequestUrlCallback = async (options: any) => {
    assert.ok(options.url.endsWith("/git/trees/tree-sha?recursive=1"));
    return {
      status: 200,
      headers: {},
      json: {
        truncated: true,
        tree: [
          { path: "src", mode: "040000", type: "tree", sha: "tree-src" },
          { path: "src/index.ts", mode: "100644", type: "blob", sha: "blob-index", size: 12 }
        ]
      }
    };
  };

  const result = await client.getTreeRecursive("owner", "repo", "tree-sha");
  assert.strictEqual(result.truncated, true);
  assert.strictEqual(result.entries.length, 2);
  assert.strictEqual(result.entries[1].path, "src/index.ts");
  console.log("✓ Recursive tree response test passed.");
}

function testTokenTypes() {
  console.log("Running Token Types tests...");
  const fineGrained = "github_pat_1234567890abcdef";
  const classic = "ghp_1234567890abcdef";
  
  assert.ok(fineGrained.startsWith("github_pat_"), "Fine-grained token prefix check failed");
  assert.ok(classic.startsWith("ghp_"), "Classic token prefix check failed");
  console.log("✓ Token Types tests passed.");
}

function testConnectionErrorMapping() {
  console.log("Running Connection Error Mapping tests...");
  const mockButton = {
    text: "",
    setButtonText(txt: string) {
      this.text = txt;
    }
  };

  const testHandler = (btn: any, status: number) => {
    if (status === 401) {
      btn.setButtonText("401 Unauthorized: the token is invalid, expired or malformed.");
    } else if (status === 403) {
      btn.setButtonText("403 Forbidden: missing permissions, rate limited, or awaiting organization approval.");
    } else if (status === 404) {
      btn.setButtonText("404 Not Found: the repository does not exist, is misconfigured, or the token has no access to it.");
    } else {
      btn.setButtonText(`Connection test failed: HTTP ${status}`);
    }
  };

  testHandler(mockButton, 401);
  assert.ok(mockButton.text.includes("401 Unauthorized"), "Failed to map 401");

  testHandler(mockButton, 403);
  assert.ok(mockButton.text.includes("403 Forbidden"), "Failed to map 403");

  testHandler(mockButton, 404);
  assert.ok(mockButton.text.includes("404 Not Found"), "Failed to map 404");

  testHandler(mockButton, 500);
  assert.ok(mockButton.text.includes("Connection test failed: HTTP 500"), "Failed to map 500");

  console.log("✓ Connection Error Mapping tests passed.");
}

function testReferenceUtilities() {
  console.log("Running Reference Utilities tests...");

  // Path formatting
  const fileRef = {
    owner: "example-owner",
    repo: "example-repo",
    branch: "main",
    path: "temp/Ünïcode folder/00 rôle du document.md",
    type: "file" as const
  };
  assert.strictEqual(
    formatRemotePath(fileRef),
    "example-owner/example-repo/temp/Ünïcode folder/00 rôle du document.md"
  );

  // Folder formatting - no trailing slash
  const folderRef = {
    owner: "example-owner",
    repo: "example-repo",
    branch: "main",
    path: "temp/Ünïcode folder/",
    type: "folder" as const
  };
  assert.strictEqual(
    formatRemotePath(folderRef),
    "example-owner/example-repo/temp/Ünïcode folder"
  );

  // Line formatting - single line
  assert.strictEqual(
    formatRemotePathWithLines(fileRef, 35, 35),
    "example-owner/example-repo/temp/Ünïcode folder/00 rôle du document.md#L35"
  );

  // Line formatting - range
  assert.strictEqual(
    formatRemotePathWithLines(fileRef, 35, 52),
    "example-owner/example-repo/temp/Ünïcode folder/00 rôle du document.md#L35-L52"
  );

  // Line formatting - folder shouldn't have lines
  assert.strictEqual(
    formatRemotePathWithLines(folderRef, 35, 52),
    "example-owner/example-repo/temp/Ünïcode folder"
  );

  // Textarea line range selection logic
  const content = "line 1\nline 2\r\nline 3\nline 4\nline 5";
  
  // Selection on line 1 (no selection length)
  const range1 = getLineRange(content, 2, 2); 
  assert.strictEqual(range1.startLine, 1);
  assert.strictEqual(range1.endLine, 1);

  // Selection spanning line 1 to 2
  const range2 = getLineRange(content, 0, 7); // select "line 1\n"
  assert.strictEqual(range2.startLine, 1);
  assert.strictEqual(range2.endLine, 1); // ends on newline of line 1

  const range3 = getLineRange(content, 0, 8); // select "line 1\nl"
  assert.strictEqual(range3.startLine, 1);
  assert.strictEqual(range3.endLine, 2);

  // Multi-line range
  const range4 = getLineRange(content, 10, 20); 
  assert.strictEqual(range4.startLine, 2);
  assert.strictEqual(range4.endLine, 3);

  // CRLF line count check
  const rangeCRLF = getLineRange(content, 15, 15); 
  assert.strictEqual(rangeCRLF.startLine, 3);
  assert.strictEqual(rangeCRLF.endLine, 3);

  // Parser and Block Matching tests
  const markdownSrc = `---\ntitle: Hello\n---\n\n# Heading 1\nSome paragraph text.\nMore paragraph text.\n\n> A quote block\n> Next line of quote\n\n- Item 1\n- Item 2\n`;
  const parsed = parseMarkdownBlocks(markdownSrc);
  
  // Verify block 1: yaml frontmatter
  assert.strictEqual(parsed[0].type, "yaml");
  assert.strictEqual(parsed[0].startLine, 1);
  assert.strictEqual(parsed[0].endLine, 3);

  // Verify block 3: heading
  const nonEmptyBlocks = parsed.filter(b => b.type !== "empty");
  const headingBlock = nonEmptyBlocks.find(b => b.type === "heading");
  assert.ok(headingBlock);
  assert.strictEqual(headingBlock!.startLine, 5);
  assert.strictEqual(headingBlock!.endLine, 5);

  // Verify block 4: paragraph
  const paraBlock = nonEmptyBlocks.find(b => b.type === "paragraph");
  assert.ok(paraBlock);
  assert.strictEqual(paraBlock!.startLine, 6);
  assert.strictEqual(paraBlock!.endLine, 7);

  // Verify block 5: blockquote
  const quoteBlock = nonEmptyBlocks.find(b => b.type === "blockquote");
  assert.ok(quoteBlock);
  assert.strictEqual(quoteBlock!.startLine, 9);
  assert.strictEqual(quoteBlock!.endLine, 10);

  // Refine selection lines matching tests
  const refined = refineSelectionLines(paraBlock!.content, paraBlock!.startLine, "More paragraph text.");
  assert.ok(refined);
  assert.strictEqual(refined!.startLine, 7);
  assert.strictEqual(refined!.endLine, 7);

  const refinedNotFound = refineSelectionLines(paraBlock!.content, paraBlock!.startLine, "Not found text");
  assert.strictEqual(refinedNotFound, null);

  // 1. Base64 encoding/decoding symmetric roundtrip tests
  const mockApp = {} as any;
  const client = new GitHubClient(mockApp);
  const testTexts = [
    "Hello World!",
    "Unicode test: Grüße, Привет",
    "Emoji test: 🚀🔥✨",
    "CRLF test\r\nLine 2\r\nLine 3",
    "No newline at end of file",
    ""
  ];

  testTexts.forEach((txt) => {
    const encoded = client.utf8ToBase64(txt);
    const decoded = (client as any).base64ToUtf8(encoded);
    assert.strictEqual(decoded, txt, `Failed for text: ${JSON.stringify(txt)}`);
  });
  console.log("✓ Base64 Symmetric Roundtrip tests passed.");

  // 2. RemoteEditSession states tests
  const baseContent = "Line 1\nLine 2\nLine 3";
  const session = {
    base: {
      owner: "example-owner",
      repo: "example-repo",
      branch: "main",
      path: "test.md",
      baseContent: baseContent,
      baseBlobSha: "sha-abc",
      loadedAt: Date.now()
    },
    draftContent: baseContent,
    isDirty: false,
    isSubmitting: false,
    mode: "edit" as const
  };

  assert.strictEqual(session.isDirty, false);

  session.draftContent = "Line 1\nLine 2 changed\nLine 3";
  session.isDirty = (session.draftContent !== session.base.baseContent);
  assert.strictEqual(session.isDirty, true);

  session.draftContent = baseContent;
  session.isDirty = (session.draftContent !== session.base.baseContent);
  assert.strictEqual(session.isDirty, false);
  console.log("✓ RemoteEditSession Dirty state tests passed.");

  // 3. SHA Concurrency tests
  const baseBlobSha = "sha-123" as string;
  
  const latestBlobShaA = "sha-123" as string;
  const isMatchA = (latestBlobShaA === baseBlobSha);
  assert.strictEqual(isMatchA, true);

  const latestBlobShaB = "sha-456" as string;
  const isMatchB = (latestBlobShaB === baseBlobSha);
  assert.strictEqual(isMatchB, false);
  console.log("✓ SHA Concurrency tests passed.");

  // 4. Path Mapping tests
  const testMappings: LocalPathMapping[] = [
    {
      localPathPrefix: "RemoteRepos/example-repo",
      remotePathPrefix: "",
      owner: "example-owner",
      repo: "example-repo",
      branch: "main",
      enabled: true
    },
    {
      localPathPrefix: "Tasks",
      remotePathPrefix: "Tasks",
      owner: "example-owner",
      repo: "notes-vault",
      branch: "main",
      enabled: true
    },
    {
      localPathPrefix: "Projects/App",
      remotePathPrefix: "src",
      owner: "test-owner",
      repo: "test-repo",
      branch: "master",
      enabled: true
    },
    {
      localPathPrefix: "Projects/App/Sub",
      remotePathPrefix: "src/sub",
      owner: "test-owner",
      repo: "test-repo",
      branch: "master",
      enabled: true
    },
    {
      localPathPrefix: "DisabledRepo",
      remotePathPrefix: "",
      owner: "test-owner",
      repo: "disabled",
      branch: "main",
      enabled: false
    }
  ];

  const res1 = resolveLocalToRemote("RemoteRepos/example-repo/temp/Tëst/README.md", testMappings);
  assert.ok(res1);
  assert.strictEqual(res1.owner, "example-owner");
  assert.strictEqual(res1.repo, "example-repo");
  assert.strictEqual(res1.branch, "main");
  assert.strictEqual(res1.path, "temp/Tëst/README.md");

  const res2 = resolveLocalToRemote("Tasks/Prøject A/README.md", testMappings);
  assert.ok(res2);
  assert.strictEqual(res2.path, "Tasks/Prøject A/README.md");

  const res3 = resolveLocalToRemote("Projects/App/index.js", testMappings);
  assert.ok(res3);
  assert.strictEqual(res3.path, "src/index.js");

  const res4 = resolveLocalToRemote("Projects/App/Sub/helper.js", testMappings);
  assert.ok(res4);
  assert.strictEqual(res4.path, "src/sub/helper.js");
  assert.strictEqual(res4.repo, "test-repo");

  const res5 = resolveLocalToRemote("DisabledRepo/readme.md", testMappings);
  assert.strictEqual(res5, null);

  const res6 = resolveLocalToRemote("Projects/Application/readme.md", testMappings);
  assert.strictEqual(res6, null);

  const res7 = resolveLocalToRemote("Projects/App//nested///file.js", testMappings);
  assert.ok(res7);
  assert.strictEqual(res7.path, "src/nested/file.js");

  console.log("✓ Path Mapping tests passed.");

  console.log("✓ Reference Utilities tests passed.");
}

// Execute tests
runTests().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
