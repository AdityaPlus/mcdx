import type { ChatMessage } from "../provider-registry.js";

interface GenericMessage {
  role: string;
  content?: string;
}
import type { WorkspaceService } from "../workspace-service.js";
import type { FileInsight, ProjectContext, ThreadMemory } from "@mcodex/shared";

const CONTEXT_BUDGET_CHARS = 48_000;
const COMPRESSION_THRESHOLD = 28_000;
const MIN_CONTEXT_CHARS = 10_000;
const SYSTEM_PROMPT_CHARS = 14_000;
const MESSAGE_OVERHEAD = 150;
const TOOL_MESSAGE_CHARS = 8_000;
const TEXT_MESSAGE_CHARS = 12_000;

// Approximate chars per token (UTF-8 average for code)
const CHARS_PER_TOKEN = 3.5;

interface ContextBudget {
  totalChars: number;
  systemPromptChars: number;
  historyChars: number;
  fileContextChars: number;
  remaining: number;
}

export class ContextWindowManager {
  private readonly workspace: WorkspaceService;
  private readonly conversationHistory: ChatMessage[] = [];
  private contextBudget: ContextBudget = {
    totalChars: 0,
    systemPromptChars: 0,
    historyChars: 0,
    fileContextChars: 0,
    remaining: CONTEXT_BUDGET_CHARS
  };

  constructor(workspace: WorkspaceService) {
    this.workspace = workspace;
  }

  addMessage(role: "system" | "user" | "assistant" | "tool", content: string): void {
    this.conversationHistory.push({ role, content });
    this._recalcBudget();
  }

  addMessages(messages: Array<ChatMessage | GenericMessage>): void {
    for (const msg of messages) {
      this.conversationHistory.push({
        role: msg.role as "system" | "user" | "assistant" | "tool",
        content: msg.content || "",
        tool_call_id: "tool_call_id" in msg && typeof msg.tool_call_id === "string" ? msg.tool_call_id : undefined,
        tool_calls: "tool_calls" in msg && Array.isArray(msg.tool_calls) ? msg.tool_calls : undefined
      });
    }
    this._recalcBudget();
  }

  getMessages(): ChatMessage[] {
    const compacted = this._buildHistoryMessages(
      this.conversationHistory.map((msg) => this._compactMessage(msg)),
      Math.max(MIN_CONTEXT_CHARS, CONTEXT_BUDGET_CHARS - SYSTEM_PROMPT_CHARS)
    );

    return this._repairToolMessageWindow(compacted);
  }

  getBudget(): ContextBudget {
    return { ...this.contextBudget };
  }

  getAvailableBudget(): number {
    return this.contextBudget.remaining;
  }

  // #1: Token-aware compression
  private _countTokens(text: string): number {
    if (!text) return 0;
    return Math.ceil(text.length / CHARS_PER_TOKEN);
  }

  private _countHistoryTokens(): number {
    let total = 0;
    for (const msg of this.conversationHistory) {
      total += this._countTokens(msg.content || "") + Math.ceil(MESSAGE_OVERHEAD / CHARS_PER_TOKEN);
    }
    return total;
  }

  async buildContextWindow({
    projectContext,
    fileInsights,
    threadMemories,
    goal
  }: {
    projectContext: ProjectContext;
    fileInsights: FileInsight[];
    threadMemories: ThreadMemory[];
    goal: string;
  }): Promise<{
    systemPrompt: string;
    contextMessages: ChatMessage[];
    includedFiles: string[];
  }> {
    const history = this._compressHistory();

    let availableBudget = CONTEXT_BUDGET_CHARS - SYSTEM_PROMPT_CHARS;

    const fileContext = await this._selectContextFiles({
      fileInsights,
      threadMemories,
      goal,
      budget: availableBudget
    });

    const historyMessages = this._buildHistoryMessages(history, availableBudget - fileContext.totalChars);

    const systemPrompt = this._buildSystemPrompt({
      projectContext,
      fileInsights,
      includedFiles: fileContext.includedFiles
    });

    const totalChars = SYSTEM_PROMPT_CHARS + fileContext.totalChars + historyMessages.length;

    return {
      systemPrompt,
      contextMessages: historyMessages,
      includedFiles: fileContext.includedFiles
    };
  }

  reset(): void {
    this.conversationHistory.length = 0;
    this._recalcBudget();
  }

  private _recalcBudget(): void {
    let historyChars = 0;
    for (const msg of this.conversationHistory) {
      historyChars += (msg.content || "").length + MESSAGE_OVERHEAD;
    }

    this.contextBudget = {
      totalChars: SYSTEM_PROMPT_CHARS + historyChars,
      systemPromptChars: SYSTEM_PROMPT_CHARS,
      historyChars,
      fileContextChars: 0,
      remaining: CONTEXT_BUDGET_CHARS - SYSTEM_PROMPT_CHARS - historyChars
    };
  }

  private _compressHistory(): ChatMessage[] {
    const history = [...this.conversationHistory];

    if (this.contextBudget.historyChars < COMPRESSION_THRESHOLD) {
      return history;
    }

    const compressed: ChatMessage[] = [];

    // #1: Token-aware compression - count by tokens not just messages
    const totalHistoryTokens = this._countHistoryTokens();
    const userMessages = history.filter((m) => m.role === "user");
    const assistantMessages = history.filter((m) => m.role === "assistant");

    const recentCount = Math.ceil(userMessages.length * 0.4);
    const recentUser = userMessages.slice(-recentCount);
    const recentAssistant = assistantMessages.slice(-recentCount);

    const oldUser = userMessages.slice(0, -recentCount);
    const oldAssistant = assistantMessages.slice(0, -recentCount);

    if (oldUser.length > 0 && oldAssistant.length > 0) {
      const summary = this._summarizePair(oldUser, oldAssistant);
      compressed.push({ role: "user", content: `[Earlier conversation summarized: ${summary}]` });
    }

    compressed.push(...recentUser, ...recentAssistant);

    return compressed;
  }

  private _summarizePair(userMessages: ChatMessage[], assistantMessages: ChatMessage[]): string {
    const userTexts = userMessages.map((m) => m.content?.slice(0, 200) || "").filter(Boolean);
    const assistantTexts = assistantMessages.map((m) => m.content?.slice(0, 200) || "").filter(Boolean);

    const summaries = [...userTexts, ...assistantTexts].slice(0, 8);
    return summaries.join(" ").slice(0, 300);
  }

  private _buildHistoryMessages(history: ChatMessage[], budget: number): ChatMessage[] {
    if (budget <= 0) return [];

    const messages: ChatMessage[] = [];
    let charsUsed = 0;

    for (let i = history.length - 1; i >= 0 && charsUsed < budget; i--) {
      const msg = history[i];
      const content = msg.content || "";
      const msgChars = content.length + MESSAGE_OVERHEAD;

      if (charsUsed + msgChars > budget) {
        const remaining = budget - charsUsed;
        if (remaining > 50) {
          messages.unshift({
            role: msg.role,
            content: this._clipMiddle(content, remaining)
          });
        }
        break;
      }

      messages.unshift(msg);
      charsUsed += msgChars;
    }

    return messages;
  }

  private async _selectContextFiles({
    fileInsights,
    threadMemories,
    goal,
    budget
  }: {
    fileInsights: FileInsight[];
    threadMemories: ThreadMemory[];
    goal: string;
    budget: number;
  }): Promise<{ totalChars: number; includedFiles: string[] }> {
    const includedFiles: string[] = [];
    let totalChars = 0;

    const insights = [...fileInsights].sort((a, b) => {
      const scoreA = (a.isEntryPoint ? 100 : 0) + (a.isCoreModule ? 80 : 0) + (a.role === "config" ? 60 : 0);
      const scoreB = (b.isEntryPoint ? 100 : 0) + (b.isCoreModule ? 80 : 0) + (b.role === "config" ? 60 : 0);
      return scoreB - scoreA;
    });

    const priorityFiles = insights.filter((f) => f.isEntryPoint || f.isCoreModule).slice(0, 4);
    const configFiles = insights.filter((f) => f.role === "config").slice(0, 4);
    const otherFiles = insights.filter((f) => !f.isEntryPoint && !f.isCoreModule && f.role !== "config").slice(0, 8);

    const priorityList = [...priorityFiles, ...configFiles, ...otherFiles];

    for (const insight of priorityList) {
      const fileText = this._buildFileContext(insight);
      const fileChars = fileText.length + MESSAGE_OVERHEAD;

      if (totalChars + fileChars > budget) break;
      if (fileChars > 15000) continue;

      includedFiles.push(insight.path);
      totalChars += fileChars;
    }

    return { totalChars, includedFiles };
  }

  private _buildFileContext(insight: FileInsight): string {
    return [
      `File: ${insight.path}`,
      `Purpose: ${insight.purpose}`,
      `Role: ${insight.role}`,
      `Language: ${insight.language}`,
      `Imports: ${insight.imports.slice(0, 8).join(", ")}`,
      `Exports: ${insight.exports.slice(0, 8).join(", ")}`,
      `Related: ${insight.relatedFiles.slice(0, 6).join(", ")}`
    ].join("\n");
  }

  private _compactMessage(msg: ChatMessage): ChatMessage {
    const compacted: ChatMessage = {
      ...msg,
      content: this._compactContent(msg.content || "", msg.role)
    };

    if (compacted.tool_calls?.length) {
      compacted.tool_calls = compacted.tool_calls.map((call) => {
        const args = call.function.arguments;
        return {
          ...call,
          function: {
            ...call.function,
            arguments:
              args.length > 4_000
                ? JSON.stringify({
                    note: "Large tool arguments omitted from repeated context after execution.",
                    preview: this._clipMiddle(args, 2_000)
                  })
                : args
          }
        };
      });
    }

    return compacted;
  }

  private _compactContent(content: string, role: string): string {
    if (!content) return "";

    if (role === "tool") {
      return this._clipMiddle(content, TOOL_MESSAGE_CHARS);
    }

    if (content.length > TEXT_MESSAGE_CHARS) {
      return this._clipMiddle(content, TEXT_MESSAGE_CHARS);
    }

    return content;
  }

  private _clipMiddle(content: string, maxChars: number): string {
    if (content.length <= maxChars) return content;
    if (maxChars <= 120) return content.slice(0, maxChars);

    const headChars = Math.floor(maxChars * 0.62);
    const tailChars = Math.max(80, maxChars - headChars - 96);
    return [
      content.slice(0, headChars).trimEnd(),
      "",
      `[... ${content.length - headChars - tailChars} characters omitted from repeated context ...]`,
      "",
      content.slice(-tailChars).trimStart()
    ].join("\n");
  }

  private _repairToolMessageWindow(messages: ChatMessage[]): ChatMessage[] {
    const repaired = [...messages];

    while (repaired[0]?.role === "tool") {
      repaired.shift();
    }

    if (repaired.length < this.conversationHistory.length) {
      repaired.unshift({
        role: "user",
        content: `[Earlier context compressed: ${this.conversationHistory.length - repaired.length} older message(s) omitted. Keep using the current goal and the visible tool results.]`
      });
    }

    return repaired;
  }

  private _buildSystemPrompt({
    projectContext,
    fileInsights,
    includedFiles
  }: {
    projectContext: ProjectContext;
    fileInsights: FileInsight[];
    includedFiles: string[];
  }): string {
    const keyFiles = includedFiles.length > 0
      ? `\n\n# Key Files (context included):\n${includedFiles.map((f) => `- ${f}`).join("\n")}`
      : "";

    const coreModules = fileInsights
      .filter((f) => f.isCoreModule || f.isEntryPoint)
      .slice(0, 8)
      .map((f) => f.path)
      .join(", ");

    return [
      `# Project Context`,
      `Workspace: ${projectContext.summary}`,
      `Purpose: ${projectContext.purpose}`,
      `Tech Stack: ${projectContext.techStack.join(", ") || "Unknown"}`,
      projectContext.coreModules.length > 0 ? `Core Modules: ${projectContext.coreModules.join(", ")}` : "",
      projectContext.entryPoints.length > 0 ? `Entry Points: ${projectContext.entryPoints.join(", ")}` : "",
      coreModules ? `Key Files: ${coreModules}` : "",
      projectContext.criticNotes.length > 0 ? `# Critic Notes\n${projectContext.criticNotes.join("\n")}` : "",
      keyFiles,
      "",
      `# Instructions`,
      `You are working in a real workspace. Use your available tools (read_file, patch_file, write_file, execute_command, git_diff, etc.) to complete the user's goal.`,
      `Always read files before modifying them. Only include files in your context that are directly relevant to the current goal.`,
      `Keep changes focused and minimal. Prefer patch_file for targeted edits to existing files and write_file for new files or full rewrites.`,
      `When executing commands, be aware of the workspace context. Do not run commands that escape the workspace directory.`
    ].filter(Boolean).join("\n");
  }
}
