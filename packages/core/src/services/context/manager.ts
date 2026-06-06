import type { ChatMessage } from "../provider-registry.js";
import type { WorkspaceService } from "../workspace-service.js";
import type { FileInsight, ProjectContext, ThreadMemory } from "@mcodex/shared";

// ── Token-aware budget constants ────────────────────────────────────────────
// Approximate chars per token by role (UTF-8 average for code/JSON)
// Tool results: 1 token / ~2 chars (dense JSON, whitespace)
// Tool calls:   1 token / ~1.5 chars (function args, IDs)
// User text:    1 token / ~4 chars  (natural language prose)
// Assistant:    1 token / ~3 chars  (mixed prose + code)
const TOKENS_PER_CHAR: Record<string, number> = {
  tool: 0.5,
  tool_call: 0.67,
  user: 0.25,
  assistant: 0.33,
  system: 0.25,
};

// Budget in estimated tokens (not chars)
const CONTEXT_BUDGET_TOKENS = 12_000;
const SYSTEM_PROMPT_TOKENS = 3_500;

// Sliding window thresholds
const SLIDE_AFTER_TURNS = 10;
const COMPRESS_THRESHOLD_TURNS = 5;
const RETAIN_RECENT_TURNS = 3;

// Message overhead per message in estimated tokens
const MESSAGE_OVERHEAD_TOKENS = 15;

// ── Structured checkpoint format ───────────────────────────────────────────
interface CheckpointEntry {
  type: "checkpoint";
  task: string;
  files: string[];
  result: "success" | "failure" | "partial";
  notes: string;
  tokensSaved: number;
}

interface CheckpointGroup {
  type: "checkpoint_group";
  summary: string;
  entries: CheckpointEntry[];
  originalTokenCount: number;
  compressedTokenCount: number;
}

interface FileContextEntry {
  type: "file_context";
  path: string;
  purpose: string;
  role: string;
  imports: string[];
  exports: string[];
  relatedFiles: string[];
}

// ── Internal message representation ────────────────────────────────────────
interface InternalMessage {
  raw: ChatMessage;
  estimatedTokens: number;
  turnIndex: number;
  filesReferenced: Set<string>;
}

export class ContextWindowManager {
  private readonly workspace: WorkspaceService;
  private readonly conversationHistory: ChatMessage[] = [];
  private readonly internalHistory: InternalMessage[] = [];
  private contextBudget: {
    totalTokens: number;
    systemPromptTokens: number;
    historyTokens: number;
    remainingTokens: number;
  };

  // File context deduplication: tracks which files have been loaded
  private readonly loadedFileContexts: Map<string, FileContextEntry> = new Map();

  // Turn tracking for sliding window
  private currentTurn: number = 0;
  private lastTurnBoundary: number = 0;

  constructor(workspace: WorkspaceService) {
    this.workspace = workspace;
    this.contextBudget = {
      totalTokens: 0,
      systemPromptTokens: SYSTEM_PROMPT_TOKENS,
      historyTokens: 0,
      remainingTokens: CONTEXT_BUDGET_TOKENS - SYSTEM_PROMPT_TOKENS
    };
  }

  addMessage(role: "system" | "user" | "assistant" | "tool", content: string): void {
    this.conversationHistory.push({ role, content });
    this._recalcBudget();
  }

  addMessages(messages: Array<ChatMessage>): void {
    const startIndex = this.conversationHistory.length;
    for (const msg of messages) {
      this.conversationHistory.push({ ...msg });
    }
    // Track turn boundaries
    this.currentTurn++;
    this._recalcBudget();
    this._checkTurnBoundary();
  }

  getMessages(): ChatMessage[] {
    // const compacted = this._buildHistoryMessages(
    //   this.conversationHistory.map((msg) => this._compactMessage(msg)),
    //   this.conversationHistory.map((msg) => msg),
    //   Math.max(200, CONTEXT_BUDGET_TOKENS - SYSTEM_PROMPT_TOKENS)
    // );

    // return this._repairToolMessageWindow(compacted);
    return this._repairToolMessageWindow(this.conversationHistory);
  }

  getBudget(): {
    totalTokens: number;
    systemPromptTokens: number;
    historyTokens: number;
    remainingTokens: number;
  } {
    return { ...this.contextBudget };
  }

  getAvailableBudget(): number {
    return this.contextBudget.remainingTokens;
  }

  // ── Public API: Checkpoint / Eviction ───────────────────────────────────

  /**
   * Create a structured checkpoint from recent messages and evict them.
   * Replaces raw tool results + assistant messages with a compact summary.
   * Saves ~60-80% of context tokens for completed subtasks.
   */
  checkpointAndEvict(turnBoundary: number): CheckpointGroup | null {
    const checkpointMessages: InternalMessage[] = [];
    const retainMessages: InternalMessage[] = [];

    for (const entry of this.internalHistory) {
      if (entry.turnIndex < turnBoundary) {
        checkpointMessages.push(entry);
      } else {
        retainMessages.push(entry);
      }
    }

    if (checkpointMessages.length === 0) {
      return null;
    }

    let originalTokenCount = 0;
    for (const entry of checkpointMessages) {
      originalTokenCount += entry.estimatedTokens;
    }

    const entries = this._buildCheckpointEntries(checkpointMessages);
    
    let compressedTokenCount = 0;
    for (const entry of entries) {
      const text = JSON.stringify(entry).replace(/\[/g, "").replace(/\]/g, "");
      compressedTokenCount += this._countTokensForRole(entry.type === "checkpoint" ? "user" : "assistant", text);
    }

    const summary = this._summarizeCheckpoint(checkpointMessages);

    const checkpointGroup: CheckpointGroup = {
      type: "checkpoint_group",
      summary,
      entries,
      originalTokenCount,
      compressedTokenCount
    };

    const checkpointMessage: ChatMessage = {
      role: "user",
      content: `[Checkpoint: ${summary}]`
    };

    const retainedChat: ChatMessage[] = [];
    for (const entry of retainMessages) {
      retainedChat.push(entry.raw);
    }
    retainedChat.push(checkpointMessage);

    this.conversationHistory.length = 0;
    this.conversationHistory.push(...retainedChat);

    this.internalHistory.length = 0;
    for (const msg of retainedChat) {
      this.internalHistory.push({
        raw: msg,
        estimatedTokens: this._countTokensForRole(msg.role, msg.content || ""),
        turnIndex: msg.tool_call_id ? this.currentTurn : this.currentTurn,
        filesReferenced: new Set()
      });
    }

    this._recalcBudget();

    return checkpointGroup;
  }

  /**
   * Register a file as having been loaded into context.
   * Used by tool-call handlers to track which files are already visible.
   */
  registerFileLoaded(filePath: string): void {
    this.loadedFileContexts.set(filePath, {
      type: "file_context",
      path: filePath,
      purpose: "",
      role: "",
      imports: [],
      exports: [],
      relatedFiles: []
    });
  }

  /**
   * Check if a file has already been loaded into context.
   */
  isFileAlreadyLoaded(filePath: string): boolean {
    return this.loadedFileContexts.has(filePath);
  }

  /**
   * Update file context metadata for a loaded file.
   */
  updateFileContext(path: string, purpose: string, role: string, imports: string[], exports: string[], relatedFiles: string[]): void {
    this.loadedFileContexts.set(path, {
      type: "file_context",
      path,
      purpose,
      role,
      imports,
      exports,
      relatedFiles
    });
  }

  /**
   * Get all loaded file contexts.
   */
  getLoadedFileContexts(): FileContextEntry[] {
    return Array.from(this.loadedFileContexts.values());
  }

  /**
   * Clear file context tracking.
   */
  clearFileContexts(): void {
    this.loadedFileContexts.clear();
  }

  // ── Internal: Token estimation ───────────────────────────────────────────

  private _countTokensForRole(role: string, text: string): number {
    if (!text) return 0;
    const rate = TOKENS_PER_CHAR[role] || TOKENS_PER_CHAR.assistant;
    return Math.ceil(text.length * rate);
  }

  private _countTokens(text: string): number {
    return this._countTokensForRole("user", text);
  }

  private _countHistoryTokens(): number {
    let total = 0;
    for (const msg of this.conversationHistory) {
      total += this._countTokensForRole(msg.role, msg.content || "") + MESSAGE_OVERHEAD_TOKENS;
    }
    return total;
  }

  private _recalcBudget(): void {
    let historyTokens = 0;
    for (const msg of this.conversationHistory) {
      historyTokens += this._countTokensForRole(msg.role, msg.content || "") + MESSAGE_OVERHEAD_TOKENS;
    }

    this.contextBudget = {
      totalTokens: SYSTEM_PROMPT_TOKENS + historyTokens,
      systemPromptTokens: SYSTEM_PROMPT_TOKENS,
      historyTokens,
      remainingTokens: Math.max(0, CONTEXT_BUDGET_TOKENS - SYSTEM_PROMPT_TOKENS - historyTokens)
    };
  }

  // ── Internal: Turn boundary tracking ─────────────────────────────────────

  private _checkTurnBoundary(): void {
    if (this.currentTurn - this.lastTurnBoundary >= SLIDE_AFTER_TURNS) {
      this._applySlidingWindow();
      this.lastTurnBoundary = this.currentTurn;
    }
  }

  // ── Internal: Sliding window ─────────────────────────────────────────────

  private _applySlidingWindow(): void {
    const allMessages = [...this.conversationHistory];
    
    const toolMessages = allMessages.filter(m => m.role === "tool" || m.tool_call_id);
    const estimatedTurns = Math.ceil(toolMessages.length / 2);
    
    if (estimatedTurns < COMPRESS_THRESHOLD_TURNS) {
      return;
    }

    const recentTurns = estimatedTurns - RETAIN_RECENT_TURNS;
    const messagesToEvict: ChatMessage[] = [];
    const keepMessages: ChatMessage[] = [];
    
    let msgTurn = 0;
    for (let i = 0; i < allMessages.length; i++) {
      if (allMessages[i].role === "tool" || allMessages[i].tool_call_id) {
        msgTurn++;
      }
      if (msgTurn < recentTurns) {
        messagesToEvict.push(allMessages[i]);
      } else {
        keepMessages.push(allMessages[i]);
      }
    }

    if (messagesToEvict.length === 0) {
      return;
    }

    const summary = this._compressOldMessages(messagesToEvict);

    const checkpointMsg: ChatMessage = {
      role: "user",
      content: `[Context compressed: ${messagesToEvict.length} older messages summarized. Key context: ${summary}.]`
    };

    this.conversationHistory.length = 0;
    this.conversationHistory.push(checkpointMsg);
    for (const msg of keepMessages) {
      this.conversationHistory.push(msg);
    }

    this._recalcBudget();
  }

  private _compressOldMessages(messages: ChatMessage[]): string {
    const userMsgs = messages.filter(m => m.role === "user");
    const toolMsgs = messages.filter(m => m.role === "tool");

    const parts: string[] = [];

    const goals = userMsgs
      .filter(m => m.content && m.content.length > 20)
      .slice(-3)
      .map(m => m.content!.slice(0, 100));
    if (goals.length) {
      parts.push(`Goals: ${goals.join("; ")}`);
    }

    const fileRefs = toolMsgs
      .flatMap(m => (m.content?.match(/`([^`]+)`/g) || [])
        .map(ref => ref.replace(/`/g, ""))
        .filter(Boolean));
    const uniqueFiles = Array.from(new Set(fileRefs)).slice(0, 6);
    if (uniqueFiles.length) {
      parts.push(`Files: ${uniqueFiles.join(", ")}`);
    }

    const completedTool = toolMsgs
      .filter(m => m.content?.includes("completed") || m.content?.includes("success") || m.content?.includes("error"))
      .slice(-2)
      .map(m => m.content?.slice(0, 60));
    if (completedTool.length) {
      parts.push(`Status: ${completedTool.join("; ")}`);
    }

    return parts.join(" | ") || "Tasks completed.";
  }

  // ── Internal: History building with token budget ─────────────────────────

  private _buildHistoryMessages(history: ChatMessage[], budgetTokens: number): ChatMessage[] {
    if (budgetTokens <= 0) return [];

    const userMessageIdx = this._findFirstUserMessage(history);

    const messages: ChatMessage[] = [];
    let tokensUsed = 0;

    for (let i = history.length - 1; i >= 0 && tokensUsed < budgetTokens; i--) {
      const msg = history[i];
      const content = msg.content || "";
      const msgTokens = this._countTokensForRole(msg.role, content) + MESSAGE_OVERHEAD_TOKENS;

      if (tokensUsed + msgTokens > budgetTokens) {
        const remainingTokens = budgetTokens - tokensUsed;
        const truncated = content.slice(0, Math.floor(remainingTokens / TOKENS_PER_CHAR[msg.role] || TOKENS_PER_CHAR.user));
        if (truncated) {
          messages.push({
            ...msg,
            content: `${truncated} [truncated, ${remainingTokens} tokens remaining]`
          });
        }
        break;
      }

      tokensUsed += msgTokens;
      messages.unshift(msg);
    }

    if (!this._hasUserRoleMessage(messages) && userMessageIdx >= 0) {
      const userMsg = history[userMessageIdx];
      const content = userMsg.content || "";
      if (content.length > 0) {
        messages.unshift({ ...userMsg, content });
      }
    }

    return messages;
  }

  private _repairToolMessageWindow(history: ChatMessage[]): ChatMessage[] {
    const repairHistory: ChatMessage[] = [];
    const pendingToolCalls: ChatMessage[] = [];

    for (const msg of history) {
      if (msg.role === "assistant" && msg.tool_calls) {
        pendingToolCalls.push(msg);
      } else if (msg.role === "tool") {
        repairHistory.push(msg);
        if (pendingToolCalls.length > 0) {
          const assistantMsg = pendingToolCalls.pop()!;
          repairHistory.push(assistantMsg);
        }
      } else {
        if (pendingToolCalls.length > 0) {
          repairHistory.push(...pendingToolCalls);
          pendingToolCalls.length = 0;
        }
        repairHistory.push(msg);
      }
    }

    if (pendingToolCalls.length > 0) {
      repairHistory.push(...pendingToolCalls);
    }

    return repairHistory;
  }

 private _findFirstUserMessage(history: ChatMessage[]): number {
    for (let i = 0; i < history.length; i++) {
      if (history[i].role === "user") return i;
    }
    return -1;
  }

  private _hasUserRoleMessage(messages: ChatMessage[]): boolean {
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role === "user") return true;
    }
    return false;
  }

  private _compactMessage(msg: ChatMessage): ChatMessage {
    if (msg.role !== "tool" || !msg.content) return msg;

    const MAX_TOOL_CHARS = 8_000;
    const MAX_TEXT_CHARS = 12_000;

    if (msg.content.length > MAX_TOOL_CHARS) {
      const lines = msg.content.split("\n");
      const head = lines.slice(0, Math.floor(lines.length * 0.6));
      const tail = lines.slice(Math.floor(lines.length * 0.8));
      const truncated = [...head, `... [truncated ${msg.content.length - head.length - tail.length} chars] ...`, ...tail].join("\n");
      return { ...msg, content: truncated };
    }

    return msg;
  }

  // ── Internal: Checkpoint helpers ─────────────────────────────────────────

  private _buildCheckpointEntries(messages: InternalMessage[]): CheckpointEntry[] {
    const entries: CheckpointEntry[] = [];
    const groups = new Map<string, InternalMessage[]>();
    let currentTask = "general";

    for (const msg of messages) {
      const toolName = msg.raw.tool_calls?.[0]?.function?.name || msg.raw.role || "general";
      if (toolName !== currentTask) {
        currentTask = toolName;
      }

      if (!groups.has(currentTask)) {
        groups.set(currentTask, []);
      }
      groups.get(currentTask)!.push(msg);
    }

    for (const [task, msgs] of Array.from(groups.entries())) {
      const files = new Set<string>();
      let result: "success" | "failure" | "partial" = "partial";
      const notes: string[] = [];

      for (const msg of msgs) {
        const content = msg.raw.content || "";
        files.add(content);
        if (content.includes("error")) result = "failure";
        else if (content.includes("success") || content.includes("completed")) result = "success";
        if (content.length > 10 && content.length < 200) {
          notes.push(content);
        }
      }

      entries.push({
        type: "checkpoint",
        task: task.slice(0, 50),
        files: Array.from(files).slice(0, 3),
        result,
        notes: notes.slice(0, 2).join("; "),
        tokensSaved: msgs.reduce((sum, m) => sum + m.estimatedTokens, 0)
      });
    }

    return entries;
  }

  private _summarizeCheckpoint(messages: InternalMessage[]): string {
    const fileSet = new Set<string>();
    const goals: string[] = [];

    for (const msg of messages) {
      if (msg.raw.content) {
        const fileMatch = msg.raw.content.match(/`([^`]+)`/g);
        if (fileMatch) {
          fileMatch.forEach(f => fileSet.add(f.replace(/`/g, "")));
        }
      }
      if (msg.raw.role === "user") {
        const content = msg.raw.content || "";
        if (content.length > 20 && content.length < 200) {
          goals.push(content);
        }
      }
    }

    const files = Array.from(fileSet).slice(0, 4);
    const goalText = goals.slice(-2).join("; ") || "Tasks processed";

    return `${goalText} | Files: ${files.join(", ") || "none"}`;
  }
}
