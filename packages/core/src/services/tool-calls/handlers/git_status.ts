import type { ToolHandler } from "../definitions.js";

const handler: ToolHandler = async (_args, context) => {
  const isGitRepo = await context.worktree.isGitWorkspace(context.workspacePath);

  if (!isGitRepo) {
    return { tool: "git_status", content: "Not a git repository." };
  }

  const status = await context.worktree.listChangedFiles(context.workspacePath);

  return {
    tool: "git_status",
    content: [
      `Git status for: ${context.workspacePath}`,
      "",
      `Changed files: ${status.changed.length}`,
      ...status.changed.map((f: string) => `  M ${f}`),
      status.deleted.length > 0 ? `Deleted: ${status.deleted.length}` : "",
      ...status.deleted.map((f: string) => `  D ${f}`),
      status.status ? `\nRaw status:\n${status.status}` : "(clean working directory)"
    ].filter(Boolean).join("\n")
  };
};

export default handler;
