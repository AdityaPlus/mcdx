import type { ToolHandler } from "../definitions.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFilePromised = promisify(execFile);

const handler: ToolHandler = async (args, context) => {
  const { branchName } = (args as { branchName: string }) || {};

  if (!branchName) {
    return { tool: "git_create_branch", content: "Error: 'branchName' argument is required.", isError: true };
  }

  try {
    await execFilePromised("git", ["checkout", "-b", branchName], {
      cwd: context.workspacePath
    });
    return { tool: "git_create_branch", content: `Created and switched to branch: ${branchName}` };
  } catch (error) {
    const message2 = error instanceof Error ? error.message : "Unknown git error";
    return { tool: "git_create_branch", content: `Git branch error: ${message2}`, isError: true };
  }
};

export default handler;
