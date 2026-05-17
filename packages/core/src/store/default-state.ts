import type { AgentProfile, AppState, ProviderProfile } from "@mcodex/shared";

const defaultProviders: ProviderProfile[] = [
  {
    id: "provider_openai",
    label: "OpenAI",
    kind: "openai-cloud",
    endpoint: "https://api.openai.com/v1",
    defaultModel: "gpt-5.1-codex",
    apiKeyRef: "OPENAI_API_KEY",
    capabilities: {
      streaming: true,
      toolCalls: true,
      jsonMode: true,
      vision: true
    },
    enabled: true
  },
  {
    id: "provider_lm_studio",
    label: "LM Studio",
    kind: "lm-studio",
    endpoint: "http://localhost:1234/v1",
    defaultModel: "",
    capabilities: {
      streaming: true,
      toolCalls: false,
      jsonMode: true,
      vision: false
    },
    enabled: true
  },
  {
    id: "provider_ollama",
    label: "Ollama",
    kind: "ollama",
    endpoint: "http://localhost:11434/v1",
    defaultModel: "",
    capabilities: {
      streaming: true,
      toolCalls: false,
      jsonMode: true,
      vision: false
    },
    enabled: true
  },
  {
    id: "provider_custom",
    label: "Custom Provider",
    kind: "lm-studio",
    endpoint: "http://localhost:8080/v1",
    defaultModel: "qwen3.6-35b-a3b-q4_k_m",
    capabilities: {
      streaming: true,
      toolCalls: true,
      jsonMode: true,
      vision: true
    },
    enabled: true
  },
];

const defaultAgentProfiles: AgentProfile[] = [
  {
    role: "pm",
    providerId: "provider_openai",
    model: "gpt-5.1-codex",
    reasoning: "medium",
    systemPrompt: "Turn prompts into structured specs."
  },
  {
    role: "architect",
    providerId: "provider_openai",
    model: "gpt-5.1-codex",
    reasoning: "medium",
    systemPrompt: "Design safe, practical architectures."
  },
  {
    role: "planner",
    providerId: "provider_openai",
    model: "gpt-5.1-codex",
    reasoning: "medium",
    systemPrompt: "Create clear task plans with dependencies."
  },
  {
    role: "worker",
    providerId: "provider_openai",
    model: "gpt-5.1-codex",
    reasoning: "medium",
    systemPrompt: "Implement changes carefully and explain decisions."
  },
  {
    role: "qa",
    providerId: "provider_openai",
    model: "gpt-5.1-codex",
    reasoning: "medium",
    systemPrompt: "Design focused test coverage and validation."
  },
  {
    role: "critic",
    providerId: "provider_openai",
    model: "gpt-5.1-codex",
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
