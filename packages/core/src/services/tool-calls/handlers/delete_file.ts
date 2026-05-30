import type { ToolHandler } from "../definitions.js";
import { unlink, stat, readdir, rm } from "node:fs/promises";
import path from "node:path";

const handler: ToolHandler = async (args, context) => {
  const { path: targetPath, force, recursive } = (args as {
    path: string;
    force?: boolean;
    recursive?: boolean;
  }) || {};

  if (!targetPath || typeof targetPath !== "string") {
    return { tool: "delete_file", content: "Error: 'path' argument is required and must be a string.", isError: true };
  }

  const normalizedPath = targetPath.replaceAll("\\", "/").replace(/^\.?\//, "");
  const isForce = force ?? true;
  const isRecursive = recursive ?? false;

  let resolvedPath: string;
  try {
    resolvedPath = context.workspace.resolveWorkspacePath(context.workspacePath, normalizedPath);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Path validation failed";
    return { tool: "delete_file", content: `Error: ${msg}`, isError: true };
  }

  try {
    let fileStat: import("node:fs").Stats;
    try {
      fileStat = await stat(resolvedPath) as import("node:fs").Stats;
    } catch {
      if (isForce) {
        return { tool: "delete_file", content: `File not found (force mode): ${normalizedPath}` };
      }
      return { tool: "delete_file", content: `File not found: ${normalizedPath}`, isError: true };
    }

    if (fileStat.isDirectory()) {
      if (!isRecursive) {
        return {
          tool: "delete_file",
          content: `Error: '${normalizedPath}' is a directory. Use recursive=true to remove directories.`,
          isError: true
        };
      }

      const dirEntries = await readdir(resolvedPath);
      if (dirEntries.length > 0) {
        await rm(resolvedPath, { recursive: true, force: isForce });
        return { tool: "delete_file", content: `Deleted directory (recursive): ${normalizedPath} (${dirEntries.length} items removed)` };
      }

      await rm(resolvedPath, { recursive: true, force: isForce });
      return { tool: "delete_file", content: `Deleted empty directory: ${normalizedPath}` };
    }

    await unlink(resolvedPath);
    return { tool: "delete_file", content: `Deleted: ${normalizedPath}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown delete error";
    return { tool: "delete_file", content: `Failed to delete ${normalizedPath}: ${message}`, isError: true };
  }
};

export default handler;
