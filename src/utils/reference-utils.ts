import { Notice } from "obsidian";
import { LocalPathMapping } from "../settings/settings";

export interface RemoteResourceReference {
  owner: string;
  repo: string;
  branch: string;
  path: string;
  type: "file" | "folder";
}

export interface MarkdownBlock {
  type: "heading" | "paragraph" | "list" | "blockquote" | "callout" | "code" | "table" | "yaml" | "empty";
  startLine: number; // 1-based
  endLine: number;   // 1-based
  content: string;
}

/**
 * Formats a remote resource reference as {owner}/{repo}/{path}
 * Ensures no duplicate slashes or trailing slash for folders/files
 */
export function formatRemotePath(ref: RemoteResourceReference): string {
  const cleanPath = ref.path.replace(/^\/+|\/+$/g, "").replace(/\/+/g, "/");
  return `${ref.owner}/${ref.repo}/${cleanPath}`;
}

/**
 * Formats a remote file path with line numbers
 */
export function formatRemotePathWithLines(
  ref: RemoteResourceReference,
  startLine: number,
  endLine: number
): string {
  const basePath = formatRemotePath(ref);
  if (ref.type === "folder") {
    return basePath;
  }
  if (startLine === endLine) {
    return `${basePath}#L${startLine}`;
  }
  return `${basePath}#L${startLine}-L${endLine}`;
}

/**
 * Computes 1-based start and end line numbers from a textarea selection
 */
export function getLineRange(
  content: string,
  selectionStart: number,
  selectionEnd: number
): { startLine: number; endLine: number } {
  if (!content) {
    return { startLine: 1, endLine: 1 };
  }

  // Count newlines before selectionStart to find start line
  const beforeStart = content.substring(0, selectionStart);
  const startLine = beforeStart.split(/\r?\n/).length;

  const selectedText = content.substring(selectionStart, selectionEnd);
  const newlinesInSelection = (selectedText.match(/\n/g) || []).length;
  let endLine = startLine + newlinesInSelection;

  // If selection spans multiple lines and ends exactly on a newline,
  // do not include the next line
  if (selectionEnd > selectionStart && content[selectionEnd - 1] === "\n") {
    endLine--;
  }

  if (endLine < startLine) {
    endLine = startLine;
  }

  return { startLine, endLine };
}

/**
 * Copies text to the system clipboard using navigator.clipboard
 */
export async function copyTextToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch (err) {
    console.error("Failed to copy to clipboard:", err);
    throw err;
  }
}

/**
 * Parses markdown into sequential semantic blocks with line ranges
 */
export function parseMarkdownBlocks(content: string): MarkdownBlock[] {
  const lines = content.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  
  let i = 0;
  const totalLines = lines.length;
  
  // Check YAML Frontmatter first
  if (totalLines > 0 && lines[0] === "---") {
    let yamlEnd = -1;
    for (let j = 1; j < totalLines; j++) {
      if (lines[j] === "---") {
        yamlEnd = j;
        break;
      }
    }
    if (yamlEnd !== -1) {
      blocks.push({
        type: "yaml",
        startLine: 1,
        endLine: yamlEnd + 1,
        content: lines.slice(0, yamlEnd + 1).join("\n")
      });
      i = yamlEnd + 1;
    }
  }

  while (i < totalLines) {
    const line = lines[i];
    
    // Empty lines
    if (line.trim() === "") {
      blocks.push({
        type: "empty",
        startLine: i + 1,
        endLine: i + 1,
        content: line
      });
      i++;
      continue;
    }

    // Fenced Code Block
    if (line.trim().startsWith("```")) {
      const startLine = i + 1;
      let endLine = startLine;
      i++;
      while (i < totalLines) {
        if (lines[i].trim().startsWith("```")) {
          endLine = i + 1;
          i++;
          break;
        }
        i++;
      }
      if (endLine === startLine) {
        endLine = totalLines; // unclosed code block
      }
      blocks.push({
        type: "code",
        startLine,
        endLine,
        content: lines.slice(startLine - 1, endLine).join("\n")
      });
      continue;
    }

    // Heading
    if (/^#{1,6}\s+/.test(line)) {
      blocks.push({
        type: "heading",
        startLine: i + 1,
        endLine: i + 1,
        content: line
      });
      i++;
      continue;
    }

    // Blockquote or Callout
    if (line.trim().startsWith(">")) {
      const startLine = i + 1;
      let isCallout = line.trim().startsWith(">[!");
      i++;
      while (i < totalLines) {
        if (!lines[i].trim().startsWith(">")) {
          break;
        }
        if (lines[i].trim().startsWith(">[!")) {
          isCallout = true;
        }
        i++;
      }
      const endLine = i;
      blocks.push({
        type: isCallout ? "callout" : "blockquote",
        startLine,
        endLine,
        content: lines.slice(startLine - 1, endLine).join("\n")
      });
      continue;
    }

    // Table
    if (line.includes("|")) {
      const startLine = i + 1;
      i++;
      while (i < totalLines && lines[i].includes("|")) {
        i++;
      }
      const endLine = i;
      blocks.push({
        type: "table",
        startLine,
        endLine,
        content: lines.slice(startLine - 1, endLine).join("\n")
      });
      continue;
    }

    // List (unordered or ordered)
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const startLine = i + 1;
      i++;
      while (i < totalLines) {
        const nextLine = lines[i];
        if (nextLine.trim() === "") {
          if (i + 1 < totalLines && /^\s*([-*+]|\d+\.|\s{2,})/.test(lines[i + 1])) {
            i++;
            continue;
          }
          break;
        }
        if (!/^\s*([-*+]|\d+\.|\s{2,})/.test(nextLine)) {
          break;
        }
        i++;
      }
      const endLine = i;
      blocks.push({
        type: "list",
        startLine,
        endLine,
        content: lines.slice(startLine - 1, endLine).join("\n")
      });
      continue;
    }

    // Paragraph
    const startLine = i + 1;
    i++;
    while (i < totalLines) {
      const nextLine = lines[i];
      if (nextLine.trim() === "" ||
          /^#{1,6}\s+/.test(nextLine) ||
          nextLine.trim().startsWith("```") ||
          nextLine.trim().startsWith(">") ||
          nextLine.includes("|") ||
          /^\s*([-*+]|\d+\.)\s+/.test(nextLine)) {
        break;
      }
      i++;
    }
    const endLine = i;
    blocks.push({
      type: "paragraph",
      startLine,
      endLine,
      content: lines.slice(startLine - 1, endLine).join("\n")
    });
  }

  return blocks;
}

/**
 * Annotates rendered block DOM nodes in Read Mode with data-source-line-start/end attributes
 */
export function annotateSourceLines(content: string, renderEl: HTMLElement) {
  const allBlocks = parseMarkdownBlocks(content);
  const blocks = allBlocks.filter(b => b.type !== "empty");

  const domNodes = Array.from(renderEl.children).filter(el => {
    const tag = el.tagName.toLowerCase();
    if (el.classList.contains("frontmatter") || el.classList.contains("metadata-container")) {
      return true;
    }
    return ["h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "blockquote", "pre", "div", "table"].includes(tag);
  });

  let blockIdx = 0;
  let domIdx = 0;

  while (blockIdx < blocks.length && domIdx < domNodes.length) {
    const block = blocks[blockIdx];
    const domNode = domNodes[domIdx] as HTMLElement;

    const tag = domNode.tagName.toLowerCase();
    const isYaml = block.type === "yaml";
    const isYamlDom = domNode.classList.contains("frontmatter") || domNode.classList.contains("metadata-container");

    if (isYaml && !isYamlDom) {
      blockIdx++;
      continue;
    }

    domNode.setAttribute("data-source-line-start", block.startLine.toString());
    domNode.setAttribute("data-source-line-end", block.endLine.toString());

    if (block.type === "list" && (tag === "ul" || tag === "ol")) {
      annotateListItems(block, domNode);
    }

    blockIdx++;
    domIdx++;
  }
}

function annotateListItems(listBlock: MarkdownBlock, listEl: HTMLElement) {
  const lines = listBlock.content.split(/\r?\n/);
  const items: { startLine: number; endLine: number }[] = [];

  let currentItemStart = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      if (currentItemStart !== -1) {
        items.push({
          startLine: listBlock.startLine + currentItemStart,
          endLine: listBlock.startLine + i - 1
        });
      }
      currentItemStart = i;
    }
  }
  if (currentItemStart !== -1) {
    items.push({
      startLine: listBlock.startLine + currentItemStart,
      endLine: listBlock.endLine
    });
  }

  const liElements = listEl.querySelectorAll("li");
  for (let i = 0; i < Math.min(items.length, liElements.length); i++) {
    const li = liElements[i];
    li.setAttribute("data-source-line-start", items[i].startLine.toString());
    li.setAttribute("data-source-line-end", items[i].endLine.toString());
  }
}

/**
 * Searches normalized selectedText within the block content lines to find refined startLine/endLine offsets
 */
export function refineSelectionLines(
  blockContent: string,
  blockStartLine: number,
  selectedText: string
): { startLine: number; endLine: number } | null {
  const blockLines = blockContent.split(/\r?\n/);
  const cleanSelected = selectedText.trim().replace(/\s+/g, " ");
  
  let bestStart = -1;
  let bestEnd = -1;

  for (let i = 0; i < blockLines.length; i++) {
    let combined = "";
    for (let j = i; j < blockLines.length; j++) {
      combined += (combined ? " " : "") + blockLines[j].trim();
      if (combined.replace(/\s+/g, " ").includes(cleanSelected)) {
        if (bestStart === -1 || (j - i) < (bestEnd - bestStart)) {
          bestStart = i;
          bestEnd = j;
        }
        break;
      }
    }
  }

  if (bestStart !== -1 && bestEnd !== -1) {
    return {
      startLine: blockStartLine + bestStart,
      endLine: blockStartLine + bestEnd
    };
  }
  return null;
}

/**
 * Computes selected lines range in Read Mode
 */
export function getReadModeSelectedLines(
  renderEl: HTMLElement,
  rightClickTarget?: HTMLElement,
  content?: string
): { startLine: number; endLine: number } | null {
  const selection = window.getSelection();
  
  if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    if (renderEl.contains(range.commonAncestorContainer)) {
      let minStart = Infinity;
      let maxEnd = -Infinity;

      const walker = document.createTreeWalker(renderEl, NodeFilter.SHOW_ELEMENT);
      let node = walker.currentNode as HTMLElement;
      while (node) {
        if (node.hasAttribute("data-source-line-start")) {
          if (selection.containsNode(node, true)) {
            const start = parseInt(node.getAttribute("data-source-line-start") || "");
            const end = parseInt(node.getAttribute("data-source-line-end") || "");
            if (!isNaN(start) && start < minStart) minStart = start;
            if (!isNaN(end) && end > maxEnd) maxEnd = end;
          }
        }
        node = walker.nextNode() as HTMLElement;
      }

      if (minStart !== Infinity && maxEnd !== -Infinity) {
        const selectedText = selection.toString().trim();
        if (selectedText && content) {
          const lines = content.split(/\r?\n/);
          const blockContent = lines.slice(minStart - 1, maxEnd).join("\n");
          const refined = refineSelectionLines(blockContent, minStart, selectedText);
          if (refined) {
            return refined;
          }
        }
        return { startLine: minStart, endLine: maxEnd };
      }
    }
  }

  if (rightClickTarget && renderEl.contains(rightClickTarget)) {
    let current: HTMLElement | null = rightClickTarget;
    while (current && current !== renderEl) {
      if (current.hasAttribute("data-source-line-start")) {
        const start = parseInt(current.getAttribute("data-source-line-start") || "");
        const end = parseInt(current.getAttribute("data-source-line-end") || "");
        if (!isNaN(start) && !isNaN(end)) {
          return { startLine: start, endLine: end };
        }
      }
      current = current.parentElement;
    }
  }

  return null;
}

/**
 * Maps Obsidian local file path to remote GitHub coordinate using longest prefix matching.
 */
export function resolveLocalToRemote(
  filePath: string,
  mappings: LocalPathMapping[]
): { owner: string; repo: string; branch: string; path: string } | null {
  let bestMapping: LocalPathMapping | null = null;
  let longestPrefixLength = -1;

  for (const mapping of mappings) {
    if (!mapping.enabled) continue;
    
    const prefix = (mapping.localPathPrefix || "").trim();
    
    if (prefix === "") {
      // Empty prefix = vault root → matches everything, weakest priority (length 0)
      if (0 > longestPrefixLength) {
        longestPrefixLength = 0;
        bestMapping = mapping;
      }
    } else {
      // Match either exact prefix or prefix/
      const isExactMatch = filePath === prefix;
      const isSubMatch = filePath.startsWith(prefix + "/");
      
      if (isExactMatch || isSubMatch) {
        if (prefix.length > longestPrefixLength) {
          longestPrefixLength = prefix.length;
          bestMapping = mapping;
        }
      }
    }
  }

  if (!bestMapping) return null;

  // Extract relative path
  const bestPrefix = (bestMapping.localPathPrefix || "").trim();
  let relative = bestPrefix === "" ? filePath : filePath.substring(bestPrefix.length);
  if (relative.startsWith("/")) {
    relative = relative.slice(1);
  }

  let remotePath = bestMapping.remotePathPrefix 
    ? `${bestMapping.remotePathPrefix}/${relative}` 
    : relative;

  // Normalize path slashes
  remotePath = remotePath.replace(/\/+/g, "/");
  if (remotePath.startsWith("/")) remotePath = remotePath.slice(1);
  if (remotePath.endsWith("/")) remotePath = remotePath.slice(0, -1);

  return {
    owner: bestMapping.owner,
    repo: bestMapping.repo,
    branch: bestMapping.branch,
    path: remotePath
  };
}

/**
 * Maps remote GitHub coordinate to Obsidian local file path using longest prefix matching.
 */
export function resolveRemoteToLocal(
  remote: RemoteResourceReference,
  mappings: LocalPathMapping[]
): string | null {
  let bestMapping: LocalPathMapping | null = null;
  let longestPrefixLength = -1;

  for (const mapping of mappings) {
    if (!mapping.enabled) continue;
    if (mapping.owner !== remote.owner || mapping.repo !== remote.repo) {
      continue;
    }
    
    const prefix = (mapping.remotePathPrefix || "").trim();
    
    if (prefix === "") {
      if (0 > longestPrefixLength) {
        longestPrefixLength = 0;
        bestMapping = mapping;
      }
    } else {
      const isExactMatch = remote.path === prefix;
      const isSubMatch = remote.path.startsWith(prefix + "/");
      
      if (isExactMatch || isSubMatch) {
        if (prefix.length > longestPrefixLength) {
          longestPrefixLength = prefix.length;
          bestMapping = mapping;
        }
      }
    }
  }

  if (!bestMapping) return null;

  const bestPrefix = (bestMapping.remotePathPrefix || "").trim();
  let relative = bestPrefix === "" ? remote.path : remote.path.substring(bestPrefix.length);
  if (relative.startsWith("/")) {
    relative = relative.slice(1);
  }

  let localPath = bestMapping.localPathPrefix 
    ? `${bestMapping.localPathPrefix}/${relative}` 
    : relative;

  localPath = localPath.replace(/\/+/g, "/");
  if (localPath.startsWith("/")) localPath = localPath.slice(1);
  if (localPath.endsWith("/")) localPath = localPath.slice(0, -1);

  return localPath;
}

