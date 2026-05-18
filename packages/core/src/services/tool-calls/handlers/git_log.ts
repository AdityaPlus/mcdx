import type { ToolHandler } from "../definitions.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFilePromised = promisify(execFile);

const handler: ToolHandler = async (args, context) => {
  const { maxCount, path: targetPath } = (args as { maxCount?: number; path?: string }) || {};

  const count = maxCount || 20;
  const pathArg = targetPath ? ["--", targetPath] : [];

  try {
    const { stdout } = await execFilePromised("git", ["log", `--max-count=${count}`, "--pretty=format:%h %s (%an, %ar)", ...pathArg], {
      cwd: context.workspacePath,
      maxBuffer: 1024 * 1024
    });

    return {
      tool: "git_log",
      content: stdout.trim() || "(no commits)"
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown git error";
    return { tool: "git_log", content: `Git log error: ${message}`, isError: true };
  }
};

export default handler;
