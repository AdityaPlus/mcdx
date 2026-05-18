import type { ToolHandler } from "../definitions.js";
import { unlink, stat } from "node:fs/promises";
import path from "node:path";

const handler: ToolHandler = async (args, context) => {
  const { path: targetPath } = args as { path: string };

  if (!targetPath || typeof targetPath !== "string") {
    return { tool: "delete_file", content: "Error: 'path' argument is required and must be a string.", isError: true };
  }

  const normalizedPath = targetPath.replaceAll("\\", "/").replace(/^\.?\//, "");

  try {
    const fullPath = path.resolve(context.workspacePath, normalizedPath);

    try {
      await stat(fullPath);
    } catch {
      return { tool: "delete_file", content: `File not found: ${normalizedPath}`, isError: true };
    }

    await unlink(fullPath);

    return { tool: "delete_file", content: `Deleted: ${normalizedPath}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown delete error";
    return { tool: "delete_file", content: `Failed to delete ${normalizedPath}: ${message}`, isError: true };
  }
};

export default handler;
