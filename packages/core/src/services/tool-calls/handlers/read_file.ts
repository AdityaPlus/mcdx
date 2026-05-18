import type { ToolHandler } from "../definitions.js";
import type { WorkspaceService } from "../../workspace-service.js";

const handler: ToolHandler = async (args, context) => {
  const { path } = args as { path: string };

  if (!path || typeof path !== "string") {
    return { tool: "read_file", content: "Error: 'path' argument is required and must be a string.", isError: true };
  }

  const normalizedPath = path.replaceAll("\\", "/").replace(/^\.?\//, "");

  const content = await context.workspace.readWorkspaceFileIfExists(
    context.workspacePath,
    normalizedPath
  );

  if (content === null) {
    return { tool: "read_file", content: `File not found: ${normalizedPath}`, isError: true };
  }

  const lines = content.split("\n");
  const byteLength = Buffer.byteLength(content, "utf8");

  return {
    tool: "read_file",
    content: [
      `File: ${normalizedPath}`,
      `Lines: ${lines.length}`,
      `Size: ${byteLength} bytes`,
      "",
      content
    ].join("\n")
  };
};

export default handler;
