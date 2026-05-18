import type { ToolHandler } from "../definitions.js";
import path from "node:path";
import { readFile, writeFile, stat } from "node:fs/promises";

const handler: ToolHandler = async (args, context) => {
  const { path: targetPath, content } = args as { path: string; content: string };

  if (!targetPath || typeof targetPath !== "string") {
    return { tool: "write_file", content: "Error: 'path' argument is required and must be a string.", isError: true };
  }

  if (content === undefined || content === null) {
    return { tool: "write_file", content: "Error: 'content' argument is required.", isError: true };
  }

  const normalizedPath = targetPath.replaceAll("\\", "/").replace(/^\.?\//, "");

  try {
    const existing = await context.workspace.readWorkspaceFileIfExists(
      context.workspacePath,
      normalizedPath
    );

    const normalizedContent = content.replace(/\r\n/g, "\n");

    await context.workspace.writeWorkspaceFile(
      context.workspacePath,
      normalizedPath,
      normalizedContent
    );

    const byteLength = Buffer.byteLength(normalizedContent, "utf8");
    const lineCount = normalizedContent.split("\n").length;

    const status = existing === null ? "created" : "updated";

    return {
      tool: "write_file",
      content: [
        `${status}: ${normalizedPath}`,
        `Lines: ${lineCount}`,
        `Size: ${byteLength} bytes`
      ].join("\n")
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown write error";
    return { tool: "write_file", content: `Failed to write ${normalizedPath}: ${message}`, isError: true };
  }
};

export default handler;
