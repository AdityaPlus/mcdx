import type { ToolHandler } from "../definitions.js";
import { readFile } from "node:fs/promises";

const DEFAULT_MAX_BYTES = 1_048_576; // 1MB default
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

const handler: ToolHandler = async (args, context) => {
  const { path, max_bytes, start_line, end_line } = (args as {
    path: string;
    max_bytes?: number;
    start_line?: number;
    end_line?: number;
  }) || {};

  if (!path || typeof path !== "string") {
    return { tool: "read_file", content: "Error: 'path' argument is required and must be a string.", isError: true };
  }

  const normalizedPath = path.replaceAll("\\", "/").replace(/^\.?\//, "");

  const maxBytes = max_bytes ?? DEFAULT_MAX_BYTES;

  let filePath: string;
  try {
    filePath = context.workspace.resolveWorkspacePath(context.workspacePath, normalizedPath);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Path validation failed";
    return { tool: "read_file", content: `Error: ${msg}`, isError: true };
  }

  let rawBuffer: Buffer;
  try {
    rawBuffer = await readFile(filePath);
  } catch {
    return { tool: "read_file", content: `File not found: ${normalizedPath}`, isError: true };
  }

  if (isLikelyBinary(rawBuffer)) {
    return { tool: "read_file", content: `Error: File appears to be binary (not readable as text): ${normalizedPath}`, isError: true };
  }

  const fileSize = rawBuffer.length;
  let content: string;

  if (fileSize > maxBytes && maxBytes > 0) {
    content = rawBuffer.toString("utf8", 0, maxBytes);
    const lineCount = content.split("\n").length;
    return {
      tool: "read_file",
      content: [
        `File: ${normalizedPath}`,
        `Lines: ${lineCount} (truncated, file has ${fileSize} bytes, max_bytes=${maxBytes})`,
        `Size: ${fileSize} bytes`,
        `Warning: File was truncated. Use max_bytes parameter to increase the limit if needed.`,
        "",
        content
      ].join("\n")
    };
  }

  content = rawBuffer.toString("utf8");

  if (start_line !== undefined || end_line !== undefined) {
    const lines = content.split("\n");
    const from = Math.max(1, (start_line ?? 1) - 1);
    const to = end_line !== undefined ? Math.min(end_line, lines.length) : lines.length;
    const sliced = lines.slice(from, to);

    const byteLength = Buffer.byteLength(sliced.join("\n"), "utf8");
    const totalLines = lines.length;

    return {
      tool: "read_file",
      content: [
        `File: ${normalizedPath}`,
        `Lines: ${to - from + 1} of ${totalLines} (range: ${from}-${to})`,
        `Size: ${byteLength} bytes (of ${fileSize} total)`,
        "",
        sliced.join("\n")
      ].join("\n")
    };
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
