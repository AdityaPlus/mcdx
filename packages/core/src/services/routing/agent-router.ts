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
  | "router_fallback";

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
    "You are the routing agent. Analyze the user's request and determine which specialized agent should handle it."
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
    const { agentType, provider, model, context, contextManager, tools, maxTurns = 20 } = params;

    const systemPrompt = this._buildAgentPrompt({ agentType, provider, model, context });
    const messages = contextManager.getMessages();
    const toolsDef = tools.getDefinitions() as unknown as Record<string, unknown>[];

    const result = await this.providerRegistry.generateWithTools(
      provider,
      model,
      systemPrompt,
      messages,
      toolsDef,
      maxTurns
    );

    if (result.needsToolResults) {
      this.storeMemory("mem_" + Date.now(), `Agent ${agentType} requested ${result.toolCalls.length} tool call(s)`);
    }

    return { ...result, agentType };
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
    const { agentType, provider, model, context, contextManager, tools, maxTurns = 20, onChunk } = params;

    const systemPrompt = this._buildAgentPrompt({ agentType, provider, model, context });
    const messages = contextManager.getMessages();
    const toolsDef = tools.getDefinitions() as unknown as Record<string, unknown>[];

    const result = await this.providerRegistry.generateWithToolsStreaming(
      provider,
      model,
      systemPrompt,
      messages,
      toolsDef,
      maxTurns,
      onChunk
    );

    if (result.needsToolResults) {
      this.storeMemory("mem_" + Date.now(), `Agent ${agentType} requested ${result.toolCalls.length} tool call(s)`);
    }

    return { ...result, agentType, onChunk };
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

    for (let turn = 0; turn < maxTurns; turn++) {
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

    console.log("---INIT MESSAGES CHARS---: ", JSON.stringify(messages).length);

    for (let turn = 0; turn < maxTurns; turn++) {
      const toolsDef = tools.getDefinitions() as unknown as Record<string, unknown>[];

      // console.log(
      //   messages.map((m, i) => ({
      //     idx: i,
      //     role: m.role,
      //     chars: JSON.stringify(m).length
      //   }))
      // );

      const result = await this.providerRegistry.generateWithToolsStreaming(
        provider,
        model,
        systemPrompt,
        messages,
        toolsDef,
        1,
        onChunk
      );

      if (!result.needsToolResults || !result.toolCalls || result.toolCalls.length < 1) {
        return { ...result, agentType, onChunk };
      }

      // ==========================================
      // CRITICAL: INTERCEPT FINISH_TASK IMMEDIATELY
      // ==========================================
      const finishCall = result.toolCalls.find(tc => tc.name === "finish_task");
      if (finishCall) {
        try {
          const args = JSON.parse(finishCall.arguments || "{}");
          
          // Console log for your debugging
          console.log({ 
            name: finishCall.name, 
            success: args.success, 
            summary: args.final_summary, 
          });

          // Break out of the loop and return the agent's finalized results object
          return {
            ...result,
            agentType,
            onChunk,
            // You can attach custom properties to your returned object so the 
            // upstream UI layer knows exactly how to render the final answer
            finalSummary: args.final_summary || "Task completed.",
            // success: args.success ?? false
          };
        } catch (e) {
          // Fallback if the model generated invalid JSON for the tool arguments
          console.error("Failed to parse finish_task arguments", e);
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
        const matchingResult = toolResults.find(tr => tr.tool_call_id === tc.id);
        // console.log({ name: tc.name, args_preview: tc.arguments.length > 60 ? tc.arguments.substring(0, 60) + "..." : tc.arguments, content_chars: matchingResult?.content.length });
        console.log({ name: tc.name, content_chars: matchingResult?.content.length });
      }

      for (const tr of toolResults) {
        toolMessages.push({
          role: "tool",
          content: tr.content,
          tool_call_id: tr.tool_call_id
        });
      }

      contextManager.addMessages(toolMessages);
      messages = contextManager.getMessages();
      console.log("Turn messages chars: ", JSON.stringify(messages).length);
    }

    throw new Error(`Agent ${agentType} exceeded maximum tool turns (${maxTurns})`);
  }

  private _buildAgentPrompt(params: {
    agentType: AgentType;
    provider: ProviderProfile;
    model: string;
    context: AgentContext;
  }): string {
    const { agentType, model, context } = params;
    const basePrompt = AGENT_PROMPTS[agentType] || AGENT_PROMPTS.router_fallback;

    const sections = [
      basePrompt,
      "",
      "# Current Goal",
      context.goal,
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
