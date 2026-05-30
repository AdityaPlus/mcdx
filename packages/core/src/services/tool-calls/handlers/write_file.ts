import type { ToolHandler } from "../definitions.js";
import { randomUUID } from "node:crypto";
import { readFile, stat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const DEFAULT_MAX_CONTENT_BYTES = 5 * 1024 * 1024; // 5MB

const handler: ToolHandler = async (args, context) => {
  const { path: targetPath, content, if_exists, max_content_bytes, create_parent_dirs } = (args as {
    path: string;
    content: string;
    if_exists?: "error" | "skip" | "append";
    max_content_bytes?: number;
    create_parent_dirs?: boolean;
  }) || {};

  if (!targetPath || typeof targetPath !== "string") {
    return { tool: "write_file", content: "Error: 'path' argument is required and must be a string.", isError: true };
  }

  if (content === undefined || content === null) {
    return { tool: "write_file", content: "Error: 'content' argument is required.", isError: true };
  }

  const normalizedPath = targetPath.replaceAll("\\", "/").replace(/^\.?\//, "");
  const maxContentBytes = max_content_bytes ?? DEFAULT_MAX_CONTENT_BYTES;
  const createParentDirs = create_parent_dirs ?? true;

  try {
    const filePath = context.workspace.resolveWorkspacePath(context.workspacePath, normalizedPath);

    const existing = await context.workspace.readWorkspaceFileIfExists(
      context.workspacePath,
      normalizedPath
    );

    const normalizedContent = content.replace(/\r\n/g, "\n");
    const contentSize = Buffer.byteLength(normalizedContent, "utf8");

    if (contentSize > maxContentBytes && maxContentBytes > 0) {
      return {
        tool: "write_file",
        content: `Error: Content too large (${contentSize} bytes, max ${maxContentBytes}): ${normalizedPath}`,
        isError: true
      };
    }

    if (existing !== null && if_exists === "error") {
      return {
        tool: "write_file",
        content: `Error: File already exists and if_exists='error': ${normalizedPath}`,
        isError: true
      };
    }

    if (existing !== null && if_exists === "skip") {
      return {
        tool: "write_file",
        content: `Skipped: ${normalizedPath} (file already exists, if_exists='skip')`,
        isError: false
      };
    }

    if (existing !== null && if_exists === "append") {
      const appendedContent = existing + "\n" + normalizedContent;
      const appendedSize = Buffer.byteLength(appendedContent, "utf8");

      if (appendedSize > maxContentBytes && maxContentBytes > 0) {
        return {
          tool: "write_file",
          content: `Error: Appended content too large (${appendedSize} bytes, max ${maxContentBytes}): ${normalizedPath}`,
          isError: true
        };
      }

      await context.workspace.writeWorkspaceFile(
        context.workspacePath,
        normalizedPath,
        appendedContent
      );

      const lineCount = appendedContent.split("\n").length;
      return {
        tool: "write_file",
        content: [
          `appended to: ${normalizedPath}`,
          `Lines: ${lineCount}`,
          `Size: ${appendedSize} bytes`,
          `Note: content was appended to existing file`
        ].join("\n")
      };
    }

    if (createParentDirs) {
      await context.workspace.writeWorkspaceFile(
        context.workspacePath,
        normalizedPath,
        normalizedContent
      );
    } else {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, normalizedContent, "utf8");
    }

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
