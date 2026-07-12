import type { ToolHandler } from "../definitions.js";
import { readFile } from "node:fs/promises";

const BINARY_CHECK_BYTES = 8192;

// Regex patterns for the "outline" action
const OUTLINE_REGEX = /^\s*(import|export|class|def|function|interface|type|struct|func)\b/i;
const ARROW_FUNC_REGEX = /^\s*(export\s+)?(const|let|var)\s+\w+\s*=\s*(async\s+)?(\([^)]*\)|\w+)\s*=>/i;
const METHOD_REGEX = /^\s*(public|private|protected|static)?\s*(async\s+)?\w+\s*\([^)]*\)\s*(:\s*[\w<>\[\]\s\|]+)?\s*\{/i;

function isLikelyBinary(buffer: Buffer): boolean {
  for (let i = 0; i < Math.min(buffer.length, BINARY_CHECK_BYTES); i++) {
    const byte = buffer.readUInt8(i);
    if (byte === 0) return true;
    if (byte <= 8 && ![9, 10, 13].includes(byte)) return true;
    if (byte >= 11 && byte <= 12) continue;
    if (byte >= 14 && byte <= 31) return true;
  }
  return false;
}

const handler: ToolHandler = async (args, context) => {
  const { path, action, start_line, end_line, query, case_sensitive = false } = (args as {
    path: string;
    action: "outline" | "read" | "read_full" | "search";
    start_line?: number;
    end_line?: number;
    query?: string;
    case_sensitive?: boolean;
  }) || {};

  if (!path || !action) {
    return { tool: "read_file", content: "Error: 'path' and 'action' arguments are required.", isError: true };
  }

  const normalizedPath = path.replaceAll("\\", "/").replace(/^\.?\//, "");

  let filePath: string;
  try {
    filePath = context.workspace.resolveWorkspacePath(context.workspacePath, normalizedPath);
  } catch (e) {
    return { tool: "read_file", content: `Error: ${e instanceof Error ? e.message : "Invalid path"}`, isError: true };
  }

  let rawBuffer: Buffer;
  try {
    rawBuffer = await readFile(filePath);
  } catch {
    return { tool: "read_file", content: `File not found: ${normalizedPath}`, isError: true };
  }

  if (isLikelyBinary(rawBuffer)) {
    return { tool: "read_file", content: `Error: File appears to be binary: ${normalizedPath}`, isError: true };
  }

  const content = rawBuffer.toString("utf8");
  const lines = content.split("\n");

  // ==========================================
  // ACTION: OUTLINE
  // ==========================================
  if (action === "outline") {
    if (context.codeIntelligence) {
      try {
        const indexed = await context.codeIntelligence.getFileSymbols(context.workspacePath, normalizedPath);
        if (indexed.file && indexed.symbols.length > 0) {
          return {
            tool: "read_file",
            content: [
              `Indexed outline of ${normalizedPath} (${lines.length} total lines, ${indexed.file.language}):`,
              "",
              ...indexed.symbols.map((symbol) => {
                const container = symbol.containerName ? ` in ${symbol.containerName}` : "";
                return `${symbol.selectionRange.startLine} | ${symbol.kind} ${symbol.qualifiedName}${container} refs=${symbol.referenceCount} id=${symbol.id}`;
              })
            ].join("\n")
          };
        }
      } catch {
        // Fall back to the lightweight textual outline below.
      }
    }

    const outline: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim().startsWith("//") || line.trim().startsWith("/*") || line.trim().startsWith("#") || !line.trim()) {
        continue;
      }
      if (OUTLINE_REGEX.test(line) || ARROW_FUNC_REGEX.test(line) || METHOD_REGEX.test(line)) {
        outline.push(`${i + 1} | ${line.replace(/\s+/g, ' ').substring(0, 100)}`);
      }
    }
    
    if (outline.length === 0) {
      return { tool: "read_file", content: `File: ${normalizedPath} (${lines.length} lines)\nNo standard structural elements detected.` };
    }
    return {
      tool: "read_file",
      content: [`Outline of ${normalizedPath} (${lines.length} total lines):`, "", outline.join("\n")].join("\n")
    };
  }

  // ==========================================
  // ACTION: READ
  // ==========================================
  if (action === "read") {
    if (!start_line || !end_line) {
      return { tool: "read_file", content: "Error: 'start_line' and 'end_line' are required for the 'read' action.", isError: true };
    }
    const from = Math.max(1, start_line);
    const to = Math.min(end_line, lines.length);
    
    if (from > lines.length) {
      return { tool: "read_file", content: `Error: start_line (${from}) exceeds file length (${lines.length})`, isError: true };
    }

    const sliced = lines.slice(from - 1, to).map((line, idx) => `${from + idx} | ${line}`);
    return {
      tool: "read_file",
      content: [`File: ${normalizedPath}`, `Showing lines ${from} to ${to} of ${lines.length}:`, "", sliced.join("\n")].join("\n")
    };
  }

  // ==========================================
  // ACTION: READ_FULL
  // ==========================================
  if (action === "read_full") {
    return {
      tool: "read_file",
      content: [
        `File: ${normalizedPath}`,
        `Showing entire file (${lines.length} lines):`,
        "",
        lines
          .map((line, idx) => `${idx + 1} | ${line}`)
          .join("\n")
      ].join("\n")
    };
  }

  // ==========================================
  // ACTION: SEARCH
  // ==========================================
  if (action === "search") {
    if (!query) {
      return { tool: "read_file", content: "Error: 'query' is required for the 'search' action.", isError: true };
    }
    const matches: string[] = [];
    const searchRegex = new RegExp(query, case_sensitive ? "g" : "gi");

    for (let i = 0; i < lines.length; i++) {
      if (searchRegex.test(lines[i])) {
        matches.push(`${i + 1}: ${lines[i].trim()}`);
        if (matches.length >= 50) {
          matches.push(`... [Search truncated after 50 matches. Please use a more specific query]`);
          break;
        }
      }
    }
    
    if (matches.length === 0) {
      return { tool: "read_file", content: `No matches found for "${query}" in ${normalizedPath}` };
    }
    return {
      tool: "read_file",
      content: [`Search Results for "${query}" in ${normalizedPath}:`, "", matches.join("\n")].join("\n")
    };
  }

  return { tool: "read_file", content: `Error: Invalid action '${action}'. Must be 'outline', 'read', or 'search'.`, isError: true };
};

export default handler;
