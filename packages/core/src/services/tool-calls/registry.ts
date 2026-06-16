// import type { CodexCore } from "../codex-core.js";
import type { ToolDefinition, ToolHandler, ToolExecutionContext } from "./definitions.js";
import readHandler from "./handlers/read_file.js";
import writeHandler from "./handlers/write_file.js";
import listFilesHandler from "./handlers/list_files.js";
import searchHandler from "./handlers/search_files.js";
import deleteHandler from "./handlers/delete_file.js";
import patchHandler from "./handlers/patch_file.js";
import executeHandler from "./handlers/execute_command.js";
import watchHandler from "./handlers/watch_command.js";
import { getWatchHandler as watchStatusHandler, stopWatchHandler } from "./handlers/watch_status.js";
import gitDiffHandler from "./handlers/git_diff.js";
import gitStatusHandler from "./handlers/git_status.js";
import gitLogHandler from "./handlers/git_log.js";
import gitCommitHandler from "./handlers/git_commit.js";
import gitCreateBranchHandler from "./handlers/git_create_branch.js";
import {
  definitionHandler,
  dependenciesHandler,
  fileSymbolsHandler,
  indexCodeHandler,
  referencesHandler,
  renamePreviewHandler,
  searchSymbolsHandler
} from "./handlers/code_intelligence.js";
import browserNavigateHandler, { setBrowserService as setNavigateService } from "./handlers/browser_navigate.js";
import browserEvaluateHandler, { setBrowserService as setEvaluateService } from "./handlers/browser_evaluate.js";
import browserScreenshotHandler, { setBrowserScreenshotService } from "./handlers/browser_screenshot.js";
import finishTaskHandler from "./handlers/finish_task.js";
import { ALL_TOOLS, TOOL_DEFINITIONS_BY_CATEGORY } from "./definitions.js";

export { ALL_TOOLS, TOOL_DEFINITIONS_BY_CATEGORY };

export class ToolRegistry {
  private readonly context: ToolExecutionContext;
  private readonly handlers: Map<string, ToolHandler>;

  constructor(context: ToolExecutionContext) {
    this.context = context;
    this.handlers = new Map();
    this._registerDefaults();
  }

  private _registerDefaults(): void {
    this.handlers.set("read_file", readHandler);
    this.handlers.set("write_file", writeHandler);
    this.handlers.set("list_files", listFilesHandler);
    this.handlers.set("search_files", searchHandler);
    this.handlers.set("delete_file", deleteHandler);
    this.handlers.set("patch_file", patchHandler);
    this.handlers.set("code_index", indexCodeHandler);
    this.handlers.set("code_search_symbols", searchSymbolsHandler);
    this.handlers.set("code_definition", definitionHandler);
    this.handlers.set("code_references", referencesHandler);
    this.handlers.set("code_file_symbols", fileSymbolsHandler);
    this.handlers.set("code_dependencies", dependenciesHandler);
    this.handlers.set("code_rename_preview", renamePreviewHandler);
    this.handlers.set("execute_command", executeHandler);
    this.handlers.set("watch_command", watchHandler);
    this.handlers.set("get_watch_status", watchStatusHandler);
    this.handlers.set("stop_watch", stopWatchHandler);
    this.handlers.set("git_diff", gitDiffHandler);
    this.handlers.set("git_status", gitStatusHandler);
    this.handlers.set("git_log", gitLogHandler);
    this.handlers.set("git_commit", gitCommitHandler);
    this.handlers.set("git_create_branch", gitCreateBranchHandler);
    this.handlers.set("browser_navigate", browserNavigateHandler);
    this.handlers.set("browser_evaluate", browserEvaluateHandler);
    this.handlers.set("browser_screenshot", browserScreenshotHandler);
    this.handlers.set("finish_task", finishTaskHandler);
  }

  registerTool(name: string, handler: ToolHandler): void {
    this.handlers.set(name, handler);
  }

  getDefinitions(): ToolDefinition[] {
    return ALL_TOOLS;
  }

  getDefinitionsByCategory(category: string): ToolDefinition[] {
    return TOOL_DEFINITIONS_BY_CATEGORY[category] || ALL_TOOLS;
  }

  async execute(name: string, args: unknown): Promise<{ content: string; isError: boolean }> {
    const handler = this.handlers.get(name);
    if (!handler) {
      return { content: `Tool '${name}' is not registered.`, isError: true };
    }

    try {
      const result = await handler(args, this.context);
      return { content: result.content, isError: result.isError || false };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown tool execution error.";
      return { content: `Tool '${name}' execution failed: ${message}`, isError: true };
    }
  }

  /**
   * Wire BrowserService into browser tool handlers.
   * Call this once after creating the ToolRegistry.
   */
  wireBrowserService(browserService: unknown): void {
    if (browserService) {
      setNavigateService(browserService as any);
      setEvaluateService(browserService as any);
      setBrowserScreenshotService(browserService as any);
    }
  }
}
