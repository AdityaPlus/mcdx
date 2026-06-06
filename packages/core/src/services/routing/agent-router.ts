import type { ProviderProfile } from "@mcodex/shared";
import type { ChatMessage, ProviderRegistry, ToolCallRequest, ToolCallResult } from "../provider-registry.js";
import type { ToolRegistry } from "../tool-calls/registry.js";
import type { ContextWindowManager } from "../context/manager.js";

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
  }): Promise<ToolCallResult[]> {
    const { toolCalls, tools, context } = params;

    if (toolCalls.length === 0) return [];
    if (toolCalls.length === 1) {
      const call = toolCalls[0];
      try {
        const args = JSON.parse(call.arguments) || {};
        const execution = await tools.execute(call.name, args);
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
      const batchPromises = group.map(async (call) => {
        try {
          const args = JSON.parse(call.arguments) || {};
          const execution = await tools.execute(call.name, args);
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
        unresolvable.forEach(c => remaining.delete(c.id));
      } else {
        groups.push(group);
        group.forEach(c => remaining.delete(c.id));
      }
    }
    return groups;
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
  }): Promise<AgentResult> {
    const { agentType, provider, model, context, contextManager, tools, maxTurns = 20 } = params;

    const systemPrompt = this._buildAgentPrompt({ agentType, provider, model, context });
    let messages = contextManager.getMessages();
    let checkpointBoundary = 0;
    let turnCount = 0;

    for (let turn = 0; turn < maxTurns; turn++) {
      turnCount++;
      const toolsDef = tools.getDefinitions() as unknown as Record<string, unknown>[];

      const result = await this.providerRegistry.generateWithTools(
        provider,
        model,
        systemPrompt,
        messages,
        toolsDef,
        1
      );

      if (!result.needsToolResults) {
        return { ...result, agentType };
      }

      const toolResults = await this.executeToolCalls({
        toolCalls: result.toolCalls,
        tools,
        context: { workspacePath: context.workspacePath || "" }
      });

      const toolMessages: ChatMessage[] = [];

      for (const tc of result.toolCalls) {
        toolMessages.push({
          role: "assistant",
          content: "",
          tool_calls: [{ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }]
        });
      }

      for (const tr of toolResults) {
        toolMessages.push({
          role: "tool",
          content: tr.content,
          tool_call_id: tr.tool_call_id
        });
      }

      contextManager.addMessages(toolMessages);
      
      // Automatic checkpoint every 10 turns
      if (turnCount > 0 && turnCount % 10 === 0 && checkpointBoundary === 0) {
        checkpointBoundary = turnCount;
        const checkpoint = contextManager.checkpointAndEvict(checkpointBoundary);
        if (checkpoint) {
          checkpointBoundary = turnCount;
        }
      }
      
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
  }): Promise<AgentResultWithStream> {
    const { agentType, provider, model, context, contextManager, tools, maxTurns = 20, onChunk } = params;

    const systemPrompt = this._buildAgentPrompt({ agentType, provider, model, context });
    let messages = contextManager.getMessages();
    let checkpointBoundary = 0;
    let turnCount = 0;

    console.log("\n");
    console.log("INIT Message Chars:", JSON.stringify(messages).length);
    console.log("INIT System prompt chars:", JSON.stringify(systemPrompt).length);

    let result: Awaited<ReturnType<typeof this.providerRegistry.generateWithToolsStreaming>> | undefined;

    for (let turn = 0; turn < maxTurns; turn++) {
      turnCount++;
      const toolsDef = tools.getDefinitions() as unknown as Record<string, unknown>[];

//       const loadedFiles = contextManager
//         .getLoadedFileContexts()
//         .map(f => f.path)
//         .join("\n");

//       const runtimePrompt = `
// ${systemPrompt}

// Files already loaded:
// ${loadedFiles}

// Do not reread these files unless you need to verify a specific detail.
// `;

      // console.log(`system prompt: ${runtimePrompt}`);
      result = await this.providerRegistry.generateWithToolsStreaming(
        provider, model, systemPrompt, messages, toolsDef, maxTurns, onChunk
      );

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
        context: { workspacePath: context.workspacePath || "" }
      });

      const toolMessages: ChatMessage[] = [];

      for (const tc of result.toolCalls) {
        toolMessages.push({
          role: "assistant",
          content: "",
          tool_calls: [{ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }]
        });
        console.log(`Tool calls: ${tc.name} ${tc.arguments}`);
      }

      for (const tr of toolResults) {
        // const tc = result.toolCalls.find(c => c.id === tr.tool_call_id);

        // if (!tc) continue;

        // const args = JSON.parse(tc.arguments || "{}");

        // if (tc.name === "read_file" && tr.content.includes("File:") && args.path) {
        //   contextManager.registerFileLoaded(args.path);
        // }

        toolMessages.push({
          role: "tool",
          content: tr.content,
          tool_call_id: tr.tool_call_id
        });

      }

      contextManager.addMessages(toolMessages);
      
      // Automatic checkpoint every 10 turns
      if (turnCount > 0 && turnCount % 15 === 0 && checkpointBoundary === 0) {
        checkpointBoundary = turnCount;
        contextManager.checkpointAndEvict(checkpointBoundary);
      }
      
      messages = contextManager.getMessages();
      console.log(`Turn ${turn} messages chars: ${JSON.stringify(messages).length}`);
    }

    if(result) {
      return {...result,agentType,onChunk,finalSummary: `Agent ${agentType} exceeded maximum tool turns (${maxTurns})`,};
    } else {
      return {agentType: agentType,content: `Agent ${agentType} exceeded maximum tool turns (${maxTurns})`,toolCalls: [],needsToolResults: false,finalSummary: `Agent ${agentType} exceeded maximum tool turns (${maxTurns})`,}
    }
    // throw new Error(`Agent ${agentType} exceeded maximum tool turns (${maxTurns})`);
 }

  private _buildAgentPrompt(params: {
    agentType: AgentType;
    provider: ProviderProfile;
    model: string;
    context: AgentContext;
  }): string {
    const { agentType, model, context } = params;
    // const basePrompt = AGENT_PROMPTS[agentType] || AGENT_PROMPTS.router_fallback;
    const basePrompt = AGENT_PROMPTS[agentType] || AGENT_PROMPTS.universal_agent;

    const sections = [
      basePrompt,
      // "",
      // "# Current Goal",
      // context.goal,
      "",
      // "# Project Context",
      // context.projectContext || "(not available)",
      // "",
      // "# Environment",
      // context.environmentInfo || "(not available)",
      // "",
      // "# Workspace Snapshot",
      // context.workspaceContext || "(not available)",
      // "",
      // "# Relevant File Context",
      // context.fileContext || "(not available)",
      // "",
      "# Available Tools",
      "Use the tool schemas supplied with this request. Read before editing, patch targeted changes, and run focused validation.",
      "",
      "# Instructions",
      "Always read files before modifying them. Keep changes focused and minimal. Prefer patch_file for small edits to existing files.",
      "When executing commands, stay within the workspace directory."
    ];

    if (context.previousResults) {
      sections.push("", "# Previous Agent Output", context.previousResults);
    }

    return sections.join("\n");
  }
}
