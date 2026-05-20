import type { WorkspaceService } from "../workspace-service.js";
import type { WorktreeManager } from "../worktree-manager.js";
import type { CommandRunner } from "../command-runner.js";

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolResult {
  tool: string;
  content: string;
  isError?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type ToolHandler = (
  args: unknown,
  context: ToolExecutionContext
) => Promise<ToolResult>;

export interface ToolExecutionContext {
  workspacePath: string;
  workspace: WorkspaceService;
  worktree: WorktreeManager;
  commandRunner: CommandRunner;
  dataDir: string;
}

const FILESYSTEM_TOOLS: ToolDefinition[] = [
  {
    name: "read_file",
    description:
      "Read the full contents of a file at the given workspace-relative path. Returns file content, size, and line count. Use when you need to understand existing code before making changes.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Workspace-relative file path to read"
        }
      },
      required: ["path"]
    }
  },
  {
    name: "write_file",
    description:
      "Write content to a file at the given workspace-relative path. Creates parent directories if needed. Overwrites existing content. Use for creating new files or modifying existing ones.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Workspace-relative file path to write"
        },
        content: {
          type: "string",
          description: "Full file content to write"
        }
      },
      required: ["path", "content"]
    }
  },
  {
    name: "list_files",
    description:
      "List files in the workspace (optionally under a subdirectory). Returns relative paths. Use to understand the project structure before making changes or to verify what files exist.",
    parameters: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          description: "Directory to list (workspace-relative, defaults to root)"
        },
        maxDepth: {
          type: "number",
          description: "Maximum directory depth to traverse"
        }
      },
      required: []
    }
  },
  {
    name: "search_files",
    description:
      "Search file contents in the workspace for lines matching a regex pattern. Returns file paths and matching lines with context. Use to find where code is defined, used, or where bugs might be.",
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Regex pattern to search for"
        },
        path: {
          type: "string",
          description: "Optional directory to search in (workspace-relative)"
        },
        maxResults: {
          type: "number",
          description: "Maximum number of results to return"
        }
      },
      required: ["pattern"]
    }
  },
  {
    name: "delete_file",
    description:
      "Delete a file at the given workspace-relative path. This is a safe delete that only removes the file, not directories. Use when cleaning up old code or removing generated files.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Workspace-relative file path to delete"
        }
      },
      required: ["path"]
    }
  },
  {
    name: "patch_file",
    description:
      "Apply targeted edits to a file by finding and replacing text patterns. Supports both literal text matching and regex patterns. Use for making precise changes to existing files without rewriting the entire file. Always use read_file first to understand the current file content and find the exact text to replace.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Workspace-relative file path to patch"
        },
        search: {
          type: "string",
          description: "Text or regex pattern to search for (depending on the 'regex' flag)"
        },
        replace: {
          type: "string",
          description: "Replacement text to substitute for matches"
        },
        regex: {
          type: "boolean",
          description: "Treat 'search' as a regex pattern (default: false)"
        },
        replace_all: {
          type: "boolean",
          description: "Replace all matches instead of just the first (default: false)"
        },
        ignore_case: {
          type: "boolean",
          description: "Case-insensitive matching (default: false)"
        },
        expected_replacements: {
          type: "number",
          description: "If set, fail if the actual number of replacements differs from this value"
        },
        require_match: {
          type: "boolean",
          description: "If true (default), return an error when no matches are found. If false, return success with a message indicating no changes."
        }
      },
      required: ["path", "search", "replace"]
    }
  }
];

const EXECUTION_TOOLS: ToolDefinition[] = [
  {
    name: "execute_command",
    description:
      "Execute a shell command in the workspace directory. Captures stdout, stderr, exit code, and duration. Returns the combined output. Use for installing dependencies, running tests, building projects, or any shell operations.",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Shell command to execute"
        },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds (default: 600000)"
        }
      },
      required: ["command"]
    }
  },
  {
    name: "watch_command",
    description:
      "Start a long-running command and stream its output. Returns a watch ID that can be used to check status or stop the command later. Use for dev servers, watchers, or any command that runs continuously.",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Long-running shell command to execute"
        },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds (default: 300000)"
        }
      },
      required: ["command"]
    }
  },
  {
    name: "get_watch_status",
    description:
      "Check the status of a previously started watch command. Returns whether it is still running, its output so far, and exit code if it finished.",
    parameters: {
      type: "object",
      properties: {
        watchId: {
          type: "string",
          description: "Watch ID returned by watch_command"
        }
      },
      required: ["watchId"]
    }
  },
  {
    name: "stop_watch",
    description:
      "Stop a running watch command. Returns the captured output and exit code.",
    parameters: {
      type: "object",
      properties: {
        watchId: {
          type: "string",
          description: "Watch ID returned by watch_command"
        }
      },
      required: ["watchId"]
    }
  }
];

const GIT_TOOLS: ToolDefinition[] = [
  {
    name: "git_diff",
    description:
      "Show the diff of uncommitted changes in the workspace. Returns a unified diff of modified, added, and deleted files. Use to review changes before committing or to understand what was modified.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Optional file path to show diff for (workspace-relative)"
        }
      },
      required: []
    }
  },
  {
    name: "git_status",
    description:
      "Show the git status of the workspace. Lists tracked and untracked files, branch info, and relationship to remote. Use to understand the current state of the repository.",
    parameters: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "git_log",
    description:
      "Show recent git commits. Returns commit hash, author, date, and message for each. Use to understand project history or find specific commits.",
    parameters: {
      type: "object",
      properties: {
        maxCount: {
          type: "number",
          description: "Number of commits to show (default: 20)"
        },
        path: {
          type: "string",
          description: "Optional file path to filter commits"
        }
      },
      required: []
    }
  },
  {
    name: "git_commit",
    description:
      "Stage all changes and create a git commit with the given message. Returns the commit hash. Use after completing a set of changes to preserve the work.",
    parameters: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "Commit message"
        }
      },
      required: ["message"]
    }
  },
  {
    name: "git_create_branch",
    description:
      "Create a new git branch and switch to it. Returns the branch name. Use before making changes to isolate work from the main branch.",
    parameters: {
      type: "object",
      properties: {
        branchName: {
          type: "string",
          description: "Name for the new branch"
        }
      },
      required: ["branchName"]
    }
  }
];

const BROWSER_TOOLS: ToolDefinition[] = [
  {
    name: "browser_navigate",
    description:
      "Navigate a browser to a URL. Returns the page title and content. Use when the user wants to look at a website, check documentation, or verify deployed code.",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "URL to navigate to"
        }
      },
      required: ["url"]
    }
  },
  {
    name: "browser_evaluate",
    description:
      "Execute JavaScript in the current browser page. Returns the result of the evaluation. Use to interact with web pages, test functionality, or extract data from the DOM.",
    parameters: {
      type: "object",
      properties: {
        expression: {
          type: "string",
          description: "JavaScript expression to evaluate"
        }
      },
      required: ["expression"]
    }
  },
  {
    name: "browser_screenshot",
    description:
      "Take a screenshot of the current browser page. Returns the base64-encoded PNG image and a text description of what is visible. Use to verify visual output or debug UI issues.",
    parameters: {
      type: "object",
      properties: {}
    }
  }
];

export const ALL_TOOLS: ToolDefinition[] = [
  ...FILESYSTEM_TOOLS,
  ...EXECUTION_TOOLS,
  ...GIT_TOOLS,
  ...BROWSER_TOOLS
];

export const TOOL_DEFINITIONS_BY_CATEGORY: Record<
  string,
  ToolDefinition[]
> = {
  filesystem: FILESYSTEM_TOOLS,
  execution: EXECUTION_TOOLS,
  git: GIT_TOOLS,
  browser: BROWSER_TOOLS
};
