import type { ToolDefinition, ToolHandler, ToolExecutionContext } from "./definitions.js";
import { ALL_TOOLS } from "./definitions.js";

import read_file from "./handlers/read_file.js";
import write_file from "./handlers/write_file.js";
import list_files from "./handlers/list_files.js";
import search_files from "./handlers/search_files.js";
import delete_file from "./handlers/delete_file.js";
import execute_command from "./handlers/execute_command.js";
import { getWatchHandler, stopWatchHandler } from "./handlers/watch_status.js";
import watchCommandHandler from "./handlers/watch_command.js";
import git_diff from "./handlers/git_diff.js";
import git_status from "./handlers/git_status.js";
import git_log from "./handlers/git_log.js";
import git_commit from "./handlers/git_commit.js";
import git_create_branch from "./handlers/git_create_branch.js";
import browser_navigate from "./handlers/browser_navigate.js";
import { evaluateHandler as browser_evaluate, screenshotHandler as browser_screenshot } from "./handlers/browser_evaluate.js";

const HANDLERS: Record<string, ToolHandler> = {
  read_file,
  write_file,
  list_files,
  search_files,
  delete_file,
  execute_command,
  watch_command: watchCommandHandler,
  get_watch_status: getWatchHandler,
  stop_watch: stopWatchHandler,
  git_diff,
  git_status,
  git_log,
  git_commit,
  git_create_branch,
  browser_navigate,
  browser_evaluate,
  browser_screenshot
};

export class ToolRegistry {
  private readonly context: ToolExecutionContext;

  constructor(context: ToolExecutionContext) {
    this.context = context;
  }

  getDefinitions(): ToolDefinition[] {
    return ALL_TOOLS;
  }

  getHandler(name: string): ToolHandler | undefined {
    return HANDLERS[name];
  }

  async execute(name: string, args: unknown): Promise<{ content: string; isError: boolean }> {
    const handler = HANDLERS[name];
    if (!handler) {
      return { content: `Unknown tool: ${name}`, isError: true };
    }

    try {
      const result = await handler(args, this.context);
      return { content: result.content, isError: result.isError || false };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown tool execution error";
      return { content: `Tool '${name}' error: ${message}`, isError: true };
    }
  }

  getAllToolNames(): string[] {
    return Object.keys(HANDLERS);
  }
}
