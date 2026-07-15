import type { AgentProfile, AppState, ProviderProfile } from "@codenoker/shared";

const defaultProviders: ProviderProfile[] = [
  {
    id: "provider_local_llama",
    label: "Local Llama Server",
    kind: "openai-compatible",
    endpoint: "http://127.0.0.1:8123/v1",
    defaultModel: "local-model",
    capabilities: {
      streaming: true,
      toolCalls: true,
      jsonMode: true,
      vision: true
    },
    enabled: true
  }
];

const defaultAgentProfiles: AgentProfile[] = [
  {
    role: "pm",
    providerId: "provider_local_llama",
    model: "local-model",
    reasoning: "medium",
    systemPrompt: "Turn prompts into structured specs."
  },
  {
    role: "architect",
    providerId: "provider_local_llama",
    model: "local-model",
    reasoning: "medium",
    systemPrompt: "Design safe, practical architectures."
  },
  {
    role: "planner",
    providerId: "provider_local_llama",
    model: "local-model",
    reasoning: "medium",
    systemPrompt: "Create clear task plans with dependencies."
  },
  {
    role: "worker",
    providerId: "provider_local_llama",
    model: "local-model",
    reasoning: "medium",
    systemPrompt: "Implement changes carefully and explain decisions."
  },
  {
    role: "qa",
    providerId: "provider_local_llama",
    model: "local-model",
    reasoning: "medium",
    systemPrompt: "Design focused test coverage and validation."
  },
  {
    role: "critic",
    providerId: "provider_local_llama",
    model: "local-model",
    reasoning: "medium",
    systemPrompt: "Find the most important failure modes and risks."
  }
];

export function createDefaultState(dataDir: string): AppState {
  return {
    projects: [],
    threads: [],
    runs: [],
    events: [],
    approvals: [],
    artifacts: [],
    providers: defaultProviders,
    leases: [],
    agentProfiles: defaultAgentProfiles,
    projectContexts: [],
    fileInsights: [],
    contextUpdates: [],
    executionTraces: [],
    threadMemories: [],
    runSummaries: [],
    historicalKnowledge: [],
    rollbackSnapshots: [],
    settings: {
      dataDir,
      cachedWebAccess: "manual",
      defaultProviderId: defaultProviders[0].id,
      defaultModel: defaultProviders[0].defaultModel,
      preferredEditor: "vscode",
      approvalPolicy: "trusted-workspace",
      theme: "codex-dark"
    }
  };
}
