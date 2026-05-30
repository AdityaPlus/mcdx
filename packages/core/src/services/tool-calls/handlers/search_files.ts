import type { ToolHandler } from "../definitions.js";
import { readFile } from "node:fs/promises";
import path from "node:path";

const TEXT_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "py", "go", "rs", "java", "kt", "rb", "php",
  "cs", "swift", "html", "css", "scss", "less", "json", "toml", "yaml",
  "yml", "md", "txt", "sh", "bat", "ps1", "lua", "ex", "exs", "zig",
  "svelte", "vue", "astro", "sass", "styl", "graphql", "prisma", "sql",
  "dockerfile", "ini", "cfg", "conf", "env", "xml", "hbs", "twig", "pug",
  "coffee", "erl", "hs", "clj", "scala", "r", "m", "mm", "groovy", "gradle",
  "makefile", "cmake", "proto", "thrift", "v", "vhd", "sv", "asm", "s", "d",
  "nim", "cr", "jl", "dart", "f", "f90", "fs", "ml", "mli", "ex", "exs",
  "erl", "hrl", "beancount", "bp", "dtrace", "dsc", "fss", "hcl", "nomad"
]);

const BINARY_CHECK_BYTES = 8192;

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

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const handler: ToolHandler = async (args, context) => {
  const { pattern, path: searchPath, maxResults, ignore_case, context_lines, exclude_patterns } = (args as {
    pattern: string;
    path?: string;
    maxResults?: number;
    ignore_case?: boolean;
    context_lines?: number;
    exclude_patterns?: string[];
  }) || {};

  if (!pattern || typeof pattern !== "string") {
    return { tool: "search_files", content: "Error: 'pattern' argument is required and must be a string.", isError: true };
  }

  const includeContext = context_lines ?? 0;
  const excludePatterns = exclude_patterns || [];

  let regexFlags = "g";
  if (ignore_case) regexFlags += "i";

  let regex: RegExp;
  try {
    regex = new RegExp(pattern, regexFlags);
  } catch {
    return { tool: "search_files", content: `Invalid regex pattern: ${pattern}`, isError: true };
  }

  const targetDir = searchPath
    ? searchPath.replaceAll("\\", "/").replace(/^\.?\//, "")
    : "";

  const allFiles = await context.workspace.listWorkspaceFiles(
    context.workspacePath,
    500
  );

  const relevantFiles = targetDir
    ? allFiles.filter((f: string) => f.startsWith(targetDir + "/") || f === targetDir)
    : allFiles;

  const max = maxResults || 50;
  const results: Array<{ file: string; lineNum: number; line: string; contextBefore?: string[]; contextAfter?: string[] }> = [];

  for (const file of relevantFiles) {
    if (results.length >= max) break;

    const ext = file.split(".").pop()?.toLowerCase();
    if (ext && !TEXT_EXTENSIONS.has(ext)) {
      continue;
    }

    const isExcluded = excludePatterns.some((p) => file.includes(p) || file.includes(`/${p}/`));
    if (isExcluded) continue;

    let content: string | null;
    try {
      const filePath = context.workspace.resolveWorkspacePath(context.workspacePath, file);
      const rawBuffer = await readFile(filePath);

      if (isLikelyBinary(rawBuffer)) {
        continue;
      }

      content = rawBuffer.toString("utf8");
    } catch {
      continue;
    }

    if (content === null) continue;

    const lines = content.split("\n");

    for (let i = 0; i < lines.length && results.length < max; i++) {
      const line = lines[i];
      const testLine = ignore_case ? line.toLowerCase() : line;
      const testPattern = ignore_case ? pattern.toLowerCase() : pattern;

      let testRegex: RegExp;
      try {
        testRegex = new RegExp(ignore_case ? escapeRegExp(pattern) : pattern, regexFlags);
      } catch {
        continue;
      }

      if (testRegex.test(testLine)) {
        const contextBefore = includeContext > 0 && i > 0
          ? lines.slice(Math.max(0, i - includeContext), i)
          : undefined;

        const contextAfter = includeContext > 0 && i < lines.length - 1
          ? lines.slice(i + 1, Math.min(lines.length, i + 1 + includeContext))
          : undefined;

        results.push({
          file,
          lineNum: i + 1,
          line: line.trim(),
          contextBefore,
          contextAfter
        });
      }
    }
  }

  const output = [
    `Search results for "${pattern}"${targetDir ? ` in ${targetDir}` : ""}: ${results.length} matches`,
    ignore_case ? "(case-insensitive)" : "",
    includeContext > 0 ? `(showing ${includeContext} context line(s) before/after)` : "",
    ""
  ].filter(Boolean);

  for (const r of results) {
    output.push(`${r.file}:${r.lineNum}: ${r.line}`);
    if (r.contextBefore) {
      for (const ctx of r.contextBefore) {
        output.push(`  < ${ctx.trim()}`);
      }
    }
    if (r.contextAfter) {
      for (const ctx of r.contextAfter) {
        output.push(`  > ${ctx.trim()}`);
      }
    }
  }

  return { tool: "search_files", content: output.join("\n") };
};

export default handler;
