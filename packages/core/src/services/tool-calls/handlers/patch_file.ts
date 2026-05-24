import type { ToolHandler } from "../definitions.js";
import path from "node:path";
import { readFile, writeFile, stat, access, constants } from "node:fs/promises";

interface PatchArgs {
  path: string;
  search: string;
  replace: string;
  regex?: boolean;
  replace_all?: boolean;
  ignore_case?: boolean;
  expected_replacements?: number;
  require_match?: boolean;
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
    require_match = true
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
    const fullPath = path.join(context.workspacePath, normalizedPath);

    // Check if file exists
    try {
      await access(fullPath, constants.F_OK);
    } catch {
      return { tool: "patch_file", content: `Error: File not found: ${normalizedPath}`, isError: true };
    }

    // Read file content
    let fileContent = await readFile(fullPath, "utf8");

    let replacementCount = 0;

    if (regex) {
      const regexFlags = `${replace_all ? "g" : ""}${ignore_case ? "i" : ""}`;
      const countRegexFlags = `g${ignore_case ? "i" : ""}`;
      let pattern: RegExp;
      let countPattern: RegExp;
      try {
        pattern = new RegExp(search, regexFlags);
        countPattern = new RegExp(search, countRegexFlags);
      } catch (e) {
        return { tool: "patch_file", content: `Error: Invalid regex pattern: ${e instanceof Error ? e.message : String(e)}`, isError: true };
      }

      // Count matches
      const matches = fileContent.match(countPattern);
      if (matches === null) {
        if (require_match) {
          return { tool: "patch_file", content: `Error: No matches found for pattern: ${search}`, isError: true };
        }
        return {
          tool: "patch_file",
          content: `No matches found for pattern: ${search}. No changes made.`,
          isError: false
        };
      }

      replacementCount = replace_all ? matches.length : 1;
      const replaced = fileContent.replace(pattern, replace);

      if (replacementCount === 0) {
        return { tool: "patch_file", content: `Error: No matches found for pattern: ${search}`, isError: true };
      }

      // Check expected replacements
      if (expected_replacements !== undefined && replacementCount !== expected_replacements) {
        return {
          tool: "patch_file",
          content: `Error: Expected ${expected_replacements} replacements but found ${replacementCount} matches for pattern: ${search}`,
          isError: true
        };
      }

      fileContent = replaced;
    } else {
      // String-based replacement (non-regex)
      const escapeForRegExp = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      // For string matching, we need to handle it character by character
      const searchLower = search.toLowerCase();
      const contentLower = fileContent.toLowerCase();
      const target = ignore_case ? contentLower : fileContent;
      const searchTarget = ignore_case ? searchLower : search;
      const replacementLower = replace.toLowerCase();

      let startIndex = 0;
      let result = "";
      replacementCount = 0;

      while (true) {
        const idx = target.indexOf(searchTarget, startIndex);
        if (idx === -1) break;

        result += fileContent.substring(startIndex, idx) + replace;
        startIndex = idx + search.length;
        replacementCount++;

        if (!replace_all) break;
      }

      if (replacementCount === 0) {
        if (require_match) {
          return { tool: "patch_file", content: `Error: No matches found for search text: ${search}`, isError: true };
        }
        return {
          tool: "patch_file",
          content: `No matches found for search text: ${search}. No changes made.`,
          isError: false
        };
      }

      // Check expected replacements
      if (expected_replacements !== undefined && replacementCount !== expected_replacements) {
        return {
          tool: "patch_file",
          content: `Error: Expected ${expected_replacements} replacements but found ${replacementCount} matches for text: ${search}`,
          isError: true
        };
      }

      // Append the remainder
      result += fileContent.substring(startIndex);
      fileContent = result;
    }

    // Write the updated content
    await writeFile(fullPath, fileContent, "utf8");

    const byteLength = Buffer.byteLength(fileContent, "utf8");
    const lineCount = fileContent.split("\n").length;

    const matchDesc = regex ? "pattern" : "text";
    const replaceDesc = replace_all ? "all matches" : "first match";

    return {
      tool: "patch_file",
      content: [
        `Successfully applied ${replacementCount} replacement(s) using ${matchDesc} in ${normalizedPath}`,
        `Total replacements: ${replacementCount}`,
        `Lines: ${lineCount}`,
        `Size: ${byteLength} bytes`
      ].join("\n")
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown patch error";
    return { tool: "patch_file", content: `Failed to patch ${normalizedPath}: ${message}`, isError: true };
  }
};

export default handler;
