import type { ToolHandler } from "../definitions.js";
import { readFile } from "node:fs/promises";
import path from "node:path";

const handler: ToolHandler = async (args, context) => {
  const { pattern, path: searchPath, maxResults } = (args as { pattern: string; path?: string; maxResults?: number }) || {};

  if (!pattern || typeof pattern !== "string") {
    return { tool: "search_files", content: "Error: 'pattern' argument is required and must be a string.", isError: true };
  }

  let regex;
  try {
    regex = new RegExp(pattern);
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
    ? allFiles.filter((f: string) => f.startsWith(targetDir))
    : allFiles;

  const max = maxResults || 50;
  const results: Array<{ file: string; lineNum: number; line: string }> = [];

 for (const file of relevantFiles) {
    if (results.length >= max) break;

    if (!/\.(ts|tsx|js|jsx|py|go|rs|java|kt|rb|php|cs|swift|html|css|scss|json|toml|yaml|yml|md|txt|sh|bat|ps1)$/.test(file)) {
      continue;
    }

    const content = await context.workspace.readWorkspaceFileIfExists(
      context.workspacePath,
      file
    );

    if (content === null) continue;

    const lines = content.split("\n");
    for (let i = 0; i < lines.length && results.length < max; i++) {
      if (regex.test(lines[i])) {
        results.push({ file, lineNum: i + 1, line: lines[i].trim() });
      }
    }
  }

  const output = [
    `Search results for "${pattern}"${targetDir ? ` in ${targetDir}` : ""}: ${results.length} matches`,
    ""
  ];

  for (const r of results) {
    output.push(`${r.file}:${r.lineNum}: ${r.line}`);
  }

  return { tool: "search_files", content: output.join("\n") };
};

export default handler;
