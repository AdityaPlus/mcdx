import type { WorkspaceService } from "../workspace-service.js";
import type { WorktreeManager } from "../worktree-manager.js";
import type { CommandRunner } from "../command-runner.js";
import type { CodeIntelligenceService } from "../code-intelligence/index.js";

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
  codeIntelligence?: CodeIntelligenceService;
  dataDir: string;
  abortSignal?: AbortSignal;
}

const FILESYSTEM_TOOLS: ToolDefinition[] = [
  {
    name: "semantic_search",
    description: "Search the entire codebase using AST-aware semantic similarity. Use this to find where specific logic, functions, or configurations live based on natural language meaning.",
    parameters: {
      type: "object",
      properties: {
        query: { 
          type: "string", 
          description: "Natural language query or code snippet (e.g., 'where are user auth tokens validated?')" 
        }
      },
      required: ["query"]
    }
  },
  {
    // Use 'read' to view specific line ranges. // description
    //  When the task requires holistic understanding of the file, reading the entire file is acceptable. When the task is focused on a specific feature, symbol, error, or behavior, read only the relevant sections. // description
    name: "read_file",
    description: "A unified tool to explore files. Use 'outline' to see a file's structure (functions, classes). Use 'search' to find specific variables or strings to get their line numbers. Use 'read_full' to view full content from the file.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "The path to the file."
        },
        // "read", // enum
        //  'read' gets specific lines, // description
        action: {
          type: "string",
          enum: ["outline", "read_full", "search"],
          description: "The action to perform. 'outline' gets the file structure, 'read_full' gets whole file content, 'search' finds strings."
        },
        start_line: {
          type: "number",
          description: "Required if action is 'read'. The line number to start reading from."
        },
        end_line: {
          type: "number",
          description: "Required if action is 'read'. The line number to end reading at (max 150 lines from start)."
        },
        query: {
          type: "string",
          description: "Required if action is 'search'. The string or regex to search for."
        }
      },
      required: ["path", "action"]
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
        },
        if_exists: {
          type: "string",
          description: "Behavior when file exists: 'error' (default), 'skip', or 'append'"
        },
        max_content_bytes: {
          type: "number",
          description: "Maximum content size in bytes (default: 5242880)"
        },
        create_parent_dirs: {
          type: "boolean",
          description: "Automatically create parent directories (default: true)"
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
        max_files: {
          type: "number",
          description: "Maximum number of files to display (default: 600)"
        },
        show_metadata: {
          type: "boolean",
          description: "Show file count per directory (default: false)"
        },
        include_empty_dirs: {
          type: "boolean",
          description: "Include empty directories in the tree (default: false)"
        }
      },
      required: []
    }
  },
  {
    name: "search_files",
    description:
      "Search file contents in the workspace for lines matching a regex pattern. Returns file paths and matching lines with context. For definitions, references, rename impact, or dependency navigation, prefer the code intelligence tools first and use this as a text-search fallback.",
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
        },
        ignore_case: {
          type: "boolean",
          description: "Case-insensitive matching (default: false)"
        },
        context_lines: {
          type: "number",
          description: "Number of context lines to show before/after each match (default: 0)"
        },
        exclude_patterns: {
          type: "array",
          items: { type: "string" },
          description: "Patterns to exclude from search results"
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
        },
        force: {
          type: "boolean",
          description: "Silently ignore if file doesn't exist (default: true)"
        },
        recursive: {
          type: "boolean",
          description: "Remove directories recursively (default: false)"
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
        },
        dry_run: {
          type: "boolean",
          description: "Preview changes without writing (default: false)"
        },
        max_replacements: {
          type: "number",
          description: "Maximum number of replacements allowed. Aborts if more matches found (prevents accidental mass changes)"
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

const CODE_INTELLIGENCE_TOOLS: ToolDefinition[] = [
  {
    name: "code_index",
    description:
      "Build or refresh the persistent code intelligence index for the workspace. Use this before symbol navigation if freshness matters. The index maps files, symbols, definitions, references, imports, and dependency edges.",
    parameters: {
      type: "object",
      properties: {
        force_refresh: {
          type: "boolean",
          description: "Reparse every indexed file instead of reusing unchanged content hashes (default: false)"
        },
        max_files: {
          type: "number",
          description: "Maximum workspace files to scan for indexing (default: 5000)"
        }
      },
      required: []
    }
  },
  {
    name: "code_search_symbols",
    description:
      "Search the precomputed symbol index by name, qualified name, kind, language, or file. Prefer this over repo-wide text search when looking for classes, functions, variables, exported values, or modules.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Symbol name, qualified name, or file/name fragment" },
        kind: {
          type: "string",
          enum: ["class", "interface", "type", "enum", "function", "method", "constructor", "variable", "constant", "property", "module", "unknown"],
          description: "Optional symbol kind filter"
        },
        language: { type: "string", description: "Optional language filter, such as TypeScript, Python, Go, Rust, Java, Kotlin, C#, Swift, Ruby, or PHP" },
        path: { type: "string", description: "Optional workspace-relative file path filter" },
        limit: { type: "number", description: "Maximum symbols to return (default: 50)" }
      },
      required: []
    }
  },
  {
    name: "code_definition",
    description:
      "Go to definition using the symbol index. Query by symbol name, symbol_id, or a file position (path + line + column). Returns declaration locations without reading entire files.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Symbol name or qualified name" },
        symbol_id: { type: "string", description: "Exact symbol id returned by code_search_symbols or another code intelligence tool" },
        path: { type: "string", description: "Workspace-relative file path for a usage position" },
        line: { type: "number", description: "1-based line number for a usage position" },
        column: { type: "number", description: "1-based column number for a usage position" },
        include_ambiguous: { type: "boolean", description: "Return all matching definitions when name lookup is ambiguous (default: false)" }
      },
      required: []
    }
  },
  {
    name: "code_references",
    description:
      "Find usages/references for an indexed symbol. Query by symbol name, symbol_id, or file position. Prefer this over search_files for rename impact analysis and cross-file navigation.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Symbol name or qualified name" },
        symbol_id: { type: "string", description: "Exact symbol id" },
        path: { type: "string", description: "Workspace-relative file path for a usage position" },
        line: { type: "number", description: "1-based line number for a usage position" },
        column: { type: "number", description: "1-based column number for a usage position" },
        include_definition: { type: "boolean", description: "Include the declaration location in the result (default: false)" },
        include_ambiguous: { type: "boolean", description: "Allow ambiguous name lookup (default: false)" },
        limit: { type: "number", description: "Maximum references to return (default: 200)" }
      },
      required: []
    }
  },
  {
    name: "code_file_symbols",
    description:
      "Return all indexed symbols, imports, and structural outline data for one file. Prefer this over read_file outline for supported code files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path" }
      },
      required: ["path"]
    }
  },
  {
    name: "code_dependencies",
    description:
      "Inspect dependency edges. For a file, returns outgoing imports and incoming dependents. For a symbol, returns symbol-level dependencies and optionally dependent symbols.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path" },
        symbol: { type: "string", description: "Symbol name or qualified name" },
        symbol_id: { type: "string", description: "Exact symbol id" },
        include_dependents: { type: "boolean", description: "Include incoming dependents (default: true)" }
      },
      required: []
    }
  },
  {
    name: "code_rename_preview",
    description:
      "Preview a safe indexed rename across the repository. This does not edit files; it returns exact ranges grouped by file so the agent can review or patch deliberately.",
    parameters: {
      type: "object",
      properties: {
        symbol: { type: "string", description: "Symbol name or qualified name" },
        symbol_id: { type: "string", description: "Exact symbol id" },
        path: { type: "string", description: "Workspace-relative file path for a usage position" },
        line: { type: "number", description: "1-based line number for a usage position" },
        column: { type: "number", description: "1-based column number for a usage position" },
        new_name: { type: "string", description: "Replacement identifier" },
        include_ambiguous: { type: "boolean", description: "Allow ambiguous name lookup (default: false)" }
      },
      required: ["new_name"]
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
        },
        offset: {
          type: "number",
          description: "Number of commits to skip (pagination, default: 0)"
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
        },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Specific files to stage (if omitted, stages all changes)"
        },
        amend: {
          type: "boolean",
          description: "Amend the last commit (default: false)"
        },
        no_verify: {
          type: "boolean",
          description: "Skip pre-commit and commit-msg hooks (default: false)"
        },
        signoff: {
          type: "boolean",
          description: "Add Signed-off-by line (default: false)"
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
        },
        startPoint: {
          type: "string",
          description: "Branch or commit to base the new branch on (default: HEAD)"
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

const FINISH_TASK_TOOLS: ToolDefinition[] = [
  {
    name: "finish_task",
    description: "Call this tool IMMEDIATELY when you have achieved the user's goal, found the answer, or if you realize you cannot complete the task. This stops the execution loop.",
    parameters: {
      type: "object",
      properties: {
        success: {
          type: "boolean",
          description: "True if the task was completed successfully, false if you are stuck."
        },
        final_summary: {
          type: "string",
          description: "A detailed explanation of what you did, the answer, or why you failed."
        }
      },
      required: ["success", "final_summary"]
    }
  }
];

export const ALL_TOOLS: ToolDefinition[] = [
  ...FILESYSTEM_TOOLS,
  ...CODE_INTELLIGENCE_TOOLS,
  ...EXECUTION_TOOLS,
  ...GIT_TOOLS,
  ...BROWSER_TOOLS,
  ...FINISH_TASK_TOOLS
];

export const TOOL_DEFINITIONS_BY_CATEGORY: Record<
  string,
  ToolDefinition[]
> = {
  filesystem: FILESYSTEM_TOOLS,
  code_intelligence: CODE_INTELLIGENCE_TOOLS,
  execution: EXECUTION_TOOLS,
  git: GIT_TOOLS,
  browser: BROWSER_TOOLS,
  finish_task: FINISH_TASK_TOOLS
};
