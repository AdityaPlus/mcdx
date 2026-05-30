import type { ToolHandler } from "../definitions.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFilePromised = promisify(execFile);

const handler: ToolHandler = async (args, context) => {
  const { path: targetPath } = (args as { path?: string }) || {};

  const isGitRepo = await context.worktree.isGitWorkspace(context.workspacePath);

  if (!isGitRepo) {
    return { tool: "git_diff", content: "Workspace is not a git repository, so git diff is unavailable." };
  }

  if (targetPath) {
    try {
      const { stdout } = await execFilePromised("git", ["diff", "--unified=3", "--no-color", "--", targetPath], {
        cwd: context.workspacePath,
        maxBuffer: 10 * 1024 * 1024
      });
      const normalizedPath = targetPath.replaceAll("\\", "/").replace(/^\.?\//, "");
      return {
        tool: "git_diff",
        content: stdout.trim() || `No changes for: ${normalizedPath}`
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown git error";
      return { tool: "git_diff", content: `Git diff error for ${targetPath}: ${message}`, isError: true };
    }
  }

  const diff = await context.worktree.collectDiff(context.workspacePath);
  return { tool: "git_diff", content: diff };
};

export default handler;
