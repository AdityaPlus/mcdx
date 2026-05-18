export interface ModelProfile {
  id: string;
  name: string;
  endpoint: string;
  apiKeyRef?: string;
  capabilities: {
    streaming: boolean;
    toolCalls: boolean;
    jsonMode: boolean;
    vision: boolean;
    costPer1M: { prompt: number; completion: number };
    maxTokens: number;
  };
  category: "cheap" | "balanced" | "premium";
}

export interface AgentModelConfig {
  role: string;
  modelId: string;
  reasoning: "low" | "medium" | "high";
}

export interface SmartRoutingConfig {
  defaultProvider: ModelProfile;
  agentConfigs: AgentModelConfig[];
  costBudget?: number;
  preferCost?: boolean;
}

export class SmartModelRouter {
  private readonly config: SmartRoutingConfig;
  private readonly modelMap: Map<string, ModelProfile>;

  constructor(config: SmartRoutingConfig) {
    this.config = config;
    this.modelMap = new Map(config.agentConfigs.map((c) => [c.modelId, config.defaultProvider]));
    for (const agent of config.agentConfigs) {
      const model = this._findModel(agent.modelId, config.defaultProvider);
      if (model) {
        this.modelMap.set(agent.modelId, model);
      }
    }
  }

  getModelForAgent(agentRole: string): ModelProfile {
    const config = this.config.agentConfigs.find((c) => c.role === agentRole);
    if (!config) return this._selectBestModel("balanced");

    const model = this.modelMap.get(config.modelId);
    return model || this._selectBestModel(config.reasoning === "high" ? "premium" : "balanced");
  }

  selectModelForTask(task: string, availableModels: ModelProfile[]): ModelProfile {
    const isComplex = /[architecture|design|refactor|debug|complex|system|scalable]/i.test(task);
    const isSimple = /[format|spell|typo|style|rename]/i.test(task);

    if (isSimple) return this._selectBestModel("cheap", availableModels);
    if (isComplex) return this._selectBestModel("premium", availableModels);
    return this._selectBestModel("balanced", availableModels);
  }

 estimateCost(task: string, tokens: number): number {
    const model = this._selectBestModel("balanced");
    return (tokens / 1_000_000) * (model.capabilities.costPer1M?.prompt || 0);
  }

  private _selectBestModel(category: "cheap" | "balanced" | "premium", fallback?: ModelProfile[]): ModelProfile {
    const available = fallback || [];

    if (available.length > 0) {
      const filtered = available.filter((m) => m.category === category);
      if (filtered.length > 0) return filtered[0];
      return available[0];
    }

    return this.config.defaultProvider;
  }

  private _findModel(modelId: string, fallback: ModelProfile): ModelProfile | undefined {
    for (const [id, model] of this.modelMap) {
      if (id === modelId) return model;
    }
    return fallback;
  }
}
