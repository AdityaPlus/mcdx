import type { ProviderProfile } from "@mcodex/shared";
import type { ProviderRegistry, ToolCallRequest, ToolCallResult } from "../provider-registry.js";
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
    const results: ToolCallResult[] = [];

    for (const call of toolCalls) {
      try {
        const args = JSON.parse(call.arguments) || {};
        const execution = await tools.execute(call.name, args);
        results.push({
          tool_call_id: call.id,
          tool: call.name,
          content: execution.content,
          isError: execution.isError
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error";
        results.push({
          tool_call_id: call.id,
          tool: call.name,
          content: `Tool execution error: ${message}`,
          isError: true
        });
      }
    }

    return results;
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

      const toolMessages: Array<{ role: string; content?: string; tool_calls?: unknown; tool_call_id?: string }> = [];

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

 contextManager.addMessages(toolMessages as Array<{ role: "system" | "user" | "assistant"; content?: string }>);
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

    for (let turn = 0; turn < maxTurns; turn++) {
      const toolsDef = tools.getDefinitions() as unknown as Record<string, unknown>[];

      const result = await this.providerRegistry.generateWithToolsStreaming(
        provider,
        model,
        systemPrompt,
        messages,
        toolsDef,
        1,
        onChunk
      );

      if (!result.needsToolResults) {
        return { ...result, agentType, onChunk };
      }

      const toolResults = await this.executeToolCalls({
        toolCalls: result.toolCalls,
        tools,
        context: { workspacePath: context.workspacePath || "" }
      });

      const toolMessages: Array<{ role: string; content?: string; tool_calls?: unknown; tool_call_id?: string }> = [];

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

      contextManager.addMessages(toolMessages as Array<{ role: "system" | "user" | "assistant"; content?: string }>);
      messages = contextManager.getMessages();
    }

    throw new Error(`Agent ${agentType} exceeded maximum tool turns (${maxTurns})`);
  }

  private _buildAgentPrompt(params: {
    agentType: AgentType;
    provider: ProviderProfile;
    model: string;
    context: AgentContext;
  }): string {
    const { agentType, provider, model, context } = params;
    const basePrompt = AGENT_PROMPTS[agentType] || AGENT_PROMPTS.router_fallback;

    const sections = [
      basePrompt,
      "",
      "# Provider",
      `Model: ${model}`,
      `Endpoint: ${provider.endpoint}`,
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
      "You have access to these tools:",
      "- read_file(path): Read file contents",
      "- write_file(path, content): Write file contents",
      "- list_files(directory, maxDepth): List workspace files",
      "- search_files(pattern, path): Search file contents",
      "- delete_file(path): Delete a file",
      "- execute_command(command, timeoutMs): Run a shell command",
      "- git_diff(path): Show git diff",
      "- git_status: Show git status",
      "- git_log(maxCount, path): Show git log",
      "- git_commit(message): Commit changes",
      "- git_create_branch(branchName): Create a new branch",
      "- browser_navigate(url): Fetch web page content",
      "",
      "# Instructions",
      "Always read files before modifying them. Keep changes focused and minimal.",
      "When executing commands, stay within the workspace directory."
    ];

    if (context.previousResults) {
      sections.push("", "# Previous Agent Output", context.previousResults);
    }

    return sections.join("\n");
  }
}
