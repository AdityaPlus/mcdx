import type { ToolHandler } from "../definitions.js";

const handler: ToolHandler = async (args, context) => {
  const { path: targetPath } = (args as { path?: string }) || {};

  const diff = await context.worktree.collectDiff(context.workspacePath);

  return { tool: "git_diff", content: diff };
};

export default handler;
