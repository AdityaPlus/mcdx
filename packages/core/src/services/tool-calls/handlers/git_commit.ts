import type { ToolHandler } from "../definitions.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFilePromised = promisify(execFile);

const handler: ToolHandler = async (args, context) => {
  const { message } = (args as { message: string }) || {};

  if (!message) {
    return { tool: "git_commit", content: "Error: 'message' argument is required.", isError: true };
  }

  try {
    await execFilePromised("git", ["add", "."], { cwd: context.workspacePath });
    const { stdout } = await execFilePromised("git", ["commit", "-m", message], {
      cwd: context.workspacePath,
      maxBuffer: 1024 * 1024
    });
    return { tool: "git_commit", content: `Committed: ${message}\n${stdout.trim()}` };
  } catch (error) {
    const message2 = error instanceof Error ? error.message : "Unknown git error";
    return { tool: "git_commit", content: `Git commit error: ${message2}`, isError: true };
  }
};

export default handler;
