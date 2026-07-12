import type { ToolHandler } from "../definitions.js";
import type { WorkspaceService } from "../../workspace-service.js";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile, access, constants } from "node:fs/promises";
import path from "node:path";

interface PatchArgs {
  path: string;
  search: string;
  replace: string;
  regex?: boolean;
  replace_all?: boolean;
  ignore_case?: boolean;
  expected_replacements?: number;
  require_match?: boolean;
  dry_run?: boolean;
  max_replacements?: number;
}

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

function isBinaryContent(buffer: Buffer): boolean {
  for (let i = 0; i < Math.min(buffer.length, 8192); i++) {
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

function countMatches(content: string, search: string, ignoreCase: boolean): number {
  if (!ignoreCase) {
    let count = 0;
    let index = 0;
    while ((index = content.indexOf(search, index)) !== -1) {
      count++;
      index += search.length;
    }
    return count;
  }

  const lowerContent = content.toLowerCase();
  const lowerSearch = search.toLowerCase();
  let count = 0;
  let index = 0;
  while ((index = lowerContent.indexOf(lowerSearch, index)) !== -1) {
    count++;
    index += search.length;
  }
  return count;
}

function performStringReplacement(
  content: string,
  search: string,
  replace: string,
  ignoreCase: boolean,
  replaceAll: boolean
): { result: string; count: number } {
  const lowerSearch = ignoreCase ? search.toLowerCase() : search;
  const lowerContent = ignoreCase ? content.toLowerCase() : content;

  let startIndex = 0;
  let result = "";
  let count = 0;

  while (true) {
    const idx = lowerContent.indexOf(lowerSearch, startIndex);
    if (idx === -1) break;

    result += content.substring(startIndex, idx) + replace;
    startIndex = idx + search.length;
    count++;

    if (!replaceAll) break;
  }

  if (count === 0) {
    return { result: content, count: 0 };
  }

  result += content.substring(startIndex);
  return { result, count };
}

const handler: ToolHandler = async (args, context) => {
  const {
    path: targetPath,
    search,
    replace,
    regex = false,
    replace_all = false,
    ignore_case = false,
    expected_replacements,
    require_match = true,
    dry_run = false,
    max_replacements,
  } = args as PatchArgs;

  if (!targetPath || typeof targetPath !== "string") {
    return { tool: "patch_file", content: "Error: 'path' argument is required and must be a string.", isError: true };
  }

  if (!search || typeof search !== "string") {
    return { tool: "patch_file", content: "Error: 'search' argument is required and must be a non-empty string.", isError: true };
  }

  if (replace === undefined || replace === null) {
    return { tool: "patch_file", content: "Error: 'replace' argument is required.", isError: true };
  }

  const normalizedPath = targetPath.replaceAll("\\", "/").replace(/^\.?\//, "");

  try {
    const fullPath = context.workspace.resolveWorkspacePath(context.workspacePath, normalizedPath);

    try {
      await access(fullPath, constants.F_OK);
    } catch {
      return { tool: "patch_file", content: `Error: File not found: ${normalizedPath}`, isError: true };
    }

    const rawBuffer = await readFile(fullPath);

    if (isBinaryContent(rawBuffer)) {
      return { tool: "patch_file", content: `Error: Cannot patch binary file: ${normalizedPath}`, isError: true };
    }

    let fileContent = rawBuffer.toString("utf8");

    const fileSize = rawBuffer.length;
    if (fileSize > MAX_FILE_SIZE) {
      return { tool: "patch_file", content: `Error: File too large (${fileSize} bytes, max ${MAX_FILE_SIZE}): ${normalizedPath}`, isError: true };
    }

    let replacementCount = 0;
    const isRegex = regex;

    if (isRegex) {
      let pattern: RegExp;
      try {
        pattern = new RegExp(search, `${replace_all ? "g" : ""}${ignore_case ? "i" : ""}`);
      } catch (e) {
        return { tool: "patch_file", content: `Error: Invalid regex pattern: ${e instanceof Error ? e.message : String(e)}`, isError: true };
      }

      const matches = fileContent.match(new RegExp(search, `g${ignore_case ? "i" : ""}`));

      if (matches === null) {
        if (require_match) {
          return { tool: "patch_file", content: `Error: No matches found for pattern: ${search}`, isError: true };
        }
        return { tool: "patch_file", content: `No matches found for pattern: ${search}. No changes made.`, isError: false };
      }

      let available = replace_all ? matches.length : 1;

      if (max_replacements !== undefined && available > max_replacements) {
        return { tool: "patch_file", content: `Error: Found ${matches.length} matches but max_replacements is ${max_replacements}. Aborted to prevent excessive changes.`, isError: true };
      }

      replacementCount = available;
      const replaced = fileContent.replace(pattern, replace);

      if (expected_replacements !== undefined && replacementCount !== expected_replacements) {
        return { tool: "patch_file", content: `Error: Expected ${expected_replacements} replacements but found ${replacementCount} matches for pattern: ${search}`, isError: true };
      }

      fileContent = replaced;
    } else {
      const stringCount = countMatches(fileContent, search, ignore_case);

      if (stringCount === 0) {
        if (require_match) {
          return { tool: "patch_file", content: `Error: No matches found for search text: ${search}`, isError: true };
        }
        return { tool: "patch_file", content: `No matches found for search text: ${search}. No changes made.`, isError: false };
      }

      let available = replace_all ? stringCount : 1;

      if (max_replacements !== undefined && available > max_replacements) {
        return { tool: "patch_file", content: `Error: Found ${stringCount} matches but max_replacements is ${max_replacements}. Aborted to prevent excessive changes.`, isError: true };
      }

      const { result, count } = performStringReplacement(fileContent, search, replace, ignore_case, replace_all);
      replacementCount = count;
      fileContent = result;

      if (expected_replacements !== undefined && replacementCount !== expected_replacements) {
        return { tool: "patch_file", content: `Error: Expected ${expected_replacements} replacements but found ${replacementCount} matches for text: ${search}`, isError: true };
      }
    }

    if (dry_run) {
      const originalBuffer = rawBuffer;
      const newBuffer = Buffer.from(fileContent, "utf8");
      const diffPreview = buildDiffPreview(normalizedPath, originalBuffer.toString("utf8"), fileContent);
      return { tool: "patch_file", content: [`${replacementCount} replacement(s) would be applied to ${normalizedPath}`, `---`, diffPreview].join("\n") };
    }

    const tempPath = `${fullPath}.codenoker-${randomUUID()}.tmp`;
    await mkdir(path.dirname(tempPath), { recursive: true });
    await writeFile(tempPath, fileContent, "utf8");
    try {
      await rename(tempPath, fullPath);
    } catch {
      await unlink(tempPath).catch(() => {});
      return { tool: "patch_file", content: `Error: Failed to write ${normalizedPath} (rename failed). File may have been modified by another process.`, isError: true };
    }

    const byteLength = Buffer.byteLength(fileContent, "utf8");
    const lineCount = fileContent.split("\n").length;

    const matchType = isRegex ? "pattern" : "text";
    const replaceScope = replace_all ? "all matches" : "first match";

    return {
      tool: "patch_file",
      content: [
        `Successfully applied ${replacementCount} replacement(s) using ${matchType} in ${normalizedPath}`,
        `Replacements: ${replacementCount} (${replace_all ? "all matches" : "first match"})`,
        `Lines: ${lineCount}`,
        `Size: ${byteLength} bytes`
      ].join("\n")
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown patch error";
    return { tool: "patch_file", content: `Failed to patch ${normalizedPath}: ${message}`, isError: true };
  }
};

function buildDiffPreview(filePath: string, before: string, after: string): string {
  const beforeLines = before.replace(/\r\n/g, "\n").split("\n");
  const afterLines = after.replace(/\r\n/g, "\n").split("\n");
  const maxLines = Math.max(beforeLines.length, afterLines.length);
  const lines = [`@@ -1,${beforeLines.length} +1,${afterLines.length} @@`];

  let added = 0;
  let removed = 0;

  for (let i = 0; i < maxLines; i++) {
    const beforeLine = beforeLines[i];
    const afterLine = afterLines[i];

    if (beforeLine === afterLine) {
      if (lines.length < 10 || i > maxLines - 10 || lines[lines.length - 1] === " ...") {
        lines.push(` ${beforeLine ?? ""}`);
      } else if (lines[lines.length - 1] !== " ...") {
        lines.push(" ...");
      }
    } else {
      if (beforeLine !== undefined) {
        lines.push(`-${beforeLine}`);
        removed++;
      }
      if (afterLine !== undefined) {
        lines.push(`+${afterLine}`);
        added++;
      }
    }
  }

  if (added > 0 && removed > 0) {
    lines.push(`--- (${removed} line(s) removed, ${added} line(s) added)`, `File: ${filePath}`);
  }

  return lines.slice(0, 100).join("\n");
}

export default handler;
