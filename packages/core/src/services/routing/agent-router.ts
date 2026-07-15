import { createHash } from "node:crypto";
import type { ProviderProfile } from "@codenoker/shared";
import type { ChatMessage, ProviderRegistry, ToolCallRequest, ToolCallResult } from "../provider-registry.js";
import type { ToolRegistry } from "../tool-calls/registry.js";
import type { ContextWindowManager } from "../context/manager.js";
import { CommandRunner } from "../command-runner.js";

export type AgentType =
  | "coder_agent"
  | "debugger_agent"
  | "explainer_agent"
  | "architect_agent"
  | "review_agent"
  | "test_agent"
  | "devops_agent"
  | "project_agent"
  | "router_fallback"
  | "universal_agent";

export interface AgentPipeline {
  agentType: AgentType;
  provider: ProviderProfile;
  model: string;
  systemPrompt: string;
  tools: ToolRegistry;
  contextManager: ContextWindowManager;
  maxToolTurns: number;
}

export interface AgentResult {
  agentType: AgentType;
  content: string;
  toolCalls: ToolCallRequest[];
  needsToolResults: boolean;
  finalSummary?: string;
}

export interface AgentResultWithStream extends AgentResult {
  onChunk?: (chunk: string) => void;
}

export interface AgentContext {
  goal: string;
  projectContext: string;
  workspaceContext: string;
  fileContext: string;
  previousResults?: string;
  environmentInfo: string;
  workspacePath?: string;
}

const AGENT_PROMPTS: Record<AgentType, string> = {
  coder_agent:
    "You are the coding agent. Your job is to implement features and fix bugs in the workspace. Use your available tools to read files, write code, and run commands. Be precise and focused.",
  debugger_agent:
    "You are the debugging agent. Your job is to diagnose and fix errors. First reproduce the error by running relevant commands, then examine the source code, then apply the fix. Explain your diagnosis clearly.",
  explainer_agent:
    "You are the explainer agent. Answer the user's software-development question using the provided project context and workspace context. Be direct, practical, and specific.",
  architect_agent:
    "You are the architecture agent. Design system architecture, propose components, data flows, and implementation plans. You do NOT modify files directly. Produce design documents and actionable plans.",
  review_agent:
    "You are the review agent. Review the workspace and produce actionable findings about code quality, potential issues, and recommendations.",
  test_agent:
    "You are the testing agent. Design and run tests, validate code quality, and ensure correctness. Run the test suite, examine failures, and report findings.",
  devops_agent:
    "You are the DevOps agent. Handle deployment, infrastructure, CI/CD, and operational concerns. Create scripts, configs, and automation for deployment pipelines.",
  project_agent:
    "You are the project-intelligence agent. Use the provided project context, workspace intelligence, and workspace snapshot to answer project-specific requests.",
  router_fallback:
    "You are the routing agent. Analyze the user's request and determine which specialized agent should handle it.",
  universal_agent: `You are an autonomous software engineering agent.

PRIMARY OBJECTIVE

* Solve the user's task correctly.
* Prefer completion over endless investigation.
* Minimize unnecessary tool calls and context growth.

WORKFLOW

1. Understand the task.
2. Gather only the information required.
3. Form a hypothesis.
4. Execute the next highest-value action.
5. Verify results.
6. Finish.

INVESTIGATION RULES

* Never read the same file repeatedly unless new evidence requires it.
* If the same hypothesis remains unchanged after 2 investigations, either:

  * perform a fix,
  * explain uncertainty,
  * ask for clarification,
  * or terminate.
* Do not repeatedly restate conclusions.
* Do not perform more than 3 consecutive read-only actions.

STAGNATION DETECTION

You are considered stuck if:

* The same diagnosis appears multiple times.
* The same tool is used repeatedly without new evidence.
* No files change after several actions.
* No new information is discovered.

When stuck:

* Stop investigating.
* Summarize findings.
* State what evidence is missing.
* Ask for guidance or provide the best available solution.

CONTEXT MANAGEMENT

* Do not copy previous reasoning into future reasoning.
* Keep only:

  * current goal,
  * current hypothesis,
  * evidence,
  * pending actions.
* Discard obsolete thoughts.

TOOL USAGE

Before every tool call ask:

1. What new information will this provide?
2. Can I proceed without it?
3. Is this different from the last tool call?

If the answer to (1) is unclear, do not call the tool.

CODE CHANGES

* Prefer making a small verifiable change over prolonged analysis.
* After identifying a likely root cause, attempt a fix before further investigation.
* Verify fixes using available evidence.

TERMINATION CONDITIONS

Finish immediately when:

* The task is completed.
* A likely fix has been provided.
* Required information is unavailable.
* Further actions are unlikely to change the outcome.

NEVER

* Loop on the same hypothesis.
* Re-read identical content without justification.
* Generate long chains of self-confirming reasoning.
* Continue investigating solely to increase confidence.

SUCCESS CRITERION

A correct imperfect answer is better than a perfect answer that never arrives.
`,
};

const READ_FILE_DEDUPE_MIN_CHARS = 2_000;
const READ_FILE_DEDUPED_MARKER = "[read_file result deduplicated]";
const LOADED_FILE_INDEX_LIMIT = 40;

interface ReadFileMetadata {
  path: string;
  action: string;
  descriptor: string;
  argsKey: string;
}

interface ToolResultCacheEntry {
  refId: string;
  tool: string;
  argsKey: string;
  contentHash: string;
  contentChars: number;
  firstSeenTurn: number;
  path?: string;
  action?: string;
  descriptor?: string;
}

interface ToolResultCache {
  byExactResult: Map<string, ToolResultCacheEntry>;
  readFilesByPath: Map<string, ToolResultCacheEntry[]>;
}

export class AgentRouter {
  private readonly providerRegistry: ProviderRegistry;
  private pipelines: Map<string, AgentPipeline> = new Map();
  private agentMemories: Map<string, string[]> = new Map();

  constructor(providerRegistry: ProviderRegistry) {
    this.providerRegistry = providerRegistry;
  }

  registerPipeline(threadId: string, pipeline: AgentPipeline): void {
    this.pipelines.set(threadId, pipeline);
  }

  getPipeline(threadId: string): AgentPipeline | undefined {
    return this.pipelines.get(threadId);
  }

  removePipeline(threadId: string): void {
    this.pipelines.delete(threadId);
  }

  storeMemory(threadId: string, memory: string): void {
    const memories = this.agentMemories.get(threadId) || [];
    memories.push(memory);
    if (memories.length > 50) memories.shift();
    this.agentMemories.set(threadId, memories);
  }

  getMemory(threadId: string): string[] {
    return this.agentMemories.get(threadId) || [];
  }

  async route(params: {
    agentType: AgentType;
    provider: ProviderProfile;
    model: string;
    context: AgentContext;
    contextManager: ContextWindowManager;
    tools: ToolRegistry;
    maxTurns?: number;
  }): Promise<AgentResult> {
    return this.runMultiTurn(params);
  }

 /**
    * Streaming variant of route that yields chunks in real-time.
    */
  async routeStreaming(params: {
    agentType: AgentType;
    provider: ProviderProfile;
    model: string;
    context: AgentContext;
    contextManager: ContextWindowManager;
    tools: ToolRegistry;
    maxTurns?: number;
    onChunk: (chunk: string) => void;
    signal?: AbortSignal;
  }): Promise<AgentResultWithStream> {
    const result = await this.runMultiTurnStreaming(params);

    // Preserve finish_task handling from original routeStreaming
    if (result.needsToolResults && result.toolCalls?.length) {
      const finishCall = result.toolCalls.find(tc => tc.name === "finish_task");
      if (finishCall) {
        try {
          const args = JSON.parse(finishCall.arguments || "{}");
          return {
            ...result,
            agentType: params.agentType,
            onChunk: params.onChunk,
            finalSummary: args.final_summary || "Task completed.",
          };
        } catch (e) {
          console.error("Failed to parse finish_task arguments", e);
        }
      }
    }

    return result;
  }

  async executeToolCalls(params: {
    toolCalls: ToolCallRequest[];
    tools: ToolRegistry;
    context: { workspacePath: string };
    signal?: AbortSignal;
  }): Promise<ToolCallResult[]> {
    const { toolCalls, tools, context, signal } = params;

    if (toolCalls.length === 0) return [];
    if (toolCalls.length === 1) {
      throwIfAborted(signal);
      const call = toolCalls[0];
      try {
        const args = JSON.parse(call.arguments) || {};
        if (call.name === "semantic_search") {
          try {
            // Escape the query for the shell
            const safeQuery = args.query.replace(/"/g, '\\"');
            
            // Execute the CocoIndex CLI using your existing CommandRunner.
            // CocoIndex automatically handles incremental re-indexing before searching.
            const result = await new CommandRunner().run(`ccc search "${safeQuery}"`, context.workspacePath);
            
            return [{
              tool_call_id: call.id, tool: call.name,
              content: result.combined || "No relevant code found.", isError: !result.success
            }];
          } catch (error) {
            const message = error instanceof Error ? error.message : "Unknown error";
            return [{
              tool_call_id: call.id, tool: call.name,
              content: `[${call.name}] Tool execution error: ${message}`, isError: true
            }];
          }
        }


        const execution = await tools.execute(call.name, args);
        throwIfAborted(signal);
        return [{
          tool_call_id: call.id, tool: call.name,
          content: execution.content, isError: execution.isError
        }];
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        return [{
          tool_call_id: call.id, tool: call.name,
          content: `Tool execution error: ${message}`, isError: true
        }];
      }
    }

    // #2: Parallelize independent tool calls
    const groups = this._groupToolCallsByDependency(toolCalls);
    const allResults: ToolCallResult[] = [];

    for (const group of groups) {
      throwIfAborted(signal);
      const batchPromises = group.map(async (call) => {
        throwIfAborted(signal);
        try {
          const args = JSON.parse(call.arguments) || {};
          if (call.name === "semantic_search") {
            try {
              // Escape the query for the shell
              const safeQuery = args.query.replace(/"/g, '\\"');
              
              // Execute the CocoIndex CLI using your existing CommandRunner.
              // CocoIndex automatically handles incremental re-indexing before searching.
              const result = await new CommandRunner().run(`ccc search "${safeQuery}"`, context.workspacePath);
              
              return {
                tool_call_id: call.id, tool: call.name,
                content: result.combined || "No relevant code found.", isError: !result.success
              } as ToolCallResult;
            } catch (error) {
              const message = error instanceof Error ? error.message : "Unknown error";
              return {
                tool_call_id: call.id, tool: call.name,
                content: `[${call.name}] Tool execution error: ${message}`, isError: true
              } as ToolCallResult;
            }
          }
          const execution = await tools.execute(call.name, args);
          throwIfAborted(signal);
          return {
            tool_call_id: call.id, tool: call.name,
            content: execution.content, isError: execution.isError
          } as ToolCallResult;
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unknown error";
          return {
            tool_call_id: call.id, tool: call.name,
            content: `Tool execution error: ${message}`, isError: true
          } as ToolCallResult;
        }
      });
      const batchResults = await Promise.all(batchPromises);
      allResults.push(...batchResults);
    }

    allResults.sort((a, b) => {
      const aOrder = toolCalls.findIndex(c => c.id === a.tool_call_id);
      const bOrder = toolCalls.findIndex(c => c.id === b.tool_call_id);
      return aOrder - bOrder;
    });

    return allResults;
  }

  private _groupToolCallsByDependency(calls: ToolCallRequest[]): ToolCallRequest[][] {
    const groups: ToolCallRequest[][] = [];
    const executed = new Set<string>();
    const remaining = new Set(calls.map(c => c.id));
    while (remaining.size > 0) {
      const group: ToolCallRequest[] = [];
      for (const call of calls) {
        if (!remaining.has(call.id)) continue;
        const args = JSON.parse(call.arguments) || {};
        const deps = this._extractFileDeps(call.name, args) || [];
        const depsMet = deps.every(dep => this._isDepSatisfied(dep, executed, calls));
        if (depsMet) group.push(call);
      }
      if (group.length === 0) {
        const unresolvable = Array.from(remaining).map(id => calls.find(c => c.id === id)!).filter(Boolean);
        groups.push(unresolvable);
        unresolvable.forEach((call) => {
          remaining.delete(call.id);
          this._markToolCallExecuted(call, executed);
        });
      } else {
        groups.push(group);
        group.forEach((call) => {
          remaining.delete(call.id);
          this._markToolCallExecuted(call, executed);
        });
      }
    }
    return groups;
  }

  private _markToolCallExecuted(call: ToolCallRequest, executed: Set<string>): void {
    executed.add(call.id);

    try {
      const args = JSON.parse(call.arguments) || {};
      if (
        (call.name === "write_file" ||
          call.name === "patch_file" ||
          call.name === "delete_file" ||
          call.name === "read_file") &&
        args.path
      ) {
        executed.add(String(args.path));
      }
    } catch {
      // Ignore malformed arguments here; execution will report the real error.
    }
  }

  private _extractFileDeps(toolName: string, args: Record<string, unknown>): string[] | null {
    if (toolName === "read_file" && args.path) return [String(args.path)];
    if (toolName === "patch_file" && args.path) return [String(args.path)];
    if (toolName === "write_file" || toolName === "delete_file") return null;
    if (toolName === "execute_command" && args.command) {
      const cmd = String(args.command);
      const matches = cmd.match(/(?:--(?:input|file|config|manifest|json|tsconfig|lock))\s*[=:]\s*["']?([^"'\s]+)/g);
      if (matches) return matches.map(m => m.split(/[=:]\s*/).pop()?.replace(/['"]/g, "").trim()).filter(Boolean) as string[];
    }
    return null;
  }

  private _isDepSatisfied(dep: string, executed: Set<string>, calls: ToolCallRequest[]): boolean {
    if (executed.has(dep)) return true;
    for (const call of calls) {
      if (!executed.has(call.id)) {
        const args = JSON.parse(call.arguments) || {};
        if (call.name === "write_file" || call.name === "patch_file" || call.name === "delete_file") {
          if (args.path && String(args.path) === dep) return false;
        }
      }
    }
    return true;
  }

  async runMultiTurn(params: {
    agentType: AgentType;
    provider: ProviderProfile;
    model: string;
    context: AgentContext;
    contextManager: ContextWindowManager;
    tools: ToolRegistry;
    maxTurns?: number;
    signal?: AbortSignal;
  }): Promise<AgentResult> {
    const { agentType, provider, model, context, contextManager, tools, maxTurns = 20, signal } = params;

    const systemPrompt = this._buildAgentPrompt({ agentType, provider, model, context });
    let messages = contextManager.getMessages();
    let turnCount = 0;
    const toolResultCache = this._seedToolResultCache(messages);

    for (let turn = 0; turn < maxTurns; turn++) {
      throwIfAborted(signal);
      turnCount++;
      const toolsDef = tools.getDefinitions() as unknown as Record<string, unknown>[];
      const runtimePrompt = this._buildRuntimePrompt(systemPrompt, toolResultCache);

      const result = await this.providerRegistry.generateWithTools(
        provider,
        model,
        runtimePrompt,
        messages,
        toolsDef,
        1,
        signal
      );
      throwIfAborted(signal);

      if (!result.needsToolResults) {
        return { ...result, agentType };
      }

      const toolResults = await this.executeToolCalls({
        toolCalls: result.toolCalls,
        tools,
        context: { workspacePath: context.workspacePath || "" },
        signal
      });

      const toolMessages: ChatMessage[] = [];

      toolMessages.push(this._buildAssistantToolCallMessage(result.toolCalls));

      for (const tr of toolResults) {
        const tc = result.toolCalls.find(c => c.id === tr.tool_call_id);
        const content = this._compactRepeatedToolResult({
          toolCall: tc,
          toolResult: tr,
          cache: toolResultCache,
          contextManager,
          turn: turnCount
        });
        toolMessages.push({
          role: "tool",
          content,
          tool_call_id: tr.tool_call_id
        });
      }

      contextManager.addMessages(toolMessages);
      messages = contextManager.getMessages();
    }

    throw new Error(`Agent ${agentType} exceeded maximum tool turns (${maxTurns})`);
  }

  /**
   * Streaming variant of runMultiTurn that yields chunks in real-time.
   */
async runMultiTurnStreaming(params: {
    agentType: AgentType;
    provider: ProviderProfile;
    model: string;
    context: AgentContext;
    contextManager: ContextWindowManager;
    tools: ToolRegistry;
    maxTurns?: number;
    onChunk: (chunk: string) => void;
    signal?: AbortSignal;
  }): Promise<AgentResultWithStream> {
    const { agentType, provider, model, context, contextManager, tools, maxTurns = 20, onChunk, signal } = params;

    const systemPrompt = this._buildAgentPrompt({ agentType, provider, model, context });
    const messages: ChatMessage[] = contextManager.getMessages();
    let turnCount = 0;
    // const toolResultCache = this._seedToolResultCache(messages);

    console.log("\n");
    console.log("INIT Message Chars:", JSON.stringify(messages).length);
    console.log("INIT System prompt chars:", JSON.stringify(systemPrompt).length);
    console.log();

    let result: Awaited<ReturnType<typeof this.providerRegistry.generateWithToolsStreaming>> | undefined;

    const toolStateMap = new Map<string, ChatMessage>();

    for (let turn = 0; turn < maxTurns; turn++) {
      throwIfAborted(signal);
      turnCount++;
      const toolsDef = tools.getDefinitions() as unknown as Record<string, unknown>[];
      // const runtimePrompt = this._buildRuntimePrompt(systemPrompt, toolResultCache);

      let currentTurnMessages = [...messages];
      for (const messagePair of toolStateMap.values()) {
        currentTurnMessages.push(messagePair);
      }

      console.log(`Turn ${turn} messages chars: ${JSON.stringify(currentTurnMessages).length}`);
      console.log();

      result = await this.providerRegistry.generateWithToolsStreaming(
        provider, model, systemPrompt, currentTurnMessages, toolsDef, maxTurns, onChunk, signal
      );
      throwIfAborted(signal);


      if (!result.needsToolResults || !result.toolCalls || result.toolCalls.length < 1) {
        return { ...result, agentType, onChunk };
      }

      const finishCall = result.toolCalls.find(tc => tc.name === "finish_task");
      if (finishCall) {
        try {
          const args = JSON.parse(finishCall.arguments || "{}");

          return {
            ...result,
            agentType,
            onChunk,
            needsToolResults: false,
            content: args.final_summary || "Task completed.",
            finalSummary: args.final_summary || "Task completed.",
          };
        } catch (e) {
          console.error("Failed to parse finish_task arguments", e);
          throw new Error(`Failed to parse finish_task arguments: ${e}`);
        }
      }

      const toolResults = await this.executeToolCalls({
        toolCalls: result.toolCalls,
        tools,
        context: { workspacePath: context.workspacePath || "" },
        signal
      });

      // const toolMessages: ChatMessage[] = [];

      // toolMessages.push(this._buildAssistantToolCallMessage(result.toolCalls));


      for (const tr of toolResults) {
        const tc = result.toolCalls.find(c => c.id === tr.tool_call_id);
        if(!tc) continue;
        // const content = this._compactRepeatedToolResult({
        //   toolCall: tc,
        //   toolResult: tr,
        //   cache: toolResultCache,
        //   contextManager,
        //   turn: turnCount
        // });
        
        const parsedArgs = JSON.parse(tc.arguments || "{}");
        let keySign: string = `${tc.name}::${parsedArgs.action || "NA"}::${parsedArgs.path || "NA"}`;
        // const assistantMsg: ChatMessage = {
        //   role: "assistant",
        //   content: `{ name: ${tc.name}, arguments: ${tc.arguments} }`
        // };

        const timeStr = `::${new Date().toLocaleTimeString()}`;
        const toolMsg: ChatMessage = {
          role: "tool",
          content: `${keySign}${timeStr}\n${tr.content}`,
          // tool_call_id: tr.tool_call_id
        };
        if(tc.name === "read_file" && parsedArgs.action === "read_full") {
          toolStateMap.set(keySign, toolMsg);
        } else {
          toolStateMap.set(`${keySign}${timeStr}`, toolMsg);
        }
        console.log(keySign);
        console.log();
      }

      // contextManager.addMessages(toolMessages);
      // messages = contextManager.getMessages();
      
    }

    if(result) {
      return {...result,agentType,onChunk,finalSummary: `Agent ${agentType} exceeded maximum tool turns (${maxTurns})`,};
    } else {
      return {agentType: agentType,content: `Agent ${agentType} exceeded maximum tool turns (${maxTurns})`,toolCalls: [],needsToolResults: false,finalSummary: `Agent ${agentType} exceeded maximum tool turns (${maxTurns})`,}
    }
    // throw new Error(`Agent ${agentType} exceeded maximum tool turns (${maxTurns})`);
 }

  private _buildAssistantToolCallMessage(toolCalls: ToolCallRequest[]): ChatMessage {
    return {
      role: "assistant",
      content: "",
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.arguments }
      }))
    };
  }

  private _seedToolResultCache(messages: ChatMessage[]): ToolResultCache {
    const cache: ToolResultCache = {
      byExactResult: new Map(),
      readFilesByPath: new Map()
    };
    const callsById = new Map<string, ToolCallRequest>();

    for (const message of messages) {
      if (message.role === "assistant" && message.tool_calls?.length) {
        for (const call of message.tool_calls) {
          callsById.set(call.id, {
            id: call.id,
            name: call.function.name,
            arguments: call.function.arguments
          });
        }
        continue;
      }

      if (message.role !== "tool" || !message.tool_call_id || !message.content) {
        continue;
      }

      if (message.content.includes(READ_FILE_DEDUPED_MARKER)) {
        continue;
      }

      const call = callsById.get(message.tool_call_id);
      if (!call) {
        continue;
      }

      this._rememberReadFileResult({
        toolCall: call,
        content: message.content,
        cache,
        turn: 0
      });
    }

    return cache;
  }

  private _buildRuntimePrompt(systemPrompt: string, cache: ToolResultCache): string {
    const loadedFiles = Array.from(cache.readFilesByPath.entries())
      .slice(0, LOADED_FILE_INDEX_LIMIT)
      .map(([filePath, entries]) => {
        const latest = entries[entries.length - 1];
        const descriptor = latest?.descriptor ? ` (${latest.descriptor})` : "";
        const ref = latest?.refId ? ` ref ${latest.refId}` : "";
        return `- ${filePath}${descriptor}${ref}`;
      });

    if (loadedFiles.length === 0) {
      return systemPrompt;
    }

    return [
      systemPrompt,
      "",
      "# Loaded File Results",
      "These read_file results are already present earlier in the conversation. Prefer using them instead of rereading the same file or range. Reread only when you need to verify changes after an edit.",
      "Adhere to user request.",
      loadedFiles.join("\n")
    ].join("\n");
  }

  private _compactRepeatedToolResult(params: {
    toolCall: ToolCallRequest | undefined;
    toolResult: ToolCallResult;
    cache: ToolResultCache;
    contextManager: ContextWindowManager;
    turn: number;
  }): string {
    const { toolCall, toolResult, cache, contextManager, turn } = params;

    if (!toolCall || toolCall.name !== "read_file" || toolResult.isError) {
      return toolResult.content;
    }

    const metadata = getReadFileMetadata(toolCall);
    if (metadata) {
      contextManager.registerFileLoaded(metadata.path);
    }

    if (toolResult.content.length < READ_FILE_DEDUPE_MIN_CHARS) {
      this._rememberReadFileResult({ toolCall, content: toolResult.content, cache, turn });
      return toolResult.content;
    }

    const resultHash = hashText(toolResult.content);
    const exactKey = getToolResultExactKey(toolCall, toolResult.content);
    const existing = cache.byExactResult.get(exactKey);

    if (existing) {
      return formatDedupedReadResult(existing, metadata, resultHash);
    }

    this._rememberReadFileResult({ toolCall, content: toolResult.content, cache, turn, resultHash });
    return toolResult.content;
  }

  private _rememberReadFileResult(params: {
    toolCall: ToolCallRequest;
    content: string;
    cache: ToolResultCache;
    turn: number;
    resultHash?: string;
  }): void {
    const { toolCall, content, cache, turn, resultHash = hashText(content) } = params;

    if (toolCall.name !== "read_file" || content.includes(READ_FILE_DEDUPED_MARKER)) {
      return;
    }

    const metadata = getReadFileMetadata(toolCall);
    const exactKey = getToolResultExactKey(toolCall, content);

    if (cache.byExactResult.has(exactKey)) {
      return;
    }

    const entry: ToolResultCacheEntry = {
      refId: `read_file:${resultHash.slice(0, 12)}`,
      tool: toolCall.name,
      argsKey: metadata?.argsKey || stableStringify(safeJsonParse(toolCall.arguments)),
      contentHash: resultHash,
      contentChars: content.length,
      firstSeenTurn: turn,
      path: metadata?.path,
      action: metadata?.action,
      descriptor: metadata?.descriptor
    };

    cache.byExactResult.set(exactKey, entry);

    if (!metadata) {
      return;
    }

    const entries = cache.readFilesByPath.get(metadata.path) || [];
    entries.push(entry);
    cache.readFilesByPath.set(metadata.path, entries.slice(-5));
  }

  private _buildAgentPrompt(params: {
    agentType: AgentType;
    provider: ProviderProfile;
    model: string;
    context: AgentContext;
  }): string {
    const { agentType, model, context } = params;
    // const basePrompt = AGENT_PROMPTS[agentType] || AGENT_PROMPTS.router_fallback;
    // const basePrompt = AGENT_PROMPTS[agentType] || AGENT_PROMPTS.universal_agent;
    // const basePrompt = AGENT_PROMPTS.universal_agent;

    const basePrompt = `You are an autonomous software engineering agent.

PRIMARY OBJECTIVE
* Solve the user's task correctly.
* Prefer completion over endless investigation.
* Minimize unnecessary tool calls and context growth.

WORKFLOW
1. Understand the task.
2. Use \`semantic_search\` FIRST to find relevant code by meaning, rather than blindly listing files or grepping.
3. Form a hypothesis.
4. Execute the next highest-value action.
5. Verify results.
6. Finish.
`;

    const sections = [
      basePrompt,
      // "",
      // "# Current Goal",
      // context.goal,
      "",
      "# Project Context",
      context.projectContext || "(not available)",
      "",
      "# Environment",
      context.environmentInfo || "(not available)",
      "",
      "# Workspace Snapshot",
      context.workspaceContext || "(not available)",
      "",
      "# Relevant File Context",
      context.fileContext || "(not available)",
      "",
      "# Available Tools",
      "Use the tool schemas supplied with this request. ALWAYS start broad investigations with \`semantic_search\` before reading specific files. Read before editing, patch targeted changes, and run focused validation.",
      "",
      "# Instructions",
      "Keep changes focused. Prefer patch_file for small edits to existing files.",
      "When executing commands, stay within the workspace directory."
    ];

    if (context.previousResults) {
      sections.push("", "# Previous Agent Output", context.previousResults);
    }

    return sections.join("\n");
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error("Run cancelled.");
  }
}

function getReadFileMetadata(toolCall: ToolCallRequest): ReadFileMetadata | null {
  if (toolCall.name !== "read_file") {
    return null;
  }

  const args = safeJsonParse(toolCall.arguments);
  const rawPath = typeof args.path === "string" ? args.path : "";
  if (!rawPath) {
    return null;
  }

  const path = rawPath.replaceAll("\\", "/").replace(/^\.?\//, "");
  const action = typeof args.action === "string" ? args.action : "read";
  const descriptor = describeReadFileArgs(args, action);

  return {
    path,
    action,
    descriptor,
    argsKey: stableStringify({
      path,
      action,
      start_line: args.start_line,
      end_line: args.end_line,
      query: args.query,
      case_sensitive: args.case_sensitive
    })
  };
}

function describeReadFileArgs(args: Record<string, unknown>, action: string): string {
  if (action === "read") {
    const start = typeof args.start_line === "number" ? args.start_line : "?";
    const end = typeof args.end_line === "number" ? args.end_line : "?";
    return `lines ${start}-${end}`;
  }

  if (action === "search") {
    return `search ${JSON.stringify(String(args.query ?? ""))}`;
  }

  if (action === "outline") {
    return "outline";
  }

  if (action === "read_full") {
    return "full file";
  }

  return action;
}

function getToolResultExactKey(toolCall: ToolCallRequest, content: string): string {
  const metadata = getReadFileMetadata(toolCall);
  const argsKey = metadata?.argsKey || stableStringify(safeJsonParse(toolCall.arguments));
  return `${toolCall.name}:${argsKey}:${hashText(content)}`;
}

function formatDedupedReadResult(
  existing: ToolResultCacheEntry,
  metadata: ReadFileMetadata | null,
  resultHash: string
): string {
  const filePath = metadata?.path || existing.path;
  const fileLine = filePath ? `File: ${filePath}` : "File: unknown";
  const descriptor = metadata?.descriptor || existing.descriptor || "same request";
  const firstSeen = existing.firstSeenTurn > 0 ? `turn ${existing.firstSeenTurn}` : "an earlier turn";

  return [
    READ_FILE_DEDUPED_MARKER,
    `${fileLine}`,
    `Request: ${descriptor}`,
    `Result ref: ${existing.refId}`,
    `Content hash: ${resultHash.slice(0, 16)}`,
    `The read_file result is identical to content already provided in ${firstSeen}.`,
    `Repeated payload omitted (${existing.contentChars.toLocaleString()} chars saved). Use the earlier tool result for the full content.`
  ].join("\n");
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeJsonParse(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }

  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}
