import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  Artifact,
  ApprovalRequest,
  CommandAnalysis,
  ContextUpdateRecord,
  CreateProjectInput,
  CreateRunInput,
  CreateThreadInput,
  ExecutionTrace,
  FileInput,
  FileInsight,
  HistoricalKnowledgeEntry,
  ProjectContext,
  Project,
  ProviderProfile,
  ProviderTestResult,
  ResolveApprovalInput,
  RollbackSnapshot,
  RunSummaryRecord,
  Run,
  RunEvent,
  SaveProviderInput,
  SaveSettingsInput,
  Snapshot,
  Thread,
  ThreadMemory
} from "@codenoker/shared";
import {
  ACTION_PLAN_PROMPT,
  ARCHITECT_PROMPT,
  ATTACHMENT_ANALYSIS_PROMPT,
  AUTONOMY_CHECK_PROMPT,
  EXPLAINER_PROMPT,
  EXECUTION_PLAN_PROMPT,
  FILE_GENERATION_PROMPT,
  INPUT_INTENT_REVIEW_PROMPT,
  PLANNER_PROMPT,
  PM_PROMPT,
  PROJECT_REPORT_PROMPT,
  REVIEW_PROMPT,
  RUN_SUMMARY_PROMPT,
  SELF_HEAL_PROMPT,
  TEST_REPORT_PROMPT,
  WORKSPACE_REVIEW_PROMPT,
  DEVOPS_DOCKER_PROMPT,
  DEVOPS_CICD_PROMPT,
  DEVOPS_INFRA_PROMPT,
  DEVOPS_DEPLOY_PROMPT,
  DEVOPS_NETWORK_PROMPT,
  DEVOPS_AGENT_PROMPT
} from "../prompts.js";
import { createDefaultState } from "../store/default-state.js";
import { FileStateStore } from "../store/file-state-store.js";
import { ProviderRegistry, type ProviderActivity, type ProviderStreamEvent, isRetryableError, computeBackoffMs } from "./provider-registry.js";
import { detectPythonPath } from "./python-path.js";
import { createId } from "../utils/id.js";
import { nowIso } from "../utils/time.js";
import { WorkspaceService } from "./workspace-service.js";
import { CommandRunner, type CommandResult } from "./command-runner.js";
import { WorktreeManager } from "./worktree-manager.js";
import { ToolRegistry } from "./tool-calls/registry.js";
import { ContextWindowManager } from "./context/manager.js";
import { AgentRouter } from "./routing/agent-router.js";
import { KnowledgeStore } from "./memory/knowledge-store.js";
import { TerminalSessionManager } from "./terminal/session-manager.js";
import { BrowserService } from "./browser/service.js";
import { SmartModelRouter, type ModelProfile, type AgentModelConfig } from "./smart-routing/model-router.js";
import { CodeIntelligenceService, type CodeIndexSummary } from "./code-intelligence/index.js";

interface UserIntentPayload {
  status: string;
  intent: string;
  confidence: number;
  reasoning: string;
  entities: {
    language: string;
    framework: string;
    task: string;
    project_context: string;
    constraints: string;
  },
  next_action: {
    agent: string;
    prompt: string;
  },
  user_message: string;
}

interface SpecPayload {
  summary: string;
  goals: string[];
  constraints: string[];
  acceptanceCriteria: string[];
}

interface ArchitecturePayload {
  components: string[];
  dataFlow: string[];
  risks: string[];
  rollout: string[];
}

interface PlanningPayload {
  tasks: string[];
  milestones: string[];
  validation: string[];
}

interface ReviewPayload {
  approvals: string[];
  testFocus: string[];
  cautions: string[];
}

interface ExecutionBlueprintFilePayload {
  path: string;
  reason: string;
  purpose: string;
}

interface ExecutionCommandPayload {
  command: string;
  reason: string;
}

interface ExecutionBlueprintPayload {
  summary: string;
  files: ExecutionBlueprintFilePayload[];
  commands: ExecutionCommandPayload[];
  validation: string[];
}

interface ExecutionFilePayload {
  path: string;
  reason: string;
  content: string;
}

interface WorkspaceReviewPayload {
  summary: string;
  findings: Array<{
    severity: "high" | "medium" | "low";
    file: string;
    issue: string;
    recommendation: string;
  }>;
  nextSteps: string[];
}

interface RunSummaryPayload {
  overview: string;
  whatBuilt: string[];
  howItWorks: string[];
  runInstructions: string[];
  testInstructions: string[];
  remainingWork: string[];
}

interface AutonomyDecisionPayload {
  shouldContinue: boolean;
  rationale: string;
  nextGoal: string;
  focusTasks: string[];
}

interface ProjectContextBundle {
  context: ProjectContext;
  fileInsights: FileInsight[];
  update: ContextUpdateRecord;
  codeIntelligence?: CodeIndexSummary;
}

const PROJECT_BRIEF_MAX_CHARS = 12_000;
const PROJECT_BRIEF_FILE_LIMIT = 16;
const PROJECT_BRIEF_HISTORY_LIMIT = 3;

interface QualityCommandResult {
  command: string;
  reason: string;
  result: CommandResult;
  analysis: CommandAnalysis;
}

interface EnvironmentToolSnapshot {
  name: string;
  available: boolean;
  version: string;
  location: string;
}

interface EnvironmentSnapshotPayload {
  workspacePath: string;
  platform: string;
  shell: string;
  pythonPath: string;
  manifests: string[];
  tools: EnvironmentToolSnapshot[];
  capturedAt: string;
}

interface TestReportPayload {
  summary: string;
  overallStatus: "pass" | "issues" | "blocked";
  commandsRun: Array<{
    command: string;
    success: boolean;
    summary: string;
    exitCode: number | null;
  }>;
  issues: Array<{
    severity: "high" | "medium" | "low";
    file: string;
    issue: string;
    evidence: string;
    recommendation: string;
  }>;
  recommendations: string[];
}

interface AlignmentReport {
  summary: string;
  matchedTasks: Array<{
    task: string;
    files: string[];
    commands: string[];
  }>;
  unalignedFiles: string[];
  unalignedCommands: string[];
  remainingTasks: string[];
  shouldReplan: boolean;
}

interface ExecutionDirective {
  reason: string;
  focusTasks: string[];
  source: "initial" | "autonomous" | "adaptive";
}

type QueuedAction =
  | {
    kind: "write-batch";
    files: ExecutionFilePayload[];
  }
  | {
    kind: "shell";
    command: string;
    reason: string;
  };

class RunCancelledError extends Error {
  constructor(message = "Run cancelled.") {
    super(message);
    this.name = "RunCancelledError";
  }
}

export class CodexCore extends EventEmitter {
 private state = createDefaultState("");
  private readonly store: FileStateStore;
  private readonly providers = new ProviderRegistry();
  private readonly workspace = new WorkspaceService();
  private readonly commands = new CommandRunner();
  private worktree: WorktreeManager | null = null;
  private contextManagers = new Map<string, ContextWindowManager>();
  private readonly agentRouter = new AgentRouter(this.providers);
  private knowledgeStore = new KnowledgeStore("");
  private terminalManager = new TerminalSessionManager();
  private browserService = new BrowserService();
  private readonly codeIntelligence: CodeIntelligenceService;
  private smartRouter: SmartModelRouter | null = null;
  private readonly activeRunControllers = new Map<string, AbortController>();
  private _dataDir = "";
  private contextCache = new Map<string, { fingerprint: string; contextBundle: ProjectContextBundle; injectedAt: number; ttlMs: number }>();
  private readonly CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000;

  constructor(dataDir: string) {
    super();
    this._dataDir = dataDir;
    this.store = new FileStateStore(dataDir);
    this.codeIntelligence = new CodeIntelligenceService(dataDir, this.workspace);
  }

  static async create(dataDir: string): Promise<CodexCore> {
    const core = new CodexCore(dataDir);
    await core.init();
    return core;
  }

  private async init(): Promise<void> {
    this.state = await this.store.load();

    let dirty = this.normalizeState();

    if (!this.state.settings.pythonPath) {
      this.state.settings.pythonPath = detectPythonPath();
      dirty = true;
    }

    this.worktree = new WorktreeManager(this._dataDir);
    this.knowledgeStore = new KnowledgeStore(this._dataDir);
    await this.knowledgeStore.load();

    this._initSmartRouter();

    if (dirty) {
      await this.persist();
    }
  }

  private _initSmartRouter(): void {
    const providers = this.state.providers.filter((p) => p.enabled);
    if (providers.length === 0) return;

    const defaultProvider = providers[0];
    const modelProfiles: ModelProfile[] = providers.map((p) => ({
      id: p.id,
      name: p.label,
      endpoint: p.endpoint,
      apiKeyRef: p.apiKeyRef,
      capabilities: {
        streaming: p.capabilities.streaming,
        toolCalls: p.capabilities.toolCalls,
        jsonMode: p.capabilities.jsonMode,
        vision: p.capabilities.vision,
        costPer1M: { prompt: 0, completion: 0 },
        maxTokens: 128000
      },
      category: this._inferCategory(p)
    }));

    const agentConfigs: AgentModelConfig[] = [
      { role: "coder_agent", modelId: defaultProvider.id, reasoning: "high" },
      { role: "debugger_agent", modelId: defaultProvider.id, reasoning: "high" },
      { role: "architect_agent", modelId: defaultProvider.id, reasoning: "high" },
      { role: "explainer_agent", modelId: defaultProvider.id, reasoning: "low" },
      { role: "review_agent", modelId: defaultProvider.id, reasoning: "medium" },
      { role: "test_agent", modelId: defaultProvider.id, reasoning: "medium" },
      { role: "devops_agent", modelId: defaultProvider.id, reasoning: "medium" },
      { role: "project_agent", modelId: defaultProvider.id, reasoning: "low" }
    ];

    this.smartRouter = new SmartModelRouter({
      defaultProvider: modelProfiles[0],
      agentConfigs
    });
  }

  private _inferCategory(provider: ProviderProfile): "cheap" | "balanced" | "premium" {
    const kind = provider.kind;
    if (kind === "ollama" || kind === "lm-studio") return "cheap";
    if (kind === "openai-cloud") return "premium";
    if (kind === "anthropic") return "premium";
    if (kind === "gemini") return "balanced";
    return "balanced";
  }

  private resolveModelForAgent(agentType: string): { model: string; provider: ProviderProfile } | null {
    if (!this.smartRouter) return null;

    const model = this.smartRouter.getModelForAgent(agentType);
    const provider = this.state.providers.find((p) => p.id === model.id && p.enabled);
    if (!provider) return null;

    return {
      model: provider.defaultModel,
      provider
    };
  }

  getSnapshot(): Snapshot {
    return {
      projects: [...this.state.projects],
      threads: [...this.state.threads],
      runs: [...this.state.runs],
      events: [...this.state.events],
      approvals: [...this.state.approvals],
      artifacts: [...this.state.artifacts],
      providers: [...this.state.providers],
      leases: [...this.state.leases],
      agentProfiles: [...this.state.agentProfiles],
      projectContexts: [...this.state.projectContexts],
      fileInsights: [...this.state.fileInsights],
      contextUpdates: [...this.state.contextUpdates],
      executionTraces: [...this.state.executionTraces],
      threadMemories: [...this.state.threadMemories],
      runSummaries: [...this.state.runSummaries],
      historicalKnowledge: [...this.state.historicalKnowledge],
      rollbackSnapshots: [...this.state.rollbackSnapshots],
      settings: { ...this.state.settings }
    };
  }

  async createProject(input: CreateProjectInput): Promise<Project> {
    const timestamp = nowIso();
    const project: Project = {
      id: createId("project"),
      name: input.name.trim(),
      workspacePath: path.resolve(input.workspacePath),
      defaultBranch: input.defaultBranch?.trim() || "main",
      preferredEditor: input.preferredEditor || "vscode",
      createdAt: timestamp,
      updatedAt: timestamp
    };

    this.state.projects.unshift(project);
    const thread = this.createPrimaryThreadForProject(project, "New Project", timestamp);
    this.state.threads.unshift(thread);
    // --- ADD THIS BLOCK ---
    // Fire and forget the initial codebase indexing
    this.commands.run("ccc index", project.workspacePath).catch(err => {
      console.warn(`Failed to initialize CocoIndex for project ${project.name}:`, err);
    });
    // ----------------------
    await this.persist();
    return project;
  }

  async deleteProject(projectId: string): Promise<void> {
    const project = this.requireProject(projectId);
    const threadIds = new Set(
      this.state.threads.filter((thread) => thread.projectId === projectId).map((thread) => thread.id)
    );
    const runIds = new Set(
      this.state.runs.filter((run) => run.projectId === projectId).map((run) => run.id)
    );

    this.state.projects = this.state.projects.filter((entry) => entry.id !== projectId);
    this.state.threads = this.state.threads.filter((thread) => !threadIds.has(thread.id));
    this.state.runs = this.state.runs.filter((run) => !runIds.has(run.id));
    this.state.events = this.state.events.filter((event) => !runIds.has(event.runId));
    this.state.approvals = this.state.approvals.filter((approval) => !runIds.has(approval.runId));
    this.state.artifacts = this.state.artifacts.filter((artifact) => !runIds.has(artifact.runId));
    this.state.leases = this.state.leases.filter((lease) => lease.projectId !== projectId);
    this.state.projectContexts = this.state.projectContexts.filter((context) => context.projectId !== projectId);
    this.state.fileInsights = this.state.fileInsights.filter((insight) => insight.projectId !== projectId);
    this.state.contextUpdates = this.state.contextUpdates.filter((update) => update.projectId !== projectId);
    this.state.executionTraces = this.state.executionTraces.filter((trace) => trace.projectId !== projectId);
    this.state.threadMemories = this.state.threadMemories.filter((memory) => memory.projectId !== projectId);
    this.state.runSummaries = this.state.runSummaries.filter((summary) => summary.projectId !== projectId);
    this.state.historicalKnowledge = this.state.historicalKnowledge.filter((entry) => entry.projectId !== projectId);
    this.state.rollbackSnapshots = this.state.rollbackSnapshots.filter((snapshot) => snapshot.projectId !== projectId);

    await this.knowledgeStore.clearKnowledgeByProject(projectId);
    await this.knowledgeStore.clearMemoriesByProject(projectId);

    if (this.state.settings.defaultProviderId && !this.state.providers.some((provider) => provider.id === this.state.settings.defaultProviderId)) {
      this.state.settings.defaultProviderId = this.state.providers[0]?.id;
    }

    this.emit("event", {
      id: createId("event"),
      runId: "",
      timestamp: nowIso(),
      source: "system",
      kind: "status",
      message: `Deleted project ${project.name}.`
    } satisfies RunEvent);

    await this.persist();
  }

  async createThread(input: CreateThreadInput): Promise<Thread> {
    const project = this.requireProject(input.projectId);
    const timestamp = nowIso();
    const title = input.title.trim() || "New Project";
    const existingThread = this.getPrimaryThreadForProject(project.id);

    if (existingThread) {
      existingThread.title = title;
      existingThread.updatedAt = timestamp;
      this.rehomeProjectRunsToThread(project.id, existingThread.id);
      this.removeDuplicateThreadsForProject(project.id, existingThread.id);
      await this.persist();
      return existingThread;
    }

    const thread = this.createPrimaryThreadForProject(project, title, timestamp);
    this.state.threads.unshift(thread);
    await this.persist();
    return thread;
  }

  async saveProvider(input: SaveProviderInput): Promise<ProviderProfile> {
    const provider: ProviderProfile = {
      id: input.id ?? createId("provider"),
      label: input.label.trim(),
      kind: input.kind,
      endpoint: input.endpoint.trim(),
      defaultModel: input.defaultModel.trim(),
      apiKeyRef: input.apiKeyRef?.trim(),
      headers: input.headers,
      capabilities: this.providers.inferCapabilities(input.kind),
      enabled: input.enabled ?? true
    };

    this.state.providers = [
      provider,
      ...this.state.providers.filter((entry) => entry.id !== provider.id)
    ];

    this.state.settings.defaultProviderId ??= provider.id;
    this.state.settings.defaultModel ??= provider.defaultModel;
    await this.persist();
    return provider;
  }

  async deleteProvider(input: string): Promise<void> {
    this.state.providers = [...this.state.providers.filter((entry) => entry.id !== input)];
    this.state.settings.defaultProviderId ??= this.state.providers[0].id;
    this.state.settings.defaultModel ??= this.state.providers[0].defaultModel;
    await this.persist();
  }

  async saveSettings(input: SaveSettingsInput): Promise<Snapshot["settings"]> {
    if (input.defaultProviderId !== undefined) {
      if (!this.state.providers.some((provider) => provider.id === input.defaultProviderId)) {
        throw new Error("Default provider not found.");
      }
      this.state.settings.defaultProviderId = input.defaultProviderId;
    }

    if (input.defaultModel !== undefined) {
      this.state.settings.defaultModel = input.defaultModel.trim();
    }

    if (input.pythonPath !== undefined) {
      this.state.settings.pythonPath = input.pythonPath.trim() || undefined;
    }

    if (input.preferredEditor !== undefined) {
      this.state.settings.preferredEditor = input.preferredEditor;
    }

    if (input.approvalPolicy !== undefined) {
      this.state.settings.approvalPolicy = input.approvalPolicy;
    }

    if (input.cachedWebAccess !== undefined) {
      this.state.settings.cachedWebAccess = input.cachedWebAccess;
    }

    if (input.theme !== undefined) {
      this.state.settings.theme = input.theme;
    }

    if (input.modelsDir !== undefined) {
      this.state.settings.modelsDir = input.modelsDir;
    }

    await this.persist();
    return { ...this.state.settings };
  }

  async testProvider(providerId: string): Promise<ProviderTestResult> {
    const provider = this.requireProvider(providerId);
    return this.providers.testConnection(provider);
  }

  async retryRun(runId: string): Promise<Run> {
    const previousRun = this.requireRun(runId);
    const thread = this.requireThread(previousRun.threadId);

    return this.createRun({
      threadId: thread.id,
      goal: previousRun.goal,
      mode: previousRun.mode,
      providerId: previousRun.providerId,
      model: previousRun.model
    });
  }

  async createRun(input: CreateRunInput): Promise<Run> {
    const requestedThread = this.requireThread(input.threadId);
    const project = this.requireProject(requestedThread.projectId);
    const thread = this.getPrimaryThreadForProject(project.id) || requestedThread;
    this.rehomeProjectRunsToThread(project.id, thread.id);
    this.removeDuplicateThreadsForProject(project.id, thread.id);
    const provider = this.resolveProvider(input.providerId);
    const model = input.model || (provider ? provider.defaultModel : this.state.settings.defaultModel);
    const timestamp = nowIso();

    const tokenBudget = this.state.settings.maxRunTokenBudget || 1_000_000;
    const run: Run = {
      id: createId("run"),
      threadId: thread.id,
      projectId: project.id,
      goal: input.goal.trim(),
      mode: input.mode ?? "code",
      stage: "intake",
      status: "queued",
      providerId: provider?.id,
      model,
      approvalIds: [],
      artifactIds: [],
      autonomous: this.state.settings.approvalPolicy === "trusted-workspace",
      iterationCount: 0,
      maxIterations: 10,
      tokenBudget,
      tokensUsed: 0,
      metrics: {
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCost: 0,
        providerCalls: 0,
        stageDurations: []
      },
      createdAt: timestamp,
      updatedAt: timestamp
    };

    this.state.runs.unshift(run);
    thread.lastRunId = run.id;
    thread.updatedAt = timestamp;
    this.ensureExecutionTrace(run);
    this.updateThreadMemory(run);

    if (input.files && input.files.length > 0) {
      for (const file of input.files) {
        const artifactId = createId("artifact");
        const artifact: Artifact = {
          id: artifactId,
          runId: run.id,
          kind: file.kind === "image" ? "note" : "log",
          label: file.name,
          content: JSON.stringify({ mimeType: file.mimeType, size: file.size, kind: file.kind }),
          createdAt: timestamp
        };
        this.state.artifacts.unshift(artifact);
        run.artifactIds.push(artifactId);
      }
    }

    // this.pushDetailedEvent(run.id, "user", "goal", "New request received.", [
    //   `Goal: ${run.goal}`,
    //   `Mode: ${run.mode}`,
    //   `Autonomous execution: ${run.autonomous ? "enabled" : "disabled"}`
    // ]);
    this.pushDetailedEvent(run.id, "user", "goal", "", [run.goal]);
    
    await this.persist();

    const controller = new AbortController();
    this.activeRunControllers.set(run.id, controller);

    void this.providers.withStreamHandler(
      this.createProviderStreamReporter(run.id),
      async () => {
        try {
          await this.startPmRun(run.id, input.files);
        } catch (error) {
          if (this.isCancellationError(error) || controller.signal.aborted) {
            await this.markRunCancelled(run.id, "Run stopped.");
            return;
          }
          await this.failRun(run.id, error);
        } finally {
          this.activeRunControllers.delete(run.id);
        }
      }
    );
    return this.requireRun(run.id);
  }

  async cancelRun(runId: string): Promise<Run> {
    const run = this.requireRun(runId);

    if (this.isTerminalRun(run)) {
      return { ...run };
    }

    this.activeRunControllers.get(runId)?.abort();
    await this.markRunCancelled(runId, "Run stopped by user.");
    return { ...this.requireRun(runId) };
  }

  async resolveApproval(input: ResolveApprovalInput): Promise<void> {
    const approval = this.state.approvals.find((entry) => entry.id === input.approvalId);

    if (!approval) {
      throw new Error("Approval request not found.");
    }

    if (approval.status !== "pending") {
      return;
    }

    approval.status = input.approved ? "approved" : "rejected";
    approval.resolvedAt = nowIso();

    const run = this.requireRun(approval.runId);

    if (!input.approved) {
      run.status = "cancelled";
      run.stage = "cancelled";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "system", "approval", `Approval rejected: ${approval.title}`, [
        approval.description
      ]);
      await this.persist();
      return;
    }

    this.pushDetailedEvent(run.id, "system", "approval", `Approval granted: ${approval.title}`, [
      approval.description
    ]);
    await this.persist();

    try {
      if (approval.tool === "worktree") {
        await this.prepareWorkspace(run.id);
      } else {
        await this.executeApprovedAction(approval);
      }

      approval.executedAt = nowIso();
      await this.persist();

      await this.advanceExecutionQueue(run.id);
    } catch (error) {
      await this.failRun(run.id, error);
    }
  }

  private createToolRegistryForRun(run: Run, abortSignal?: AbortSignal): ToolRegistry {
    if (!this.worktree) {
      this.worktree = new WorktreeManager(this._dataDir);
    }
    const registry = new ToolRegistry({
      workspacePath: this.getWorkspacePathForRun(run),
      workspace: this.workspace,
      worktree: this.worktree,
      commandRunner: this.commands,
      codeIntelligence: this.codeIntelligence,
      dataDir: this._dataDir,
      abortSignal
    });
    if (this.browserService) {
      registry.wireBrowserService(this.browserService);
    }
    return registry;
  }

  private getContextManager(runId: string): ContextWindowManager {
    let manager = this.contextManagers.get(runId);
    if (!manager) {
      manager = new ContextWindowManager(this.workspace);
      this.contextManagers.set(runId, manager);
    }
    return manager;
  }

  private async executeToolCalls(runId: string, toolCalls: Array<{ id: string; name: string; arguments: string }>): Promise<Array<{ tool_call_id: string; tool: string; content: string; isError: boolean }>> {
    const run = this.requireRun(runId);
    const workspacePath = this.getWorkspacePathForRun(run);
    const signal = this.getRunAbortSignal(runId);
    this.assertRunActive(runId);
    const tools = this.createToolRegistryForRun(run, signal);

    const results = await this.agentRouter.executeToolCalls({
      toolCalls,
      tools,
      context: { workspacePath },
      signal
    });

    for (const result of results) {
      if (result.isError) {
        this.attachArtifact(runId, "note", `Tool Error: ${result.tool}`, result.content);
      }
    }

    return results;
  }

 private async storeRunKnowledge(run: Run, summary: RunSummaryRecord): Promise<void> {
    await this.knowledgeStore.storeRunSummary({
      runId: run.id,
      projectId: run.projectId,
      overview: summary.overview,
      whatBuilt: summary.whatBuilt,
      howItWorks: summary.howItWorks,
      runInstructions: summary.runInstructions,
      testInstructions: summary.testInstructions,
      remainingWork: summary.remainingWork
    }, run.projectId);
  }

  private async queryRelatedKnowledge(run: Run, goal: string): Promise<{ knowledge: string[]; patterns: string[] }> {
    const workspacePath = this.getWorkspacePathForRun(run);
    let workspaceFiles: string[] = [];
    try {
      workspaceFiles = await this.workspace.listWorkspaceFiles(workspacePath, 600);
    } catch {
      workspaceFiles = [];
    }
    const queryResult = await this.knowledgeStore.queryKnowledge({
      goal,
      workspacePath,
      projectId: run.projectId,
      topK: 5,
      workspaceFiles
    });

    const patterns = await this.knowledgeStore.getRelatedPatterns(goal, run.projectId);

    return {
      knowledge: queryResult.entries.map((e) => `${e.goal}: ${e.summary}`),
      patterns
    };
  }

  private normalizeState(): boolean {
    const baseState = createDefaultState(this._dataDir);
    let dirty = false;

    if (!Array.isArray(this.state.projects)) {
      this.state.projects = [...baseState.projects];
      dirty = true;
    }

    if (!Array.isArray(this.state.threads)) {
      this.state.threads = [...baseState.threads];
      dirty = true;
    }

    if (!Array.isArray(this.state.runs)) {
      this.state.runs = [...baseState.runs];
      dirty = true;
    }

    if (!Array.isArray(this.state.events)) {
      this.state.events = [...baseState.events];
      dirty = true;
    }

    if (!Array.isArray(this.state.approvals)) {
      this.state.approvals = [...baseState.approvals];
      dirty = true;
    }

    if (!Array.isArray(this.state.artifacts)) {
      this.state.artifacts = [...baseState.artifacts];
      dirty = true;
    }

    if (!Array.isArray(this.state.providers)) {
      this.state.providers = [...baseState.providers];
      dirty = true;
    }

    if (!Array.isArray(this.state.leases)) {
      this.state.leases = [...baseState.leases];
      dirty = true;
    }

    if (!Array.isArray(this.state.agentProfiles)) {
      this.state.agentProfiles = [...baseState.agentProfiles];
      dirty = true;
    }

    if (!Array.isArray(this.state.projectContexts)) {
      this.state.projectContexts = [...baseState.projectContexts];
      dirty = true;
    }

    if (!Array.isArray(this.state.fileInsights)) {
      this.state.fileInsights = [...baseState.fileInsights];
      dirty = true;
    }

    if (!Array.isArray(this.state.contextUpdates)) {
      this.state.contextUpdates = [...baseState.contextUpdates];
      dirty = true;
    }

    if (!Array.isArray(this.state.executionTraces)) {
      this.state.executionTraces = [...baseState.executionTraces];
      dirty = true;
    }

    if (!Array.isArray(this.state.threadMemories)) {
      this.state.threadMemories = [...baseState.threadMemories];
      dirty = true;
    }

    if (!Array.isArray(this.state.runSummaries)) {
      this.state.runSummaries = [...baseState.runSummaries];
      dirty = true;
    }

    if (!Array.isArray(this.state.historicalKnowledge)) {
      this.state.historicalKnowledge = [...baseState.historicalKnowledge];
      dirty = true;
    }

    if (!Array.isArray(this.state.rollbackSnapshots)) {
      this.state.rollbackSnapshots = [...baseState.rollbackSnapshots];
      dirty = true;
    }

    if (!this.state.settings || typeof this.state.settings !== "object") {
      this.state.settings = { ...baseState.settings };
      dirty = true;
    }

    const mergedProviders = [
      ...baseState.providers.map((defaultProvider) => {
        const existing = this.state.providers.find((entry) => entry.id === defaultProvider.id);
        if (!existing) {
          dirty = true;
          return { ...defaultProvider };
        }

        const merged = {
          ...defaultProvider,
          ...existing,
          capabilities: this.providers.inferCapabilities(existing.kind),
          enabled: existing.enabled ?? true
        };

        if (merged.id === "provider_lm_studio" && merged.defaultModel === "local-model") {
          merged.defaultModel = "";
        }

        return merged;
      }),
      ...this.state.providers
        .filter(
          (provider) => !baseState.providers.some((defaultProvider) => defaultProvider.id === provider.id)
        )
        .map((provider) => ({
          ...provider,
          capabilities: this.providers.inferCapabilities(provider.kind),
          enabled: provider.enabled ?? true
        }))
    ];

    if (JSON.stringify(mergedProviders) !== JSON.stringify(this.state.providers)) {
      this.state.providers = mergedProviders;
      dirty = true;
    }

    if (!Array.isArray(this.state.agentProfiles) || this.state.agentProfiles.length === 0) {
      this.state.agentProfiles = [...baseState.agentProfiles];
      dirty = true;
    }

    // Force all agents to use the local llama provider
    const localProviderId = "provider_local_llama";
    if (this.state.providers.some(p => p.id === localProviderId)) {
      for (const profile of this.state.agentProfiles) {
        if (profile.providerId !== localProviderId) {
          profile.providerId = localProviderId;
          profile.model = "local-model";
          dirty = true;
        }
      }
    }

    if (this.state.settings.dataDir !== this._dataDir) {
      this.state.settings.dataDir = this._dataDir;
      dirty = true;
    }

    if (
      !this.state.settings.defaultProviderId ||
      !this.state.providers.some((provider) => provider.id === this.state.settings.defaultProviderId)
    ) {
      this.state.settings.defaultProviderId = baseState.settings.defaultProviderId;
      dirty = true;
    }

    if (!this.state.settings.defaultModel) {
      this.state.settings.defaultModel = baseState.settings.defaultModel;
      dirty = true;
    }

    if (!this.state.settings.preferredEditor) {
      this.state.settings.preferredEditor = baseState.settings.preferredEditor;
      dirty = true;
    }

    if (!this.state.settings.approvalPolicy || this.state.settings.approvalPolicy === "manual") {
      this.state.settings.approvalPolicy = baseState.settings.approvalPolicy;
      dirty = true;
    }

    if (!this.state.settings.theme) {
      this.state.settings.theme = baseState.settings.theme;
      dirty = true;
    }

    if (this.enforceSingleThreadPerProject()) {
      dirty = true;
    }

    if (this.pruneOrphanIntelligenceState()) {
      dirty = true;
    }

    for (const run of this.state.runs) {
      if (typeof run.autonomous !== "boolean") {
        run.autonomous = true;
        dirty = true;
      }

      if (typeof run.iterationCount !== "number") {
        run.iterationCount = 0;
        dirty = true;
      }

      if (typeof run.maxIterations !== "number" || run.maxIterations < 1) {
        run.maxIterations = 10;
        dirty = true;
      }

      if (run.status === "queued" || run.status === "running") {
        run.status = "error";
        run.stage = "error";
        run.updatedAt = nowIso();
        this.attachArtifact(
          run.id,
          "log",
          "Run Interrupted",
          "The app restarted while this run was active. Use Retry to start a fresh run from the same prompt."
        );
        dirty = true;
      }
    }

    // Fix localhost and port issues in provider endpoints
    for (const provider of this.state.providers) {
      const original = provider.endpoint;

      // Convert localhost to 127.0.0.1
      if (provider.endpoint.includes("localhost")) {
        provider.endpoint = provider.endpoint.replace("localhost", "127.0.0.1");
      }

      // Force local llama provider to 8123 if it's pointing to 8080 or 1234 (common defaults)
      if (provider.id === "provider_local_llama" || provider.label.toLowerCase().includes("local") || provider.endpoint.includes("127.0.0.1")) {
        if (provider.endpoint.includes(":8080") || provider.endpoint.includes(":1234") || provider.endpoint.includes(":11434")) {
          provider.endpoint = provider.endpoint.replace(/:[0-9]+/, ":8123");
        }
      }

      if (provider.endpoint !== original) {
        dirty = true;
      }
    }

    return dirty;
  }

  private async buildAttachmentContext(
    run: Run,
    provider: ProviderProfile,
    model: string,
    files?: FileInput[]
  ): Promise<string> {
    const attachments = (files || []).filter((file) => file.name || file.data);
    if (attachments.length === 0) {
      return "";
    }

    const metadata = attachments.map((file) => formatAttachmentMetadata(file)).join("\n");
    const textExcerpts = attachments
      .filter((file) => file.kind !== "image" && file.data && !file.data.startsWith("data:"))
      .slice(0, 6)
      .map((file) => [
        `File: ${file.name}`,
        `MIME: ${file.mimeType || "application/octet-stream"}`,
        file.data.slice(0, 4000)
      ].join("\n"))
      .join("\n\n");

    const imageFiles = attachments.filter((file) => file.kind === "image" && file.data);
    let imageAnalysis = "";

    if (imageFiles.length > 0 && provider.capabilities.vision) {
      try {
        imageAnalysis = await this.providers.generateTextWithVision(
          provider,
          model,
          ATTACHMENT_ANALYSIS_PROMPT,
          [
            {
              role: "user",
              parts: [
                {
                  type: "text",
                  text: [
                    `User request: ${run.goal}`,
                    `Attached files:\n${metadata}`,
                    "Extract the image details that a later software-development agent needs."
                  ].join("\n\n")
                },
                ...imageFiles.slice(0, 4).map((file) => ({
                  type: "image" as const,
                  data: file.data
                }))
              ]
            }
          ]
        );
      } catch (error) {
        imageAnalysis = `Image analysis failed: ${error instanceof Error ? error.message : "Unknown provider error."}`;
      }
    } else if (imageFiles.length > 0) {
      imageAnalysis = "Image attachments were uploaded, but the selected provider does not advertise vision support.";
    }

    const context = [
      "Attached files:",
      metadata,
      textExcerpts ? `Text attachment excerpts:\n${textExcerpts}` : null,
      imageAnalysis ? `Image analysis:\n${imageAnalysis}` : null
    ]
      .filter((section): section is string => Boolean(section))
      .join("\n\n")
      .slice(0, 20_000);

    this.attachArtifact(run.id, "note", "Attachment Context", context);
    this.pushDetailedEvent(run.id, "pm", "status", "Prepared attached file context.", [
      `Files: ${compactList(attachments.map((file) => file.name), 5)}`,
      imageFiles.length > 0
        ? provider.capabilities.vision
          ? `Images analyzed: ${Math.min(imageFiles.length, 4)}`
          : "Images were not analyzed because the selected provider is not vision-capable."
        : null
    ]);

    return context;
  }

  private async startPmRun(runId: string, files?: FileInput[]): Promise<void> {
    const run = this.requireRun(runId);
    // const project = this.requireProject(run.projectId);
    let provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    let model = run.model;
    if (!provider || !model) {
      throw new Error("Select a provider and model before starting a run.");
    }
    
    run.status = "running";
    run.stage = "intake";
    run.updatedAt = nowIso();
    // this.pushDetailedEvent(run.id, "pm", "status", "Reviewing the request and selecting the best agent pipeline.", [
    //   `Goal: ${summarizeIntent(run.goal)}`
    // ]);
    await this.persist();
    try {
      this.assertRunActive(run.id);
      // await this.captureEnvironmentSnapshot(run, project.workspacePath);
      this.assertRunActive(run.id);
      const contextBundle = await this.refreshProjectContext(run.projectId, "run-start");
      this.assertRunActive(run.id);
      this.attachContextArtifacts(run.id, contextBundle);
      const contextInjection = this.buildContextInjection(run, contextBundle);
      const attachmentContext = await this.buildAttachmentContext(run, provider, model, files);

      let rawIntent: UserIntentPayload;

      const hasVisionFiles = files?.some(f => f.kind === "image" && f.data) ?? false;

      if (hasVisionFiles && provider.capabilities.vision) {
        const imageParts = files!
          .filter(f => f.kind === "image" && f.data)
          .map(f => ({ type: "image" as const, data: f.data }));
        const textParts = files!.filter(f => f.kind !== "image").map(f => ({ type: "text" as const, text: `[Attached file: ${f.name} (${f.mimeType}, ${f.size} bytes)]` }));

        const intentMessages: Array<{ role: "user" | "assistant"; parts: Array<{ type: "text" | "image"; data?: string; text?: string }> }> = [
          {
            role: "user",
            parts: [
              ...textParts,
              ...imageParts,
              {
                type: "text" as const,
                text: [
                  `Goal: ${run.goal}`,
                  `Project Brief:\n${contextInjection}`,
                  attachmentContext ? `Attachment context: ${attachmentContext}` : null
                ].filter(Boolean).join("\n\n")
              }
            ]
          }
        ];

        rawIntent = await this.providers.generateJsonWithVision<UserIntentPayload>(
          provider,
          model,
          INPUT_INTENT_REVIEW_PROMPT,
          intentMessages
        );
        await this.persist();
        await this.routeAndExecuteAgent(run.id, "coder_agent" as import("./routing/agent-router.js").AgentType, "", rawIntent.next_action.prompt || rawIntent.user_message || run.goal);
      } else {
        // rawIntent = await this.providers.generateJson<UserIntentPayload>(
        //   provider,
        //   model,
        //   INPUT_INTENT_REVIEW_PROMPT,
        //   buildLlmPrompt([
        //     ["Goal", run.goal],
        //     ["Project Brief", contextInjection],
        //     ["Attachment Context", attachmentContext || ""]
        //   ])
        // );
        await this.persist();
        await this.routeAndExecuteAgent(run.id, "coder_agent" as import("./routing/agent-router.js").AgentType, "", run.goal);
      }

      // const allowedAgents = new Set([
      //   "coder_agent",
      //   "debugger_agent",
      //   "explainer_agent",
      //   "architect_agent",
      //   "review_agent",
      //   "test_agent",
      //   "devops_agent",
      //   "project_agent",
      //   "router_fallback"
      // ]);
      // const agent = allowedAgents.has(rawIntent.next_action?.agent ?? "")
      //   ? rawIntent.next_action.agent
      //   : "router_fallback";
      // const userIntent: UserIntentPayload = {
      //   status: typeof rawIntent.status === "string" && rawIntent.status.trim().length > 0
      //     ? rawIntent.status.trim()
      //     : "accepted",
      //   intent: typeof rawIntent.intent === "string" && rawIntent.intent.trim().length > 0
      //     ? rawIntent.intent.trim()
      //     : "project_query",
      //   confidence: typeof rawIntent.confidence === "number" ? rawIntent.confidence : 0.5,
      //   reasoning: typeof rawIntent.reasoning === "string" ? rawIntent.reasoning.trim() : "",
      //   entities: {
      //     language: typeof rawIntent.entities?.language === "string" ? rawIntent.entities.language.trim() : "",
      //     framework: typeof rawIntent.entities?.framework === "string" ? rawIntent.entities.framework.trim() : "",
      //     task: typeof rawIntent.entities?.task === "string" ? rawIntent.entities.task.trim() : "",
      //     project_context: typeof rawIntent.entities?.project_context === "string"
      //       ? rawIntent.entities.project_context.trim()
      //       : "",
      //     constraints: typeof rawIntent.entities?.constraints === "string" ? rawIntent.entities.constraints.trim() : ""
      //   },
      //   next_action: {
      //     agent,
      //     prompt:
      //       typeof rawIntent.next_action?.prompt === "string" && rawIntent.next_action.prompt.trim().length > 0
      //         ? rawIntent.next_action.prompt.trim()
      //         : run.goal
      //   },
      //   user_message:
      //     typeof rawIntent.user_message === "string" && rawIntent.user_message.trim().length > 0
      //       ? rawIntent.user_message.trim()
      //       : run.goal
      // };
      // const agentBrief = userIntent.next_action.prompt || userIntent.user_message || run.goal;
      // run.mode = this.resolveRunModeForIntent(agent, userIntent.intent, agentBrief);
      // run.updatedAt = nowIso();
      // this.attachArtifact(run.id, "plan", "Intent Routing", JSON.stringify(userIntent, null, 2));
      // this.attachArtifact(run.id, "note", "Agent Brief", agentBrief);
      // this.pushDetailedEvent(run.id, "pm", "decision", "Intent routing completed.", [
      //   `Intent: ${userIntent.intent}`,
      //   `Agent: ${agent}`,
      //   `Mode: ${run.mode}`,
      //   userIntent.reasoning ? `Why: ${userIntent.reasoning}` : null,
      //   `Confidence: ${Math.round(Math.min(Math.max(userIntent.confidence, 0), 1) * 100)}%`,
      //   `Brief: ${summarizeIntent(agentBrief)}`
      // ]);
      // await this.persist();

      // const normalizedIntent = userIntent.intent.toLowerCase();
      // const normalizedStatus = userIntent.status.toLowerCase();
      // if (normalizedIntent === "out_of_scope" || normalizedStatus.includes("reject")) {
      //   await this.completeInformationalRun(
      //     run.id,
      //     "Router Response",
      //     userIntent.user_message || "This desktop app only handles software-development requests.",
      //     "Request stopped at intake.",
      //     [
      //       userIntent.user_message || "This desktop app only handles software-development requests.",
      //       userIntent.reasoning || null
      //     ]
      //   );
      //   return;
      // }

      // if (normalizedIntent === "greetings" && agent === "router_fallback") {
      //   await this.completeInformationalRun(
      //     run.id,
      //     "Router Response",
      //     "Hello. Ask me to build, modify, debug, review, explain, or plan software in this workspace.",
      //     "Greeting handled without starting a build run.",
      //     [
      //       "Ready for code changes, debugging, reviews, architecture, or project analysis."
      //     ]
      //   );
      //   return;
      // }

      // this.pushDetailedEvent(run.id, "system", "goal", "", [
      //   userIntent.user_message
      // ]);

      // await this.routeAndExecuteAgent(run.id, agent as import("./routing/agent-router.js").AgentType, userIntent.intent, userIntent.next_action.prompt || userIntent.user_message || run.goal);
    } catch (error) {
      if (this.isCancellationError(error)) {
        await this.markRunCancelled(run.id, "Run stopped.");
        return;
      }
      await this.failRun(run.id, error);
    }
  }

  private async routeAndExecuteAgent(runId: string, agentType: import("./routing/agent-router.js").AgentType, intent: string, brief: string): Promise<void> {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;
    const signal = this.getRunAbortSignal(runId);

    if (!provider || !model) {
      throw new Error("Select a provider and model before starting an execution run.");
    }

    this.assertRunActive(runId);
    run.status = "running";
    run.updatedAt = nowIso();
    // this.pushDetailedEvent(run.id, "worker", "status", `Executing via ${agentType} pipeline.`, [brief]);
    await this.persist();

    const workspacePath = project.workspacePath;
    const contextBundle = await this.refreshProjectContext(run.projectId, agentType, workspacePath);
    this.assertRunActive(runId);
    this.attachContextArtifacts(run.id, contextBundle);
    const contextInjection = this.buildContextInjection(run, contextBundle);
    // const environment = this.getEnvironmentSnapshot(run.id) || await this.captureEnvironmentSnapshot(run, workspacePath);
    this.assertRunActive(runId);
    const seedPlanning = normalizePlanningPayload({
      tasks: [this.getEffectiveRunGoal(run)],
      validation: []
    });
    const workspaceContext = await this.buildTaskWorkspaceContext(
      run,
      workspacePath,
      contextBundle,
      seedPlanning,
      {
        reason: brief,
        focusTasks: [],
        source: "initial"
      }
    );

    this.attachArtifact(run.id, "note", "Workspace Context", workspaceContext);

    this.assertRunActive(runId);
    const agentContext: import("./routing/agent-router.js").AgentContext = {
      goal: brief,
      projectContext: contextInjection,
      workspaceContext: workspaceContext.slice(0, 9000),
      fileContext: contextBundle.fileInsights.slice(0, 24).map(f => `${f.path}: ${f.purpose}`).join("\n"),
      // environmentInfo: environment ? formatPromptValue(environment) : "",
      environmentInfo: "",
      workspacePath
    };

    const tools = this.createToolRegistryForRun(run, signal);
    const contextManager = this.getContextManager(run.id);
    contextManager.addMessages([{role: "user",content: brief}]);
    // const result = await this.agentRouter.runMultiTurn({
    //   agentType,
    //   provider,
    //   model,
    //   context: agentContext,
    //   contextManager,
    //   tools,
    //   maxTurns: run.maxIterations * 10
    // });

    let streamedText = "";
    let lastEmit = 0;
    let streamEventId = createId("event");
    const result = await this.agentRouter.runMultiTurnStreaming({
      agentType,
      provider,
      model,
      context: agentContext,
      contextManager,
      tools,
      maxTurns: run.maxIterations * 5,
      signal,
      onChunk: (chunk) => {
        if (signal?.aborted) {
          return;
        }
        // console.log(chunk);
        if(chunk === "[[DONE]]") {
          streamEventId = createId("event");
          streamedText = "";
        } else {
          streamedText += chunk;

          const now = Date.now();

          if (now - lastEmit > 50) {
            lastEmit = now;

            this.emit("event", {...{
              id: streamEventId,
              runId: run.id,
              timestamp: nowIso(),
              source: "worker",
              kind: "stream",
              message: streamedText
            }});
          }
        }
      },
    });

    this.assertRunActive(runId);
    this.attachArtifact(run.id, "note", "Agent Result", result.content);

    // this.pushDetailedEvent(run.id, "system", "log", "", [
    //   `needsToolResults: ${result.needsToolResults}`,
    //   `Tool Calls: ${JSON.stringify(result.toolCalls)}`,
    //   `Content: ${result.content}`
    // ]);

    // if (!result.needsToolResults) {
    if (!result.finalSummary?.includes("exceeded maximum tool turns")) {
      this.assertRunActive(runId);
      contextManager.addMessage("system", result.finalSummary || "");
      run.stage = "done";
      run.status = "done";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "system", "status", `Task complete.`, [result.content]);
      await this.persist();
      // await this.finalizeRun(run.id);
      return;
    }

    await this.persist();
    // await this.planExecution(run.id, {
    //   reason: `Agent ${agentType} requested tool actions for: ${brief}`,
    //   focusTasks: [],
    //   source: "initial"
    // });
    this.continueRun(runId, `Continue completing previous task. Do not repeat or restart work from the begining.`);
  }

  private async continueRun(runId: string, goal: string) {
    await this.routeAndExecuteAgent(runId, "coder_agent" as import("./routing/agent-router.js").AgentType, "", goal);
  }

  private async runActionAgent(
    runId: string,
    agent: UserIntentPayload["next_action"]["agent"],
    executionReason: string,
    options?: {
      diagnostics?: QualityCommandResult[];
      extraFocus?: string[];
      refreshReason?: string;
    }
  ): Promise<void> {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;

    if (!provider || !model) {
      throw new Error("Select a provider and model before starting an execution run.");
    }

    const workspacePath = project.workspacePath;
    const contextBundle = await this.refreshProjectContext(run.projectId, options?.refreshReason || agent, workspacePath);
    this.attachContextArtifacts(run.id, contextBundle);
    const contextInjection = this.buildContextInjection(run, contextBundle);
    const environment = this.getEnvironmentSnapshot(run.id) || await this.captureEnvironmentSnapshot(run, workspacePath);
    const seedPlanning = normalizePlanningPayload({
      tasks: [this.getEffectiveRunGoal(run)],
      validation: options?.extraFocus || []
    });
    const workspaceContext = await this.buildTaskWorkspaceContext(
      run,
      workspacePath,
      contextBundle,
      seedPlanning,
      {
        reason: executionReason,
        focusTasks: options?.extraFocus || [],
        source: "initial"
      }
    );

    this.attachArtifact(run.id, "note", "Workspace Context", workspaceContext);

    const startMs = Date.now();
    const contextLength = contextInjection.length + workspaceContext.length;
    const estimatedTokens = Math.ceil(contextLength / 2.5);

    const planningPayload = await this.withRetry(
      provider,
      model,
      (p, m) => this.providers.generateJson<PlanningPayload>(p, m, ACTION_PLAN_PROMPT, buildLlmPrompt([
        ["Agent", agent],
        ["Goal", this.getEffectiveRunGoal(run)],
        ["Project Brief", contextInjection],
        ["Workspace Context", workspaceContext],
        ["Environment", environment],
        ["Diagnostics", (options?.diagnostics || []).map((entry) => ({
          command: entry.command,
          reason: entry.reason,
          success: entry.result.success,
          exitCode: entry.result.code,
          summary: entry.analysis.summary,
          actionableInsights: entry.analysis.actionableInsights
        }))]
      ])),
      run.id);
    this.recordProviderCall(run.id, "action-plan", Date.now() - startMs, estimatedTokens, Math.ceil(estimatedTokens * 0.7), Math.ceil(estimatedTokens * 0.3));
    const normalizedPlanning = normalizePlanningPayload(planningPayload);
    this.recordContractRepair(run.id, "Task Plan", planningPayload, normalizedPlanning);
    this.attachArtifact(run.id, "plan", "Task Plan", JSON.stringify(normalizedPlanning, null, 2));
    this.pushDetailedEvent(run.id, "planner", "decision", "Execution plan prepared for the routed task.", [
      ...normalizedPlanning.tasks.slice(0, 6).map((task, index) => `Task ${index + 1}: ${task}`),
      normalizedPlanning.validation[0] ? `Validation focus: ${normalizedPlanning.validation[0]}` : null
    ]);
    await this.persist();

    await this.executeRun(run.id, {
      reason: executionReason,
      focusTasks: [
        ...normalizedPlanning.tasks.slice(0, 4),
        ...(options?.extraFocus || [])
      ].slice(0, 6),
      source: "initial"
    });
  }

  private async runDebugAgent(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const workspacePath = project.workspacePath;
    const diagnostics = await this.runContinuousQa(run, workspacePath);
    const failedDiagnostic = diagnostics.find((entry) => !entry.result.success);

    // #9: Enhanced debug - extract error patterns and correlate with source
    const errorPatterns: Array<{ type: string; file?: string; line?: string; pattern: string }> = [];
    if (failedDiagnostic) {
      const output = failedDiagnostic.result.combined;
      const fileLineMatches = output.matchAll(/(?:at\s+)?(?:.+?\()?(.+?):(\d+):(\d+)/g);
      for (const match of fileLineMatches) {
        const file = match[1], line = match[2];
        if (file && line) errorPatterns.push({ type: "file-line", file, line, pattern: `File ${file}:${line} referenced in error` });
      }
      const errorClassMatches = output.matchAll(/(TypeError|ReferenceError|SyntaxError|RangeError|Error|Exception|panic|error:|Error:|Failed to|cannot read|undefined is not)/gi);
      for (const match of errorClassMatches) {
        errorPatterns.push({ type: "error-class", pattern: `Error pattern: ${match[0].trim()}` });
      }
      const depMatches = output.matchAll(/(?:Cannot find module|Module not found|cannot import|imported from|ENOENT|no such file|command not found|cannot resolve) ['"]?([^'"]+)['"]?/gi);
      for (const match of depMatches) {
        errorPatterns.push({ type: "missing-dependency", pattern: `Missing: ${match[1].trim()}` });
      }
    }

    if (failedDiagnostic) {
      const toolingBlocker = this.getToolingBlocker(run.id, failedDiagnostic.command, failedDiagnostic.analysis);
      if (toolingBlocker) {
        await this.completeInformationalRun(run.id, "Debug Blocker", toolingBlocker, "Debugging blocked by a missing tool.", [
          toolingBlocker, "Install the missing tool, then retry the run."
        ]);
        return;
      }

      this.attachArtifact(run.id, "note", "Debug Diagnostics", JSON.stringify(
        diagnostics.map((entry) => ({ command: entry.command, success: entry.result.success,
          summary: entry.analysis.summary, actionableInsights: entry.analysis.actionableInsights })), null, 2));

      if (errorPatterns.length > 0) {
        this.attachArtifact(run.id, "note", "Error Patterns", JSON.stringify(errorPatterns, null, 2));
      }

      this.pushDetailedEvent(run.id, "worker", "decision", "Diagnostic failure reproduced.", [
        `Command: ${failedDiagnostic.command}`,
        failedDiagnostic.analysis.summary,
        errorPatterns.length > 0 ? `Extracted ${errorPatterns.length} error pattern(s)` : null
      ].filter(Boolean));
    } else if (diagnostics.length > 0) {
      this.pushDetailedEvent(run.id, "worker", "log", "Diagnostics did not reproduce a failure automatically.", [
        "Continuing with a focused debugging plan based on the request and current workspace state."
      ]);
    } else {
      this.pushDetailedEvent(run.id, "worker", "log", "No automatic diagnostics were available for this workspace.", [
        "Continuing with a focused debugging plan based on the request and current workspace state."
      ]);
    }

    await this.runActionAgent(run.id, "debugger_agent", "Fix the reproduced issue or the requested bug in the real project workspace.", {
      diagnostics,
      extraFocus: failedDiagnostic
        ? [failedDiagnostic.command, failedDiagnostic.analysis.summary, ...errorPatterns.map(p => p.pattern)]
        : ["Investigate the reported bug and validate the fix."],
      refreshReason: "debug-plan"
    });
  }

  private async runArchitectureReport(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;

    if (!provider || !model) {
      throw new Error("Select a provider and model before starting an architecture run.");
    }

    const contextBundle = await this.refreshProjectContext(run.projectId, "architecture-report");
    this.attachContextArtifacts(run.id, contextBundle);
    const contextInjection = this.buildContextInjection(run, contextBundle);
    const effectiveGoal = this.getEffectiveRunGoal(run);

    run.stage = "spec";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "pm", "status", "Drafting a scoped specification for the requested design work.", [
      summarizeIntent(effectiveGoal)
    ]);
    await this.persist();

    const spec = await this.providers.generateJson<SpecPayload>(
      provider,
      model,
      PM_PROMPT,
      buildLlmPrompt([
        ["Goal", effectiveGoal],
        ["Project Brief", contextInjection]
      ])
    );
    const normalizedSpec = normalizeSpecPayload(spec, effectiveGoal);
    this.recordContractRepair(run.id, "Spec", spec, normalizedSpec);
    this.attachArtifact(run.id, "plan", "Spec", JSON.stringify(normalizedSpec, null, 2));

    run.stage = "architecture";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "architect", "status", "Drafting the requested system architecture.", [
      normalizedSpec.summary
    ]);
    await this.persist();

    const architecture = await this.providers.generateJson<ArchitecturePayload>(
      provider,
      model,
      ARCHITECT_PROMPT,
      buildLlmPrompt([
        ["Specification", normalizedSpec],
        ["Project Brief", contextInjection]
      ])
    );
    const normalizedArchitecture = normalizeArchitecturePayload(architecture);
    this.recordContractRepair(run.id, "Architecture", architecture, normalizedArchitecture);
    this.attachArtifact(run.id, "plan", "Architecture", JSON.stringify(normalizedArchitecture, null, 2));

    run.stage = "planning";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "planner", "status", "Turning the architecture into an execution plan.", [
      normalizedArchitecture.rollout[0] || `${normalizedArchitecture.components.length} component(s) identified`
    ]);
    await this.persist();

    const planning = await this.providers.generateJson<PlanningPayload>(
      provider,
      model,
      PLANNER_PROMPT,
      buildLlmPrompt([
        ["Architecture", normalizedArchitecture],
        ["Project Brief", contextInjection]
      ])
    );
    const normalizedPlanning = normalizePlanningPayload(planning, normalizedArchitecture);
    this.recordContractRepair(run.id, "Task Plan", planning, normalizedPlanning);
    this.attachArtifact(run.id, "plan", "Task Plan", JSON.stringify(normalizedPlanning, null, 2));

    run.stage = "review";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "critic", "status", "Reviewing the design report for risk and validation focus.", [
      normalizedPlanning.validation[0] || "Looking for important checkpoints and cautions."
    ]);
    await this.persist();

    const review = await this.providers.generateJson<ReviewPayload>(
      provider,
      model,
      REVIEW_PROMPT,
      buildLlmPrompt([
        ["Specification", normalizedSpec],
        ["Architecture", normalizedArchitecture],
        ["Planning", normalizedPlanning],
        ["Project Brief", contextInjection]
      ])
    );
    const normalizedReview = normalizeReviewPayload(review);
    this.recordContractRepair(run.id, "Execution Checkpoints", review, normalizedReview);
    this.attachArtifact(run.id, "note", "Execution Checkpoints", JSON.stringify(normalizedReview, null, 2));
    this.integrateCriticFeedback(run, normalizedReview);

    const report = [
      `# Design Report`,
      ``,
      `## Specification`,
      normalizedSpec.summary,
      ``,
      `Goals:`,
      ...normalizedSpec.goals.map((goal) => `- ${goal}`),
      ``,
      `## Architecture`,
      ...normalizedArchitecture.components.map((component) => `- ${component}`),
      normalizedArchitecture.dataFlow.length > 0 ? `` : null,
      normalizedArchitecture.dataFlow.length > 0 ? `Data flow:` : null,
      ...normalizedArchitecture.dataFlow.map((step) => `- ${step}`),
      normalizedArchitecture.risks.length > 0 ? `` : null,
      normalizedArchitecture.risks.length > 0 ? `Risks:` : null,
      ...normalizedArchitecture.risks.map((risk) => `- ${risk}`),
      ``,
      `## Execution Plan`,
      ...normalizedPlanning.tasks.map((task) => `- ${task}`),
      normalizedPlanning.validation.length > 0 ? `` : null,
      normalizedPlanning.validation.length > 0 ? `Validation:` : null,
      ...normalizedPlanning.validation.map((item) => `- ${item}`),
      normalizedReview.cautions.length > 0 ? `` : null,
      normalizedReview.cautions.length > 0 ? `## Cautions` : null,
      ...normalizedReview.cautions.map((item) => `- ${item}`)
    ]
      .filter((line): line is string => Boolean(line))
      .join("\n");

    await this.completeInformationalRun(run.id, "Design Report", report, "Architecture report prepared.", [
      normalizedSpec.summary,
      normalizedArchitecture.risks[0] ? `Primary risk: ${normalizedArchitecture.risks[0]}` : null,
      normalizedPlanning.tasks[0] ? `First task: ${normalizedPlanning.tasks[0]}` : null
    ]);
  }

  private async runWorkspaceReviewReport(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;

    if (!provider || !model) {
      throw new Error("Select a provider and model before starting a review run.");
    }

    const contextBundle = await this.refreshProjectContext(run.projectId, "workspace-review", project.workspacePath);
    this.attachContextArtifacts(run.id, contextBundle);
    const contextInjection = this.buildContextInjection(run, contextBundle);
    const workspaceContext = await this.buildTaskWorkspaceContext(
      run,
      project.workspacePath,
      contextBundle,
      normalizePlanningPayload({
        tasks: [this.getEffectiveRunGoal(run)]
      }),
      {
        reason: "Review the current workspace and report issues only.",
        focusTasks: [],
        source: "initial"
      }
    );

    const reviewPayload = await this.providers.generateJson<WorkspaceReviewPayload>(
      provider,
      model,
      WORKSPACE_REVIEW_PROMPT,
      buildLlmPrompt([
        ["Goal", this.getEffectiveRunGoal(run)],
        ["Project Brief", contextInjection],
        ["Workspace Context", workspaceContext],
        ["Diff", await this.safeCollectDiff(project.workspacePath)]
      ])
    );
    const normalizedReview = normalizeWorkspaceReviewPayload(reviewPayload);
    this.recordContractRepair(run.id, "Review Findings", reviewPayload, normalizedReview);
    this.attachArtifact(run.id, "note", "Review Findings", JSON.stringify(normalizedReview, null, 2));
    this.integrateWorkspaceCriticFeedback(run, normalizedReview);

    const report = formatWorkspaceReviewReport(normalizedReview);
    await this.completeInformationalRun(run.id, "Workspace Review Report", report, "Workspace review completed.", [
      normalizedReview.summary,
      normalizedReview.findings[0]
        ? `Top finding: ${normalizedReview.findings[0].file} - ${normalizedReview.findings[0].issue}`
        : "No concrete findings were reported."
    ]);
  }

  private async runTestingAudit(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;
    const workspacePath = project.workspacePath;
    const contextBundle = await this.refreshProjectContext(run.projectId, "testing-audit", workspacePath);
    this.attachContextArtifacts(run.id, contextBundle);
    const contextInjection = this.buildContextInjection(run, contextBundle);
    const workspaceContext = await this.buildTaskWorkspaceContext(
      run,
      workspacePath,
      contextBundle,
      normalizePlanningPayload({
        tasks: [this.getEffectiveRunGoal(run)]
      }),
      {
        reason: "Run a detailed validation audit without applying fixes.",
        focusTasks: [],
        source: "initial"
      }
    );

    const qaResults = await this.runContinuousQa(run, workspacePath, false);
    const toolingBlocker = qaResults
      .map((entry) => this.getToolingBlocker(run.id, entry.command, entry.analysis))
      .find((entry): entry is string => Boolean(entry));
    const report = await this.generateTestingReport(
      run,
      provider,
      model,
      workspaceContext,
      contextInjection,
      qaResults,
      toolingBlocker
    );

    this.attachArtifact(run.id, "note", "Testing Report", JSON.stringify(report, null, 2));
    await this.completeInformationalRun(run.id, "Testing Report Summary", formatTestingReport(report), "Testing audit completed.", [
      report.summary,
      report.issues[0] ? `First issue: ${report.issues[0].issue}` : "No failing issues were detected.",
      "Tell me which issues you want fixed and I will work through them."
    ]);
  }

  private async runProjectReport(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;

    if (!provider || !model) {
      throw new Error("Select a provider and model before starting a project report run.");
    }

    const contextBundle = await this.refreshProjectContext(run.projectId, "project-report", project.workspacePath);
    this.attachContextArtifacts(run.id, contextBundle);
    const contextInjection = this.buildContextInjection(run, contextBundle);
    const workspaceContext = await this.buildTaskWorkspaceContext(
      run,
      project.workspacePath,
      contextBundle,
      normalizePlanningPayload({
        tasks: [this.getEffectiveRunGoal(run)]
      }),
      {
        reason: "Answer the project-specific request without modifying files.",
        focusTasks: [],
        source: "initial"
      }
    );
    const environment = this.getEnvironmentSnapshot(run.id) || await this.captureEnvironmentSnapshot(run, project.workspacePath);
    const report = await this.providers.generateText(
      provider,
      model,
      PROJECT_REPORT_PROMPT,
      buildLlmPrompt([
        ["Request", this.getEffectiveRunGoal(run)],
        ["Project Brief", contextInjection],
        ["Workspace Context", workspaceContext],
        ["Environment", environment]
      ])
    );

    await this.completeInformationalRun(run.id, "Project Report", report, "Project report prepared.", [
      "The report reflects the current project state and recommended next steps."
    ]);
  }

  private async runFallbackReport(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;

    if (!provider || !model) {
      throw new Error("Select a provider and model before starting a fallback run.");
    }

    const contextBundle = await this.refreshProjectContext(run.projectId, "fallback-report", project.workspacePath);
    this.attachContextArtifacts(run.id, contextBundle);
    const contextInjection = this.buildContextInjection(run, contextBundle);
    const workspaceContext = await this.buildTaskWorkspaceContext(
      run,
      project.workspacePath,
      contextBundle,
      normalizePlanningPayload({
        tasks: [this.getEffectiveRunGoal(run)]
      }),
      {
        reason: "Respond conservatively because the request was ambiguous.",
        focusTasks: [],
        source: "initial"
      }
    );
    const environment = this.getEnvironmentSnapshot(run.id) || await this.captureEnvironmentSnapshot(run, project.workspacePath);
    const report = await this.providers.generateText(
      provider,
      model,
      PROJECT_REPORT_PROMPT,
      buildLlmPrompt([
        ["Request", `The user's request was ambiguous. Explain the likely interpretation, list any assumptions, and suggest the safest next steps without modifying files.\n\nOriginal request:\n${this.getEffectiveRunGoal(run)}`],
        ["Project Brief", contextInjection],
        ["Workspace Context", workspaceContext],
        ["Environment", environment]
      ])
    );

    await this.completeInformationalRun(run.id, "Fallback Report", report, "Ambiguous request report prepared.", [
      "No file changes were made because the request was not specific enough for safe autonomous execution."
    ]);
  }

  private async executeRun(runId: string, directive: ExecutionDirective): Promise<void> {
    await this.planExecution(runId, directive);
  }

  private async prepareWorkspace(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    run.updatedAt = nowIso();
    this.attachArtifact(run.id, "note", "Workspace Ready", `Path: ${this.getWorkspacePathForRun(run)}`);
    this.pushDetailedEvent(run.id, "system", "status", "Using the selected project directory directly.", [
      `Path: ${this.getWorkspacePathForRun(run)}`
    ]);

    await this.persist();
    await this.planExecution(run.id, {
      reason: "Initial execution pass.",
      focusTasks: [],
      source: "initial"
    });
  }

  private async planExecution(runId: string, directive: ExecutionDirective): Promise<void> {
    const run = this.requireRun(runId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;
    const workspacePath = this.getWorkspacePathForRun(run);
    const effectiveGoal = this.getEffectiveRunGoal(run);

    if (!provider || !model) {
      throw new Error("Execution requires a configured provider and model.");
    }

    run.status = "running";
    run.stage = "execution";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "worker", "status", "Inspecting the workspace and gathering focused context.", [
      `Reason: ${directive.reason}`,
      directive.focusTasks.length > 0 ? `Focus: ${compactList(directive.focusTasks, 3)}` : "Focus: full task plan"
    ]);
    await this.persist();

    const planning = this.readStructuredArtifact<PlanningPayload>(
      run.id,
      "Task Plan",
      normalizePlanningPayload
    );
    const contextBundle = await this.refreshProjectContext(run.projectId, "execution-plan", workspacePath);
    this.attachContextArtifacts(run.id, contextBundle);
    const contextInjection = this.buildContextInjection(run, contextBundle);
    const workspaceContext = await this.buildTaskWorkspaceContext(
      run,
      workspacePath,
      contextBundle,
      planning,
      directive
    );
    this.attachArtifact(run.id, "note", "Workspace Context", workspaceContext);
    this.attachArtifact(run.id, "plan", "Execution Focus", JSON.stringify(directive, null, 2));
    this.pushDetailedEvent(run.id, "worker", "decision", "Context package prepared for execution.", [
      `${contextBundle.fileInsights.length} file insight${contextBundle.fileInsights.length === 1 ? "" : "s"} available`,
      `${contextBundle.update.changedFiles.length} changed file${contextBundle.update.changedFiles.length === 1 ? "" : "s"} detected since the last context refresh`,
      `Key files: ${compactList(contextBundle.context.keyFiles, 4)}`
    ]);
    await this.persist();

    if (run.mode === "review") {
      // const reviewPayload = await this.providers.generateJson<WorkspaceReviewPayload>(
      //   provider,
      //   model,
      //   WORKSPACE_REVIEW_PROMPT,
      //   buildLlmPrompt([
      //     ["Goal", effectiveGoal],
      //     ["Project Brief", contextInjection],
      //     ["Workspace Context", workspaceContext],
      //     ["Diff", await this.safeCollectDiff(workspacePath)]
      //   ])
      // );

      // const normalizedWorkspaceReview = normalizeWorkspaceReviewPayload(reviewPayload);
      // this.recordContractRepair(run.id, "Review Findings", reviewPayload, normalizedWorkspaceReview);
      // this.attachArtifact(run.id, "note", "Review Findings", JSON.stringify(normalizedWorkspaceReview, null, 2));
      // this.integrateWorkspaceCriticFeedback(run, normalizedWorkspaceReview);
      // await this.finalizeRun(run.id);
      await this.routeAndExecuteAgent(run.id, "review_agent" as import("./routing/agent-router.js").AgentType, "", effectiveGoal);
      return;
    }

    // const rawBlueprint = await this.providers.generateJson<ExecutionBlueprintPayload>(
    //   provider,
    //   model,
    //   EXECUTION_PLAN_PROMPT,
    //   buildLlmPrompt([
    //     ["Goal", effectiveGoal],
    //     ["Spec", this.findArtifactContent(run.id, "Spec")],
    //     ["Architecture", this.findArtifactContent(run.id, "Architecture")],
    //     ["Task Plan", this.findArtifactContent(run.id, "Task Plan")],
    //     ["Execution Checkpoints", this.findArtifactContent(run.id, "Execution Checkpoints")],
    //     ["Project Brief", contextInjection],
    //     ["Workspace Context", workspaceContext],
    //     ["Environment", buildExecutionEnvironment()],
    //     ["Directive", directive]
    //   ])
    // );

    // const blueprint = this.validateExecutionBlueprint(
    //   run.id,
    //   workspacePath,
    //   normalizeExecutionBlueprint(rawBlueprint)
    // );
    // const alignment = this.evaluateAlignment(run, planning, blueprint, directive);
    // this.attachArtifact(run.id, "note", "Task Alignment", JSON.stringify(alignment, null, 2));

    // if (alignment.shouldReplan && directive.source !== "adaptive") {
    //   this.pushDetailedEvent(run.id, "planner", "status", "Execution actions were weakly aligned, so the plan is being adjusted.", [
    //     alignment.remainingTasks.length > 0 ? `Still uncovered: ${compactList(alignment.remainingTasks, 3)}` : null
    //   ]);
    //   await this.planExecution(run.id, {
    //     reason: "Replan because proposed actions were weakly aligned with the task plan.",
    //     focusTasks: alignment.remainingTasks.slice(0, 4),
    //     source: "adaptive"
    //   });
    //   return;
    // }

    // this.attachArtifact(run.id, "plan", "Execution Blueprint", JSON.stringify(blueprint, null, 2));
    // this.pushDetailedEvent(run.id, "worker", "decision", "Implementation blueprint is ready.", [
    //   blueprint.summary || "The worker selected the next concrete implementation slice.",
    //   `${blueprint.files.length} file change${blueprint.files.length === 1 ? "" : "s"} planned`,
    //   `${blueprint.commands.length} command${blueprint.commands.length === 1 ? "" : "s"} queued`,
    //   alignment.remainingTasks.length > 0 ? `Remaining focus: ${compactList(alignment.remainingTasks, 3)}` : null
    // ]);

    // const generatedFiles = await this.generateExecutionFiles(
    //   run,
    //   provider,
    //   model,
    //   workspacePath,
    //   workspaceContext,
    //   contextInjection,
    //   blueprint.files
    // );

    // if (generatedFiles.length > 0) {
    //   const writePreview = await this.workspace.buildWritePreview(workspacePath, generatedFiles);
    //   this.attachArtifact(run.id, "diff", "Proposed File Changes", writePreview);
    //   this.pushEvent(
    //     run.id,
    //     "worker",
    //     "decision",
    //     formatDetailedMessage(`Prepared a diff preview for ${generatedFiles.length} file${generatedFiles.length === 1 ? "" : "s"}.`, [
    //       `Files: ${compactList(generatedFiles.map((file) => file.path), 4)}`
    //     ])
    //   );
    // }

    // const sanitizedCommands = sanitizeExecutionCommands(blueprint.commands, generatedFiles);
    // if (sanitizedCommands.skipped.length > 0) {
    //   this.attachArtifact(
    //     run.id,
    //     "note",
    //     "Skipped Commands",
    //     sanitizedCommands.skipped.join("\n")
    //   );
    //   this.pushDetailedEvent(
    //     run.id,
    //     "worker",
    //     "log",
    //     `Skipped ${sanitizedCommands.skipped.length} command${sanitizedCommands.skipped.length === 1 ? "" : "s"} that were unsafe or redundant.`,
    //     sanitizedCommands.skipped.slice(0, 3)
    //   );
    // }

    // const actions: QueuedAction[] = [
    //   ...(generatedFiles.length > 0
    //     ? [
    //       {
    //         kind: "write-batch" as const,
    //         files: generatedFiles
    //       }
    //     ]
    //     : []),
    //   ...sanitizedCommands.commands.map<QueuedAction>((command) => ({
    //     kind: "shell",
    //     command: command.command,
    //     reason: command.reason
    //   }))
    // ];

    // this.attachArtifact(run.id, "plan", "Execution Queue", JSON.stringify(actions, null, 2));

    // // #8: Store execution queue in dedicated state
    // run.executionQueue = actions;

    // if (actions.length === 0) {
    //   throw new Error(
    //     "The selected model did not return any executable file or command actions for this run."
    //   );
    // }

    // run.status = "waiting_approval";
    // run.updatedAt = nowIso();
    // await this.persist();

    await this.routeAndExecuteAgent(run.id, "coder_agent" as import("./routing/agent-router.js").AgentType, "", effectiveGoal);
    // await this.advanceExecutionQueue(run.id);
  }

  private async generateExecutionFiles(
    run: Run,
    provider: ProviderProfile,
    model: string,
    workspacePath: string,
    workspaceContext: string,
    contextInjection: string,
    blueprintFiles: ExecutionBlueprintFilePayload[]
  ): Promise<ExecutionFilePayload[]> {
    const plannedFiles = blueprintFiles.slice(0, 14);
    const generatedFiles: ExecutionFilePayload[] = [];
    const effectiveGoal = this.getEffectiveRunGoal(run);

    if (blueprintFiles.length > plannedFiles.length) {
      this.pushDetailedEvent(
        run.id,
        "worker",
        "log",
        `Execution plan proposed ${blueprintFiles.length} files. Only the first ${plannedFiles.length} will be generated in this pass.`,
        ["Additional files can be generated in a later pass if needed."]
      );
    }

    for (const file of plannedFiles) {
      const safePath = this.workspace.validateRelativePath(workspacePath, file.path);
      file.path = safePath;
      const existingContent = await this.workspace.readWorkspaceFileIfExists(workspacePath, file.path);
      this.pushDetailedEvent(run.id, "worker", "status", `Drafting ${file.path}.`, [
        existingContent === null ? "Creating a new file." : "Updating an existing file.",
        file.reason || file.purpose || "Applying the next planned change."
      ]);

      try {
        let rawContent = await this.providers.generateText(
          provider,
          model,
          FILE_GENERATION_PROMPT,
          buildLlmPrompt([
            ["Goal", effectiveGoal],
            ["File", file],
            ["Spec", this.findArtifactContent(run.id, "Spec")],
            ["Architecture", this.findArtifactContent(run.id, "Architecture")],
            ["Task Plan", this.findArtifactContent(run.id, "Task Plan")],
            ["Execution Checkpoints", this.findArtifactContent(run.id, "Execution Checkpoints")],
            ["Project Brief", contextInjection],
            ["Workspace Summary", workspaceContext.slice(0, 10_000)],
            ["Existing Content", existingContent ? existingContent.slice(0, 10_000) : ""]
          ])
        );

        let attempts = 0;
        const maxGenerationAttempts = 2;
        while (attempts < maxGenerationAttempts) {
          const normalized = normalizeGeneratedFileContent(rawContent, file.path);
          const validated = ensureWritableTextContent(file.path, normalized, existingContent);

          if (isCompleteFileContent(file.path, validated, existingContent)) {
            generatedFiles.push({
              path: file.path,
              reason: file.reason,
              content: validated
            });
            this.attachArtifact(run.id, "note", `Draft ${file.path}`, previewGeneratedContent(validated));
            this.pushDetailedEvent(run.id, "worker", "decision", `Prepared ${file.path}.`, [
              existingContent === null ? "New file draft completed." : "Existing file draft updated.",
              `${validated.trim().length} visible characters generated`
            ]);
            break;
          }

          attempts++;
          if (attempts >= maxGenerationAttempts) {
            // Content not complete after retries - still use it but log warning
            generatedFiles.push({
              path: file.path,
              reason: file.reason,
              content: validated
            });
            this.pushDetailedEvent(
              run.id,
              "worker",
              "log",
              `Generated ${file.path} with ${validated.trim().length} chars (may be partial).`,
              ["Content validation detected potential truncation. Review the file after approval."]
            );
            break;
          }

          // Retry with a focused prompt
          this.pushDetailedEvent(run.id, "worker", "log", `Content for ${file.path} appeared incomplete, retrying with focused prompt.`, []);
          const retryPrompt = `${FILE_GENERATION_PROMPT}\n\n---\nCRITICAL: Your previous response was incomplete. Generate the COMPLETE file content now. Do NOT summarize, truncate, or omit any part. Write the full file from start to finish. Do NOT use placeholders like // ... rest of code.`;
          rawContent = await this.providers.generateText(
            provider,
            model,
            retryPrompt,
            buildLlmPrompt([
              ["Goal", effectiveGoal],
              ["File", { ...file, purpose: file.purpose + " [RETRY: previous output was incomplete. Generate the full file content.]" }],
              ["Existing Content", existingContent ? existingContent.slice(0, 12_000) : ""],
              ["Partial Output", rawContent.slice(0, 4000)]
            ])
          );
        }
      } catch (error) {
        this.pushDetailedEvent(
          run.id,
          "worker",
          "log",
          `Failed to prepare ${file.path}.`,
          [error instanceof Error ? error.message : "Unknown file generation error."]
        );
      }
    }

    return generatedFiles;
  }

  private async advanceExecutionQueue(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const actions = this.getExecutionQueue(runId);
    const pendingAction = this.state.approvals.find(
      (approval) =>
        approval.runId === runId &&
        approval.status === "pending" &&
        (approval.tool === "write" || approval.tool === "shell")
    );

    if (pendingAction) {
      run.status = "waiting_approval";
      run.updatedAt = nowIso();
      await this.persist();
      return;
    }

    const executedActionCount = this.state.approvals.filter(
      (approval) =>
        approval.runId === runId &&
        approval.executedAt &&
        (approval.tool === "write" || approval.tool === "shell")
    ).length;

    if (executedActionCount >= actions.length) {
      await this.finalizeRun(runId);
      return;
    }

    const nextAction = actions[executedActionCount];
    await this.enqueueApprovalOrExecute(
      run,
      nextAction.kind === "write-batch"
        ? {
          title:
            nextAction.files.length === 1
              ? `Write ${nextAction.files[0].path}`
              : `Write ${nextAction.files.length} files`,
          description:
            nextAction.files.length === 1
              ? `Apply AI-generated changes to ${nextAction.files[0].path}. Review the "Proposed File Changes" diff artifact before approving. Reason: ${nextAction.files[0].reason}`
              : [
                `Apply AI-generated changes to ${nextAction.files.length} files.`,
                `Review the "Proposed File Changes" diff artifact before approving.`,
                ...nextAction.files.slice(0, 5).map((file) => `- ${file.path}: ${file.reason}`),
                nextAction.files.length > 5
                  ? `- ... ${nextAction.files.length - 5} more files`
                  : ""
              ]
                .filter(Boolean)
                .join("\n"),
          tool: "write",
          risk: "medium",
          scope: this.getWorkspacePathForRun(run),
          payload: JSON.stringify(nextAction)
        }
        : {
          title: `Run command: ${nextAction.command}`,
          description: `Execute "${nextAction.command}". Command output will be saved in the artifacts panel. Reason: ${nextAction.reason}`,
          tool: "shell",
          risk: assessCommandRisk(nextAction.command),
          scope: this.getWorkspacePathForRun(run),
          payload: JSON.stringify(nextAction)
        }
    );
  }

  private async executeApprovedAction(approval: ApprovalRequest): Promise<void> {
    const run = this.requireRun(approval.runId);
    const workspacePath = this.getWorkspacePathForRun(run);

    if (!approval.payload) {
      throw new Error("Approval payload is missing.");
    }

    const payload = JSON.parse(approval.payload) as QueuedAction;

    if (payload.kind === "write-batch") {
      await this.captureRollbackSnapshot(run, workspacePath, payload.files.map((file) => file.path));
      const writtenPaths: string[] = [];
      for (const file of payload.files) {
        file.path = this.workspace.validateRelativePath(workspacePath, file.path);
        const safeContent = ensureWritableTextContent(file.path, file.content);
        const existingBeforeWrite = await this.workspace.readWorkspaceFileIfExists(workspacePath, file.path);
        const writtenFile = await this.workspace.writeWorkspaceFile(workspacePath, file.path, safeContent);
        writtenPaths.push(file.path);
        this.attachArtifact(
          run.id,
          "note",
          `Wrote ${file.path}`,
          `Reason: ${file.reason}\nWritten to: ${writtenFile}`
        );
        this.pushDetailedEvent(run.id, "worker", "decision", `Wrote ${file.path}.`, [
          existingBeforeWrite === null ? "Created a new file in the workspace." : "Updated an existing workspace file.",
          `${safeContent.trim().length} visible characters written`
        ]);
      }

      this.recordTraceFiles(run, writtenPaths);
      const contextBundle = await this.refreshProjectContext(run.projectId, "file-write", workspacePath);
      this.attachContextArtifacts(run.id, contextBundle);
      return;
    }

    const unsafeReason = getUnsafeCommandReason(payload.command);
    if (unsafeReason) {
      throw new Error(`Blocked unsafe command "${payload.command}": ${unsafeReason}`);
    }

    this.pushDetailedEvent(run.id, "worker", "status", `Running command: ${payload.command}`, [
      payload.reason
    ]);
    const result = await this.commands.run(payload.command, workspacePath);
    const analysis = analyzeCommandResult(result);
    this.recordTraceCommand(run, result, analysis);
    this.attachArtifact(run.id, "log", `Command: ${payload.command}`, formatCommandArtifact(payload.reason, result, analysis));
    this.attachArtifact(run.id, "note", `Command Analysis: ${payload.command}`, JSON.stringify(analysis, null, 2));

    if (!result.success) {
      this.pushDetailedEvent(run.id, "worker", "log", `Command failed: ${payload.command}`, [
        analysis.summary,
        `Exit code: ${result.code ?? "unknown"}`
      ]);
      const didQueueSelfHeal = await this.trySelfHealCommand(run, payload, result, analysis);
      if (didQueueSelfHeal) {
        return;
      }

      throw new Error(
        [
          `Command failed: ${payload.command}`,
          `Exit code: ${result.code ?? "unknown"}`,
          result.combined ? `Output:\n${result.combined.slice(0, 4000)}` : ""
        ]
          .filter(Boolean)
          .join("\n")
      );
    }

    this.pushDetailedEvent(run.id, "worker", "decision", `Command completed: ${payload.command}`, [
      analysis.summary,
      `Duration: ${result.durationMs}ms`
    ]);
  }

  private async finalizeRun(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;
    const workspacePath = this.getWorkspacePathForRun(run);

    // #6: Check token budget before proceeding
    if (!this.checkTokenBudget(run)) {
      run.stage = "done";
      run.status = "done";
      run.updatedAt = nowIso();
      run.metrics!.completedAt = nowIso();
      this.pushEvent(run.id, "system", "log", `Token budget reached (${run.tokensUsed}/${run.tokenBudget}). Run completed.`);
      await this.persist();
      return;
    }

    run.stage = "qa";
    run.status = "running";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "qa", "status", "Running final validation and assembling the run summary.", [
      "Collecting workspace diff, QA command results, and completion notes."
    ]);

    const diff = await this.safeCollectDiff(workspacePath);
    this.attachArtifact(run.id, "diff", "Workspace Diff", diff);

    const qaResults = await this.runContinuousQa(run, workspacePath);
    const failedQa = qaResults.find((entry) => !entry.result.success);
    await this.persist();
    if (failedQa) {
      // const didQueueSelfHeal = await this.trySelfHealCommand(
      //   run,
      //   {
      //     command: failedQa.command,
      //     reason: failedQa.reason
      //   },
      //   failedQa.result,
      //   failedQa.analysis
      // );

      // if (didQueueSelfHeal) {
      //   run.stage = "execution";
      //   run.status = "waiting_approval";
      //   run.updatedAt = nowIso();
      //   await this.persist();
      //   await this.advanceExecutionQueue(run.id);
      //   return;
      // }
      await this.routeAndExecuteAgent(run.id, "debugger_agent" as import("./routing/agent-router.js").AgentType, "", this.getEffectiveRunGoal(run));
      return;
      // throw new Error(`Continuous QA failed: ${failedQa.command}\n${failedQa.result.combined.slice(0, 4000)}`);
    }

    const planning = this.readStructuredArtifact<PlanningPayload>(
      run.id,
      "Task Plan",
      normalizePlanningPayload
    );
    const summary = await this.generateRunSummary(run, provider, model, workspacePath, diff, qaResults);
    this.attachArtifact(run.id, "note", "Run Summary", JSON.stringify(summary, null, 2));
    this.upsertRunSummary(summary);
    this.storeHistoricalKnowledge(run, summary);

    const autonomyDecision = await this.assessAutonomousContinuation(run, provider, model, planning, summary, diff);
    this.attachArtifact(run.id, "note", "Autonomy Decision", JSON.stringify(autonomyDecision, null, 2));

    if (autonomyDecision.shouldContinue && run.iterationCount < run.maxIterations) {
      run.iterationCount += 1;
      run.stage = "execution";
      run.status = "running";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "worker", "status", `Autonomous continuation ${run.iterationCount} started.`, [
        autonomyDecision.rationale,
        autonomyDecision.nextGoal ? `Next goal: ${autonomyDecision.nextGoal}` : null,
        autonomyDecision.focusTasks.length > 0 ? `Focus tasks: ${compactList(autonomyDecision.focusTasks, 3)}` : null
      ]);
      await this.persist();
      await this.planExecution(run.id, {
        reason: autonomyDecision.nextGoal || autonomyDecision.rationale,
        focusTasks: autonomyDecision.focusTasks,
        source: "autonomous"
      });
      return;
    }

    const contextBundle = await this.refreshProjectContext(run.projectId, "qa-complete", workspacePath);
    this.attachContextArtifacts(run.id, contextBundle);

    // #12: Finalize metrics
    run.metrics!.completedAt = nowIso();
    const metricsContent = JSON.stringify({
      totalTokens: run.metrics!.totalTokens,
      inputTokens: run.metrics!.inputTokens,
      outputTokens: run.metrics!.outputTokens,
      estimatedCost: Math.round(run.metrics!.estimatedCost * 10000) / 10000,
      providerCalls: run.metrics!.providerCalls,
      stages: run.metrics!.stageDurations.map(s => ({ ...s, durationMs: Math.round(s.durationMs / 100) / 10 }))
    }, null, 2);
    this.attachArtifact(run.id, "note", "Run Metrics", metricsContent);

    run.stage = "done";
    run.status = "done";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "system", "status", "Run completed.", [
      summary.overview,
      summary.runInstructions[0] ? `Run tip: ${summary.runInstructions[0]}` : null,
      summary.testInstructions[0] ? `Test tip: ${summary.testInstructions[0]}` : null
    ]);
    await this.persist();
  }

  private async safeCollectDiff(workspacePath: string): Promise<string> {
    const gitStatus = await this.commands.run("git status --short --untracked-files=all", workspacePath, 20_000);
    if (!gitStatus.success) {
      const output = gitStatus.combined.toLowerCase();
      if (output.includes("not a git repository") || output.includes("git is not recognized") || output.includes("command not found")) {
        return "Git diff unavailable because this workspace is not a git repository or git is not installed.";
      }

      return gitStatus.combined || "Unable to collect git status for this workspace.";
    }

    const gitDiff = await this.commands.run("git diff --no-ext-diff -- .", workspacePath, 20_000);
    return [
      "Git status:",
      gitStatus.combined || "(clean)",
      "",
      "Git diff:",
      gitDiff.combined || "(no staged or unstaged diff output)"
    ].join("\n");
  }

  private getExecutionQueue(runId: string): QueuedAction[] {
    // #8: Read from dedicated run state, fallback to artifact
    const run = this.state.runs.find(r => r.id === runId);
    if (run?.executionQueue && run.executionQueue.length > 0) {
      return run.executionQueue as unknown as QueuedAction[];
    }
    const content = this.findArtifactContent(runId, "Execution Queue");
    if (!content) return [];
    try {
      return JSON.parse(content) as QueuedAction[];
    } catch {
      return [];
    }
  }

  private getWorkspacePathForRun(run: Run): string {
    return this.requireProject(run.projectId).workspacePath;
  }

  private getEffectiveRunGoal(run: Run): string {
    const brief = this.findArtifactContent(run.id, "Agent Brief")?.trim();
    const baseGoal = brief && brief.length > 0 ? brief : run.goal;
    const attachmentContext = this.findArtifactContent(run.id, "Attachment Context")?.trim();
    return attachmentContext
      ? `${baseGoal}\n\nAttached file context:\n${attachmentContext}`
      : baseGoal;
  }

  private resolveRunModeForIntent(agent: string, intent: string, brief: string): Run["mode"] {
    if (agent === "review_agent" || agent === "test_agent") {
      return "review";
    }

    if (agent === "explainer_agent" || agent === "architect_agent" || agent === "router_fallback") {
      return "ask";
    }

    if (agent === "project_agent") {
      return isMutationRequest(`${intent} ${brief}`) ? "code" : "ask";
    }

    return "code";
  }

  private async completeInformationalRun(
    runId: string,
    artifactLabel: string,
    artifactContent: string,
    message: string,
    details: Array<string | null>
  ): Promise<void> {
    const run = this.requireRun(runId);
    this.attachArtifact(run.id, "note", artifactLabel, artifactContent);
    run.stage = "done";
    run.status = "done";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "system", "status", message, details);
    await this.persist();
  }

  private getEnvironmentSnapshot(runId: string): EnvironmentSnapshotPayload | null {
    const raw = this.findArtifactContent(runId, "Environment Snapshot");
    if (!raw) {
      return null;
    }

    try {
      return JSON.parse(raw) as EnvironmentSnapshotPayload;
    } catch {
      return null;
    }
  }

  private async captureEnvironmentSnapshot(run: Run, workspacePath: string): Promise<EnvironmentSnapshotPayload> {
    const manifests = [
      "package.json",
      "tsconfig.json",
      "pyproject.toml",
      "requirements.txt",
      "pytest.ini",
      "Cargo.toml",
      "go.mod",
      "Dockerfile",
      "docker-compose.yml",
      "docker-compose.yaml"
    ];
    const presentManifests: string[] = [];
    for (const manifest of manifests) {
      const content = await this.workspace.readWorkspaceFileIfExists(workspacePath, manifest);
      if (content !== null) {
        presentManifests.push(manifest);
      }
    }

    const tools = await Promise.all([
      this.probeEnvironmentTool(workspacePath, "node", "node --version", "where.exe node"),
      this.probeEnvironmentTool(workspacePath, "npm", "npm --version", "where.exe npm"),
      this.probeEnvironmentTool(workspacePath, "npx", "npx --version", "where.exe npx"),
      this.probeEnvironmentTool(workspacePath, "pnpm", "pnpm --version", "where.exe pnpm"),
      this.probeEnvironmentTool(workspacePath, "yarn", "yarn --version", "where.exe yarn"),
      this.probeEnvironmentTool(workspacePath, "git", "git --version", "where.exe git"),
      this.probeEnvironmentTool(
        workspacePath,
        "python",
        this.state.settings.pythonPath
          ? `"${this.state.settings.pythonPath}" --version`
          : "python --version",
        this.state.settings.pythonPath
          ? `where.exe "${path.basename(this.state.settings.pythonPath)}"`
          : "where.exe python"
      ),
      this.probeEnvironmentTool(workspacePath, "pip", "python -m pip --version", "where.exe pip"),
      this.probeEnvironmentTool(workspacePath, "pytest", "python -m pytest --version", "where.exe pytest"),
      this.probeEnvironmentTool(workspacePath, "uv", "uv --version", "where.exe uv"),
      this.probeEnvironmentTool(workspacePath, "poetry", "poetry --version", "where.exe poetry"),
      this.probeEnvironmentTool(workspacePath, "cargo", "cargo --version", "where.exe cargo"),
      this.probeEnvironmentTool(workspacePath, "rustc", "rustc --version", "where.exe rustc"),
      this.probeEnvironmentTool(workspacePath, "go", "go version", "where.exe go"),
      this.probeEnvironmentTool(workspacePath, "java", "java -version", "where.exe java"),
      this.probeEnvironmentTool(workspacePath, "javac", "javac -version", "where.exe javac"),
      this.probeEnvironmentTool(workspacePath, "docker", "docker --version", "where.exe docker")
    ]);

    const snapshot: EnvironmentSnapshotPayload = {
      workspacePath,
      platform: process.platform,
      shell: process.platform === "win32" ? "powershell/cmd" : "/bin/sh",
      pythonPath: this.state.settings.pythonPath || "",
      manifests: presentManifests,
      tools,
      capturedAt: nowIso()
    };

    this.attachArtifact(run.id, "note", "Environment Snapshot", JSON.stringify(snapshot, null, 2));
    this.pushDetailedEvent(run.id, "system", "status", "Captured local environment and installed tool snapshot.", [
      presentManifests.length > 0 ? `Manifests: ${compactList(presentManifests, 6)}` : "No common project manifest files detected.",
      `Available tools: ${compactList(tools.filter((tool) => tool.available).map((tool) => tool.name), 10)}`
    ]);
    await this.persist();
    return snapshot;
  }

  private async probeEnvironmentTool(
    workspacePath: string,
    name: string,
    versionCommand: string,
    locateCommand: string
  ): Promise<EnvironmentToolSnapshot> {
    const [versionResult, locateResult] = await Promise.all([
      this.commands.run(versionCommand, workspacePath, 20_000),
      this.commands.run(locateCommand, workspacePath, 20_000)
    ]);
    const available = versionResult.success || locateResult.success;
    return {
      name,
      available,
      version: available ? firstNonEmptyLine(versionResult.stdout || versionResult.stderr || versionResult.combined) : "",
      location: available ? firstNonEmptyLine(locateResult.stdout || locateResult.stderr || locateResult.combined) : ""
    };
  }

  private getToolingBlocker(runId: string, command: string, analysis: CommandAnalysis): string | null {
    if (analysis.failureType !== "command-not-found") {
      return null;
    }

    const snapshot = this.getEnvironmentSnapshot(runId);
    const executable = extractCommandExecutable(command);
    if (!snapshot || !executable) {
      return `The command "${command}" failed because the required executable is not available.`;
    }

    const normalizedExecutable = executable.toLowerCase();
    const tool = snapshot.tools.find((entry) => entry.name.toLowerCase() === normalizedExecutable);
    if (tool && !tool.available) {
      return `The command "${command}" needs "${tool.name}", but it is not installed or not available on PATH in this environment.`;
    }

    return `The command "${command}" failed because the required executable is not available in this environment.`;
  }

  private hasRepeatedSelfHealSignature(runId: string, signature: string): boolean {
    // #5: Track history of self-heal signatures and check diversity
    const attempts = this.state.artifacts
      .filter((a) => a.runId === runId && a.label.startsWith("Self-Healing Attempt"))
      .map((a) => a.content);

    for (const attempt of attempts) {
      if (attempt.includes(`"repairSignature": ${JSON.stringify(signature)}`) ||
        attempt.includes(`"repairSignature":"${signature}"`)) {
        return true;
      }
    }

    // Diversity check: if last 2 attempts had >80% overlap, block
    if (attempts.length >= 2) {
      const lastTwo = attempts.slice(-2);
      const lastFiles = (lastTwo[1].match(/"path":"[^"]*"/g) || []) as string[];
      const prevFiles = (lastTwo[0].match(/"path":"[^"]*"/g) || []) as string[];
      const lastCommands = (lastTwo[1].match(/"command":"[^"]*"/g) || []) as string[];
      const prevCommands = (lastTwo[0].match(/"command":"[^"]*"/g) || []) as string[];
      const fileOverlap = lastFiles.filter(f => prevFiles.includes(f)).length;
      const commandOverlap = lastCommands.filter(c => prevCommands.includes(c)).length;
      const fileRatio = lastFiles.length > 0 ? fileOverlap / lastFiles.length : 0;
      const commandRatio = lastCommands.length > 0 ? commandOverlap / lastCommands.length : 0;
      if (fileRatio > 0.8 && commandRatio > 0.8) return true;
    }

    return false;
  }

  private async generateTestingReport(
    run: Run,
    provider: ProviderProfile | undefined,
    model: string | undefined,
    workspaceContext: string,
    contextInjection: string,
    qaResults: QualityCommandResult[],
    toolingBlocker: string | undefined
  ): Promise<TestReportPayload> {
    const fallback = buildFallbackTestReport(run, qaResults, toolingBlocker);

    if (!provider || !model) {
      return fallback;
    }

    try {
      const payload = await this.providers.generateJson<TestReportPayload>(
        provider,
        model,
        TEST_REPORT_PROMPT,
        buildLlmPrompt([
          ["Goal", this.getEffectiveRunGoal(run)],
          ["Project Brief", contextInjection],
          ["Workspace Context", workspaceContext.slice(0, 12_000)],
          ["Environment", this.getEnvironmentSnapshot(run.id)],
          ["Tooling Blocker", toolingBlocker || ""],
          ["QA Results", qaResults.map((entry) => ({
            command: entry.command,
            reason: entry.reason,
            success: entry.result.success,
            exitCode: entry.result.code,
            summary: entry.analysis.summary,
            actionableInsights: entry.analysis.actionableInsights,
            output: entry.result.combined.slice(0, 3000)
          }))]
        ])
      );

      return normalizeTestReportPayload(payload, fallback);
    } catch {
      return fallback;
    }
  }

  private findArtifactContent(runId: string, label: string): string | undefined {
    return this.state.artifacts.find((artifact) => artifact.runId === runId && artifact.label === label)?.content;
  }

  private createApproval(
    runId: string,
    input: Omit<ApprovalRequest, "id" | "runId" | "status" | "createdAt" | "resolvedAt" | "executedAt">
  ): ApprovalRequest {
    const approval: ApprovalRequest = {
      id: createId("approval"),
      runId,
      title: input.title,
      description: input.description,
      tool: input.tool,
      risk: input.risk,
      scope: input.scope,
      payload: input.payload,
      status: "pending",
      createdAt: nowIso()
    };

    this.state.approvals.unshift(approval);
    return approval;
  }

  private async enqueueApprovalOrExecute(
    run: Run,
    input: Omit<ApprovalRequest, "id" | "runId" | "status" | "createdAt" | "resolvedAt" | "executedAt">
  ): Promise<void> {
    const approval = this.createApproval(run.id, input);
    run.approvalIds.push(approval.id);

    // #11: Batch approval mode - file writes auto-approved in batch mode
    const approvalMode = this.state.settings.approvalMode || "granular";
    const isFileWrite = input.tool === "write";

    if (!this.shouldAutoApproveRun(run) && approvalMode === "granular") {
      run.status = "waiting_approval";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "system", "approval", `Waiting for approval: ${approval.title}`, [
        approval.description
      ]);
      await this.persist();
      return;
    }

    if (isFileWrite && approvalMode === "batch") {
      approval.status = "approved";
      approval.resolvedAt = nowIso();
      approval.executedAt = nowIso();
      run.status = "running";
      run.updatedAt = nowIso();
      await this.persist();
      await this.executeApprovedAction(approval);
      return;
    }

    approval.status = "approved";
    approval.resolvedAt = nowIso();
    run.status = "running";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "system", "approval", `Autonomous approval granted: ${approval.title}`, [
      approval.description
    ]);
    await this.persist();

    if (approval.tool === "worktree") {
      await this.prepareWorkspace(run.id);
      approval.executedAt = nowIso();
      await this.persist();
      return;
    }

    await this.executeApprovedAction(approval);
    approval.executedAt = nowIso();
    await this.persist();
    await this.advanceExecutionQueue(run.id);
  }

  private shouldAutoApproveRun(run: Run): boolean {
    return run.autonomous || this.state.settings.approvalPolicy === "trusted-workspace";
  }

  private attachArtifact(runId: string, kind: Artifact["kind"], label: string, content: string): Artifact {
    const existing = this.state.artifacts.find((artifact) => artifact.runId === runId && artifact.label === label);
    if (existing) {
      existing.kind = kind;
      existing.content = content;
      existing.createdAt = nowIso();
      this.recordTraceArtifact(runId, existing.label);
      this.emit("artifact", existing);
      return existing;
    }

    const artifact: Artifact = {
      id: createId("artifact"),
      runId,
      kind,
      label,
      content,
      createdAt: nowIso()
    };

    this.state.artifacts.unshift(artifact);
    this.requireRun(runId).artifactIds.push(artifact.id);
    this.recordTraceArtifact(runId, artifact.label);
    this.emit("artifact", artifact);
    return artifact;
  }

  private pushEvent(runId: string, source: RunEvent["source"], kind: RunEvent["kind"], message: string): RunEvent {
    const event: RunEvent = {
      id: createId("event"),
      runId,
      timestamp: nowIso(),
      source,
      kind,
      message
    };

    this.state.events.unshift(event);
    this.emit("event", event);
    return event;
  }

  private pushDetailedEvent(
    runId: string,
    source: RunEvent["source"],
    kind: RunEvent["kind"],
    headline: string,
    details: Array<string | null | undefined> = []
  ): RunEvent {
    return this.pushEvent(runId, source, kind, formatDetailedMessage(headline, details));
  }

  private createProviderStreamReporter(runId: string): (event: ProviderStreamEvent) => void {
    let streamEvent: RunEvent | undefined;
    let receivedCharacters = 0;
    let startedAt = 0;
    let lastEmitAt = 0;
    let lastEmittedCharacters = 0;
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const stopHeartbeat = () => {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };

    const emitCurrent = (event: ProviderStreamEvent, status: "waiting" | "receiving" | "complete") => {
      if (!streamEvent) {
        streamEvent = {
          id: createId("event"),
          runId,
          timestamp: nowIso(),
          source: this.inferProviderStreamSource(runId),
          kind: "stream",
          message: ""
        };
      }

      streamEvent.timestamp = nowIso();
      streamEvent.source = this.inferProviderStreamSource(runId);
      streamEvent.message = formatProviderStreamMessage(
        event.provider.label,
        event.model,
        event.activity,
        status,
        startedAt,
        receivedCharacters
      );
      lastEmitAt = Date.now();
      lastEmittedCharacters = receivedCharacters;
      this.emit("event", { ...streamEvent });
    };

    return (event) => {
      if (event.type === "start") {
        startedAt = Date.now();
        receivedCharacters = 0;
        lastEmitAt = 0;
        lastEmittedCharacters = 0;
        emitCurrent(event, "waiting");
        stopHeartbeat();
        heartbeat = setInterval(() => {
          emitCurrent(event, receivedCharacters > 0 ? "receiving" : "waiting");
        }, 2000);
        return;
      }

      if (event.type === "end") {
        stopHeartbeat();
        if (streamEvent) {
          streamEvent.timestamp = nowIso();
          streamEvent.message = "";
          this.emit("event", { ...streamEvent });
        }
        streamEvent = undefined;
        receivedCharacters = 0;
        startedAt = 0;
        lastEmitAt = 0;
        lastEmittedCharacters = 0;
        return;
      }

      receivedCharacters += event.contentLength ?? 0;
      event.contentLength
      const now = Date.now();
      const shouldEmit =
        !streamEvent ||
        now - lastEmitAt >= 750 ||
        receivedCharacters - lastEmittedCharacters >= 1500;

      if (shouldEmit) {
        emitCurrent(event, "receiving");
      }
    };
  }

  private inferProviderStreamSource(runId: string): RunEvent["source"] {
    const run = this.state.runs.find((entry) => entry.id === runId);

    switch (run?.stage) {
      case "intake":
        return "pm";
      case "spec":
      case "planning":
        return "planner";
      case "architecture":
        return "architect";
      case "execution":
        return "worker";
      case "review":
        return "critic";
      case "qa":
        return "qa";
      default:
        return "system";
    }
  }

  private getRunAbortSignal(runId: string): AbortSignal | undefined {
    return this.activeRunControllers.get(runId)?.signal;
  }

  private assertRunActive(runId: string): void {
    const run = this.requireRun(runId);
    const signal = this.getRunAbortSignal(runId);

    if (run.status === "cancelled" || signal?.aborted) {
      throw new RunCancelledError();
    }
  }

  private isTerminalRun(run: Run): boolean {
    return run.status === "done" || run.status === "error" || run.status === "cancelled";
  }

  private isCancellationError(error: unknown): boolean {
    if (error instanceof RunCancelledError) {
      return true;
    }

    if (!(error instanceof Error)) {
      return false;
    }

    return error.name === "AbortError" || /cancelled|canceled|aborted/i.test(error.message);
  }

  private async markRunCancelled(runId: string, message: string): Promise<void> {
    const run = this.requireRun(runId);

    if (run.status === "cancelled") {
      return;
    }

    if (run.status === "done" || run.status === "error") {
      return;
    }

    const timestamp = nowIso();
    run.stage = "cancelled";
    run.status = "cancelled";
    run.updatedAt = timestamp;

    for (const approval of this.state.approvals) {
      if (approval.runId === runId && approval.status === "pending") {
        approval.status = "rejected";
        approval.resolvedAt = timestamp;
      }
    }

    this.pushDetailedEvent(run.id, "system", "status", message, []);
    await this.persist();
  }

  private async failRun(runId: string, error: unknown): Promise<void> {
    const run = this.requireRun(runId);
    if (this.isCancellationError(error) || run.status === "cancelled") {
      await this.markRunCancelled(runId, "Run stopped.");
      return;
    }

    const message = error instanceof Error ? error.message : "Unknown run error.";
    const details = error instanceof Error && error.stack ? `${message}\n\n${error.stack}` : message;
    run.stage = "error";
    run.status = "error";
    run.updatedAt = nowIso();
    this.attachArtifact(run.id, "log", "Run Error", details);
    const rollback = this.state.rollbackSnapshots.find((snapshot) => snapshot.runId === run.id);
    if (rollback) {
      this.attachArtifact(
        run.id,
        "note",
        "Rollback Available",
        JSON.stringify(
          {
            workspacePath: rollback.workspacePath,
            files: rollback.files.map((file) => ({ path: file.path, existed: file.existed }))
          },
          null,
          2
        )
      );
    }
    this.pushEvent(run.id, "system", "log", `Run failed\n${message}`);
    await this.persist();
  }

  private async refreshProjectContext(
    projectId: string,
    reason: string,
    workspacePathOverride?: string
  ): Promise<ProjectContextBundle> {
    const cached = this.getCachedContext(projectId);
    if (cached && reason !== "refresh") return cached;
    const project = this.requireProject(projectId);
    const workspacePath = workspacePathOverride || project.workspacePath;
    const timestamp = nowIso();
    const files = await this.workspace.listWorkspaceFiles(workspacePath, 600);
    const existingInsights = this.state.fileInsights.filter((insight) => insight.projectId === projectId);
    const existingByPath = new Map(existingInsights.map((insight) => [insight.path, insight]));
    const currentPaths = new Set(files);
    const changedFiles: string[] = [];
    const reusedFiles: string[] = [];
    const removedFiles = existingInsights
      .filter((insight) => !currentPaths.has(insight.path))
      .map((insight) => insight.path);
    const nextInsights: FileInsight[] = [];

    for (const file of files) {
      if (isBinaryFile(file)) continue;

      const metadata = await this.workspace.getWorkspaceFileMetadata(workspacePath, file);
      if (!metadata) {
        continue;
      }

      if (isBinaryFile(metadata.path)) {
        const binaryInsight = createFileInsight({
          existingId: undefined,
          projectId,
          path: metadata.path,
          size: metadata.size,
          mtimeMs: metadata.mtimeMs,
          contentHash: metadata.contentHash,
          content: "",
          updatedAt: timestamp
        });
        binaryInsight.role = "asset";
        nextInsights.push(binaryInsight);
        reusedFiles.push(metadata.path);
        continue;
      }

      const existing = existingByPath.get(metadata.path);
      if (existing && existing.contentHash === metadata.contentHash) {
        reusedFiles.push(metadata.path);
        nextInsights.push({
          ...existing,
          size: metadata.size,
          mtimeMs: metadata.mtimeMs
        });
        continue;
      }

      changedFiles.push(metadata.path);
      const content =
        metadata.size <= 140_000
          ? await this.workspace.readWorkspaceFileIfExists(workspacePath, metadata.path)
          : null;

      nextInsights.push(
        createFileInsight({
          existingId: existing?.id,
          projectId,
          path: metadata.path,
          size: metadata.size,
          mtimeMs: metadata.mtimeMs,
          contentHash: metadata.contentHash,
          content: content || "",
          updatedAt: timestamp
        })
      );
    }

    enrichFileRelationships(nextInsights);
    let codeIntelligence: CodeIndexSummary | undefined;
    try {
      codeIntelligence = await this.codeIntelligence.refreshIndex(workspacePath);
    } catch (error) {
      this.emit("event", {
        id: createId("event"),
        runId: "",
        timestamp,
        source: "system",
        kind: "log",
        message: `Code intelligence indexing skipped: ${error instanceof Error ? error.message : "unknown error"}`
      } satisfies RunEvent);
    }

    this.state.fileInsights = [
      ...this.state.fileInsights.filter((insight) => insight.projectId !== projectId),
      ...nextInsights
    ];

    const readme = await readFirstWorkspaceFile(this.workspace, workspacePath, [
      "README.md",
      "readme.md",
      "README.txt"
    ]);
    const packageJson = await this.workspace.readWorkspaceFileIfExists(workspacePath, "package.json");
    const latestGoal = this.state.runs.find((run) => run.projectId === projectId)?.goal;
    const existingContext = this.state.projectContexts.find((context) => context.projectId === projectId);
    const fingerprint = createHash("sha256")
      .update(nextInsights.map((insight) => `${insight.path}:${insight.contentHash}`).sort().join("|"))
      .digest("hex");

    const context: ProjectContext = {
      id: existingContext?.id || createId("project_context"),
      projectId,
      summary: deriveProjectSummary(project, nextInsights, readme, latestGoal),
      purpose: deriveProjectPurpose(project, readme, latestGoal),
      techStack: deriveTechStack(files, packageJson, nextInsights),
      keyFiles: selectKeyFiles(nextInsights),
      entryPoints: nextInsights.filter((insight) => insight.isEntryPoint).map((insight) => insight.path).slice(0, 16),
      coreModules: nextInsights.filter((insight) => insight.isCoreModule).map((insight) => insight.path).slice(0, 20),
      criticNotes: existingContext?.criticNotes?.slice(0, 20) || [],
      fileFingerprint: fingerprint,
      version: existingContext && existingContext.fileFingerprint !== fingerprint ? existingContext.version + 1 : existingContext?.version || 1,
      updatedAt: timestamp
    };

    this.state.projectContexts = [
      context,
      ...this.state.projectContexts.filter((entry) => entry.projectId !== projectId)
    ];

    const update: ContextUpdateRecord = {
      id: createId("context_update"),
      projectId,
      reason,
      changedFiles,
      removedFiles,
      reusedFiles,
      createdAt: timestamp
    };

    this.state.contextUpdates.unshift(update);
    this.state.contextUpdates = this.state.contextUpdates.slice(0, 500);

    const bundle = { context, fileInsights: nextInsights, update, codeIntelligence };

    // #3: Cache the refreshed context
    this.cacheContext(projectId, bundle);
    await this.persistPlainProjectContext(projectId, bundle);

    return bundle;
  }

  private attachContextArtifacts(runId: string, bundle: ProjectContextBundle): void {
    this.attachArtifact(runId, "note", "Project Context", this.buildProjectContextText(bundle));
    this.attachArtifact(
      runId,
      "note",
      "Workspace Intelligence",
      this.buildWorkspaceIntelligenceText(bundle)
    );
    this.attachArtifact(runId, "note", "Code Intelligence", this.buildCodeIntelligenceText(bundle.codeIntelligence));
    this.attachArtifact(runId, "note", "Context Update", this.buildContextUpdateText(bundle.update));
  }

  private async persistPlainProjectContext(projectId: string, bundle: ProjectContextBundle): Promise<void> {
    const dir = path.join(this._dataDir, "project-contexts");
    const fileName = `${projectId.replace(/[^a-zA-Z0-9._-]/g, "_")}.txt`;
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, fileName), this.buildProjectContextText(bundle), "utf8");
  }

  private buildProjectContextText(bundle: ProjectContextBundle): string {
    const context = bundle.context;
    const lines = [
      "Project Context",
      `Summary: ${context.summary}`,
      `Purpose: ${context.purpose}`,
      `Tech stack: ${compactList(context.techStack, 12)}`,
      `Key files: ${compactList(context.keyFiles, 16)}`,
      `Entry points: ${compactList(context.entryPoints, 12)}`,
      `Core modules: ${compactList(context.coreModules, 16)}`,
      context.criticNotes.length ? `Critic notes:\n${context.criticNotes.slice(0, 8).map((note) => `- ${note}`).join("\n")}` : "",
      "",
      this.buildWorkspaceIntelligenceText(bundle),
      "",
      this.buildCodeIntelligenceText(bundle.codeIntelligence),
      "",
      this.buildContextUpdateText(bundle.update)
    ];

    return clipPlainText(lines.filter(Boolean).join("\n"), 16_000);
  }

  private buildWorkspaceIntelligenceText(bundle: ProjectContextBundle): string {
    const prioritized = [...bundle.fileInsights]
      .sort((left, right) => {
        const leftScore = (left.isEntryPoint ? 40 : 0) + (left.isCoreModule ? 35 : 0) + (left.role === "config" ? 20 : 0);
        const rightScore = (right.isEntryPoint ? 40 : 0) + (right.isCoreModule ? 35 : 0) + (right.role === "config" ? 20 : 0);
        return rightScore - leftScore || left.path.localeCompare(right.path);
      })
      .slice(0, 40);

    return [
      "Workspace Intelligence",
      `Files analyzed: ${bundle.fileInsights.length}`,
      ...prioritized.map((insight) => {
        const imports = insight.imports.length ? ` Imports: ${compactList(insight.imports, 5)}.` : "";
        const exports = insight.exports.length ? ` Exports: ${compactList(insight.exports, 5)}.` : "";
        return `- ${insight.path} (${insight.role}, ${insight.language}): ${clipForBrief(insight.purpose, 180)}.${imports}${exports}`;
      })
    ].join("\n");
  }

  private buildCodeIntelligenceText(summary: CodeIndexSummary | undefined): string {
    if (!summary) {
      return [
        "Code Intelligence",
        "Index unavailable for this context refresh. Fall back to file tools if symbol queries fail."
      ].join("\n");
    }

    return [
      "Code Intelligence",
      `Indexed files: ${summary.indexedFiles}`,
      `Skipped files: ${summary.skippedFiles}`,
      `Symbols: ${summary.symbolCount}`,
      `References: ${summary.referenceCount} (${summary.resolvedReferenceCount} resolved)`,
      `Dependency edges: ${summary.dependencyCount}`,
      `Languages: ${summary.languageBreakdown.map((entry) => `${entry.language} ${entry.files}f/${entry.symbols}s`).join(", ") || "none"}`,
      "High-impact files:",
      ...(summary.hotFiles.length
        ? summary.hotFiles.slice(0, 8).map((file) => `- ${file.filePath}: ${file.symbols} symbols, ${file.references} refs, ${file.dependents} dependents`)
        : ["- none"]),
      "Referenced symbols:",
      ...(summary.topSymbols.length
        ? summary.topSymbols.slice(0, 10).map((symbol) => `- ${symbol.name} (${symbol.kind}) in ${symbol.filePath}, refs=${symbol.references}, id=${symbol.symbolId}`)
        : ["- none"])
    ].join("\n");
  }

  private buildContextUpdateText(update: ContextUpdateRecord): string {
    return [
      "Context Update",
      `Reason: ${update.reason}`,
      `Changed files: ${compactList(update.changedFiles, 12)}`,
      `Removed files: ${compactList(update.removedFiles, 8)}`,
      `Reused files: ${update.reusedFiles.length}`,
      `Created at: ${update.createdAt}`
    ].join("\n");
  }

  private buildContextInjection(run: Run, bundle: ProjectContextBundle): string {
    const memory = this.state.threadMemories.find((entry) => entry.threadId === run.threadId);
    const previousRuns = this.state.runs
      .filter((entry) => entry.threadId === run.threadId && entry.id !== run.id)
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .slice(0, PROJECT_BRIEF_HISTORY_LIMIT);
    const previousTraces = this.state.executionTraces
      .filter((trace) => trace.projectId === run.projectId && trace.runId !== run.id)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, 2);
    const previousSummaries = this.state.runSummaries
      .filter((summary) => summary.projectId === run.projectId && summary.runId !== run.id)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, 2);
    const historicalKnowledge = this.getRelevantHistoricalKnowledge(run.projectId, run.goal)
      .filter((entry) => entry.sourceRunId !== run.id)
      .slice(0, PROJECT_BRIEF_HISTORY_LIMIT);
    const relevantFiles = this.selectProjectBriefFiles(run, bundle);

    const sections = [
      "Project Brief",
      `Summary: ${bundle.context.summary}`,
      `Purpose: ${bundle.context.purpose}`,
      `Tech stack: ${compactList(bundle.context.techStack, 10)}`,
      `Entry points: ${compactList(bundle.context.entryPoints, 8)}`,
      `Core modules: ${compactList(bundle.context.coreModules, 10)}`,
      `Key files: ${compactList(bundle.context.keyFiles, 12)}`,
      bundle.context.criticNotes.length
        ? `Critic notes:\n${bundle.context.criticNotes.slice(0, 5).map((note) => `- ${note}`).join("\n")}`
        : "",
      "",
      "Relevant File Intelligence",
      relevantFiles.length
        ? relevantFiles.map((insight) => {
            const flags = [
              insight.role,
              insight.language,
              insight.isEntryPoint ? "entry" : "",
              insight.isCoreModule ? "core" : ""
            ].filter(Boolean).join(", ");
            const related = insight.relatedFiles.length ? ` Related: ${compactList(insight.relatedFiles, 4)}.` : "";
            return `- ${insight.path} (${flags}): ${clipForBrief(insight.purpose, 180)}.${related}`;
          }).join("\n")
        : "- No relevant file insights available.",
      "",
      this.buildCodeIntelligenceText(bundle.codeIntelligence),
      "",
      "Latest Context Update",
      `Reason: ${bundle.update.reason}`,
      `Changed files: ${compactList(bundle.update.changedFiles, 8)}`,
      `Removed files: ${compactList(bundle.update.removedFiles, 6)}`,
      "",
      memory ? [
        "Thread Memory",
        `Recent goals: ${compactList(memory.recentGoals.slice(-6), 6)}`,
        `Intent history: ${compactList(memory.intentHistory.slice(-6), 6)}`
      ].join("\n") : "",
      previousRuns.length ? [
        "Recent Runs",
        ...previousRuns.map((entry) => `- ${entry.status}/${entry.stage}/${entry.mode}: ${clipForBrief(entry.goal, 180)} (${entry.updatedAt})`)
      ].join("\n") : "",
      previousTraces.length ? [
        "Recent Execution Traces",
        ...previousTraces.map((trace) => {
          const commands = trace.commands.slice(-3).map((command) => `${command.success ? "ok" : "fail"} ${command.command}: ${clipForBrief(command.analysis.summary, 120)}`);
          return `- ${clipForBrief(trace.task, 160)} | files: ${compactList(trace.changedFiles, 6)} | commands: ${commands.join("; ") || "none"}`;
        })
      ].join("\n") : "",
      previousSummaries.length ? [
        "Recent Run Summaries",
        ...previousSummaries.map((summary) => `- ${clipForBrief(summary.overview, 180)} | built: ${compactList(summary.whatBuilt, 4)} | remaining: ${compactList(summary.remainingWork, 3)}`)
      ].join("\n") : "",
      historicalKnowledge.length ? [
        "Relevant Historical Knowledge",
        ...historicalKnowledge.map((entry) => `- ${clipForBrief(entry.summary || entry.goal, 220)} | patterns: ${compactList(entry.solutionPatterns, 4)} | files: ${compactList(entry.changedFiles, 5)}`)
      ].join("\n") : ""
    ];

    return clipPlainText(sections.filter(Boolean).join("\n"), PROJECT_BRIEF_MAX_CHARS);
  }

  private selectProjectBriefFiles(run: Run, bundle: ProjectContextBundle): FileInsight[] {
    const goalTerms = extractGoalTerms(run.goal);
    const changedPaths = new Set(bundle.update.changedFiles);
    const keyFiles = new Set(bundle.context.keyFiles);

    const scored = bundle.fileInsights
      .map((insight) => {
        let score = 0;
        if (changedPaths.has(insight.path)) score += 80;
        if (keyFiles.has(insight.path)) score += 45;
        if (insight.isEntryPoint) score += 35;
        if (insight.isCoreModule) score += 30;
        if (insight.role === "config") score += 20;
        score += scoreKeywordOverlap(
          goalTerms,
          `${insight.path} ${insight.purpose} ${insight.imports.join(" ")} ${insight.exports.join(" ")}`
        ) * 12;
        return { insight, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || left.insight.path.localeCompare(right.insight.path))
      .slice(0, PROJECT_BRIEF_FILE_LIMIT)
      .map((entry) => entry.insight);

    if (scored.length > 0) {
      return scored;
    }

    return bundle.fileInsights
      .filter((insight) => insight.isEntryPoint || insight.isCoreModule || insight.role === "config")
      .slice(0, PROJECT_BRIEF_FILE_LIMIT);
  }

  private readStructuredArtifact<T>(runId: string, label: string, normalizer: (value: Partial<T>) => T): T {
    const raw = this.findArtifactContent(runId, label);
    if (!raw) {
      return normalizer({});
    }

    try {
      return normalizer(JSON.parse(raw) as Partial<T>);
    } catch {
      return normalizer({});
    }
  }

  private recordContractRepair<T>(runId: string, label: string, original: T, normalized: T): void {
    if (JSON.stringify(original) === JSON.stringify(normalized)) {
      return;
    }

    this.attachArtifact(
      runId,
      "note",
      `Contract Repair: ${label}`,
      JSON.stringify(
        {
          original,
          normalized
        },
        null,
        2
      )
    );
  }

  private getRelevantHistoricalKnowledge(projectId: string, goal: string): HistoricalKnowledgeEntry[] {
    const goalTerms = extractGoalTerms(goal);

    return this.state.historicalKnowledge
      .filter((entry) => entry.projectId === projectId)
      .map((entry) => ({
        entry,
        score: scoreKeywordOverlap(goalTerms, [...entry.triggers, entry.goal, entry.summary].join(" "))
      }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || Date.parse(right.entry.updatedAt) - Date.parse(left.entry.updatedAt))
      .slice(0, 6)
      .map((entry) => entry.entry);
  }

  private async buildTaskWorkspaceContext(
    run: Run,
    workspacePath: string,
    bundle: ProjectContextBundle,
    planning: PlanningPayload,
    directive: ExecutionDirective
  ): Promise<string> {
    const diff = await this.safeCollectDiff(workspacePath);
    const effectiveGoal = this.getEffectiveRunGoal(run);
    const selectedFiles = selectRelevantFilesForGoal({
      goal: effectiveGoal,
      planning,
      directive,
      contextUpdate: bundle.update,
      keyFiles: bundle.context.keyFiles,
      insights: bundle.fileInsights,
      diff
    });
    const selectedContext = await this.workspace.summarizeSelectedFiles(workspacePath, selectedFiles, {
      title: `Workspace: ${workspacePath}`,
      includeTree: true,
      treeLimit: 140,
      contentLimit: 5000
    });

    return [
      selectedContext,
      "",
      "Relevant diff:",
      diff || "(no diff available)"
    ].join("\n");
  }

  private evaluateAlignment(
    run: Run,
    planning: PlanningPayload,
    blueprint: ExecutionBlueprintPayload,
    directive: ExecutionDirective
  ): AlignmentReport {
    const tasks = directive.focusTasks.length > 0 ? directive.focusTasks : planning.tasks;
    const matchedTasks = tasks.map((task) => ({
      task,
      files: blueprint.files
        .filter((file) => scoreKeywordOverlap(extractGoalTerms(task), `${file.path} ${file.reason} ${file.purpose}`) > 0)
        .map((file) => file.path),
      commands: blueprint.commands
        .filter((command) => scoreKeywordOverlap(extractGoalTerms(task), `${command.command} ${command.reason}`) > 0)
        .map((command) => command.command)
    }));
    const alignedFiles = new Set(matchedTasks.flatMap((task) => task.files));
    const alignedCommands = new Set(matchedTasks.flatMap((task) => task.commands));
    const unalignedFiles = blueprint.files
      .filter((file) => !alignedFiles.has(file.path))
      .map((file) => file.path);
    const unalignedCommands = blueprint.commands
      .filter((command) => !alignedCommands.has(command.command))
      .map((command) => command.command);
    const remainingTasks = matchedTasks
      .filter((task) => task.files.length === 0 && task.commands.length === 0)
      .map((task) => task.task);

    return {
      summary:
        remainingTasks.length === 0
          ? `Execution actions align with ${tasks.length} planned task${tasks.length === 1 ? "" : "s"}.`
          : `Execution actions left ${remainingTasks.length} planned task${remainingTasks.length === 1 ? "" : "s"} without direct coverage.`,
      matchedTasks,
      unalignedFiles,
      unalignedCommands,
      remainingTasks,
      shouldReplan:
        tasks.length > 0 &&
        blueprint.files.length + blueprint.commands.length > 0 &&
        remainingTasks.length === tasks.length
    };
  }

  private updateThreadMemory(run: Run): ThreadMemory {
    const timestamp = nowIso();
    const existing = this.state.threadMemories.find((memory) => memory.threadId === run.threadId);
    const intent = summarizeIntent(run.goal);
    const memory: ThreadMemory = existing || {
      id: createId("thread_memory"),
      threadId: run.threadId,
      projectId: run.projectId,
      recentGoals: [],
      intentHistory: [],
      updatedAt: timestamp
    };

    memory.recentGoals = appendUnique(memory.recentGoals, run.goal, 12);
    memory.intentHistory = appendUnique(memory.intentHistory, intent, 20);
    memory.updatedAt = timestamp;

    if (!existing) {
      this.state.threadMemories.unshift(memory);
    }

    return memory;
  }

  private ensureExecutionTrace(run: Run): ExecutionTrace {
    const existing = this.state.executionTraces.find((trace) => trace.runId === run.id);
    if (existing) {
      return existing;
    }

    const timestamp = nowIso();
    const trace: ExecutionTrace = {
      id: createId("trace"),
      runId: run.id,
      projectId: run.projectId,
      task: run.goal,
      changedFiles: [],
      commands: [],
      artifacts: [],
      createdAt: timestamp,
      updatedAt: timestamp
    };

    this.state.executionTraces.unshift(trace);
    return trace;
  }

  private recordTraceFiles(run: Run, files: string[]): void {
    const trace = this.ensureExecutionTrace(run);
    trace.changedFiles = appendManyUnique(trace.changedFiles, files, 200);
    trace.updatedAt = nowIso();
  }

  private recordTraceCommand(run: Run, result: CommandResult, analysis: CommandAnalysis): void {
    const trace = this.ensureExecutionTrace(run);
    trace.commands.push({
      command: result.command,
      success: result.success,
      exitCode: result.code,
      durationMs: result.durationMs,
      analysis,
      createdAt: nowIso()
    });
    trace.commands = trace.commands.slice(-80);
    trace.updatedAt = nowIso();
  }

  private recordTraceArtifact(runId: string, label: string): void {
    const run = this.state.runs.find((entry) => entry.id === runId);
    if (!run) {
      return;
    }

    const trace = this.ensureExecutionTrace(run);
    trace.artifacts = appendUnique(trace.artifacts, label, 120);
    trace.updatedAt = nowIso();
  }

  private integrateCriticFeedback(run: Run, review: ReviewPayload): void {
    const notes = [...review.approvals, ...review.testFocus, ...review.cautions]
      .map((entry) => entry.trim())
      .filter(Boolean);
    this.mergeCriticNotes(run.projectId, notes);
  }

  private integrateWorkspaceCriticFeedback(run: Run, review: WorkspaceReviewPayload): void {
    const notes = [
      review.summary,
      ...review.findings.map(
        (finding) => `${finding.severity.toUpperCase()} ${finding.file}: ${finding.issue} Recommendation: ${finding.recommendation}`
      ),
      ...review.nextSteps
    ]
      .map((entry) => entry.trim())
      .filter(Boolean);
    this.mergeCriticNotes(run.projectId, notes);
  }

  private mergeCriticNotes(projectId: string, notes: string[]): void {
    if (notes.length === 0) {
      return;
    }

    const context = this.state.projectContexts.find((entry) => entry.projectId === projectId);
    if (!context) {
      return;
    }

    context.criticNotes = appendManyUnique(context.criticNotes || [], notes, 24);
    context.updatedAt = nowIso();
  }

  private async generateRunSummary(
    run: Run,
    provider: ProviderProfile | undefined,
    model: string | undefined,
    workspacePath: string,
    diff: string,
    qaResults: QualityCommandResult[]
  ): Promise<RunSummaryRecord> {
    const existing = this.state.runSummaries.find((summary) => summary.runId === run.id);
    const timestamp = nowIso();
    const trace = this.ensureExecutionTrace(run);
    const effectiveGoal = this.getEffectiveRunGoal(run);
    const fallback = buildFallbackRunSummary(run, trace, qaResults);

    if (!provider || !model) {
      return {
        id: existing?.id || createId("run_summary"),
        runId: run.id,
        projectId: run.projectId,
        ...fallback,
        createdAt: existing?.createdAt || timestamp,
        updatedAt: timestamp
      };
    }

    try {
      const payload = await this.providers.generateJson<RunSummaryPayload>(
        provider,
        model,
        RUN_SUMMARY_PROMPT,
        JSON.stringify({
          goal: effectiveGoal,
          workspacePath,
          taskPlan: this.findArtifactContent(run.id, "Task Plan"),
          executionTrace: trace,
          diff: diff.slice(0, 16_000),
          qaResults: qaResults.map((entry) => ({
            command: entry.command,
            success: entry.result.success,
            summary: entry.analysis.summary,
            actionableInsights: entry.analysis.actionableInsights
          })),
          projectContext: this.state.projectContexts.find((context) => context.projectId === run.projectId) || null
        })
      );
      const normalized = normalizeRunSummaryPayload(payload, fallback);
      return {
        id: existing?.id || createId("run_summary"),
        runId: run.id,
        projectId: run.projectId,
        ...normalized,
        createdAt: existing?.createdAt || timestamp,
        updatedAt: timestamp
      };
    } catch {
      return {
        id: existing?.id || createId("run_summary"),
        runId: run.id,
        projectId: run.projectId,
        ...fallback,
        createdAt: existing?.createdAt || timestamp,
        updatedAt: timestamp
      };
    }
  }

  private upsertRunSummary(summary: RunSummaryRecord): void {
    this.state.runSummaries = [
      summary,
      ...this.state.runSummaries.filter((entry) => entry.runId !== summary.runId)
    ].slice(0, 400);
  }

  private storeHistoricalKnowledge(run: Run, summary: RunSummaryRecord): void {
    const trace = this.ensureExecutionTrace(run);
    const timestamp = nowIso();
    const existing = this.state.historicalKnowledge.find((entry) => entry.sourceRunId === run.id);
    const entry: HistoricalKnowledgeEntry = {
      id: existing?.id || createId("knowledge"),
      projectId: run.projectId,
      sourceRunId: run.id,
      goal: run.goal,
      summary: summary.overview,
      triggers: extractGoalTerms(run.goal).slice(0, 12),
      solutionPatterns: [...summary.whatBuilt, ...summary.howItWorks].slice(0, 12),
      changedFiles: trace.changedFiles.slice(-20),
      successfulCommands: trace.commands.filter((command) => command.success).map((command) => command.command).slice(-12),
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp
    };

    this.state.historicalKnowledge = [
      entry,
      ...this.state.historicalKnowledge.filter((knowledge) => knowledge.sourceRunId !== run.id)
    ].slice(0, 400);
  }

  private async assessAutonomousContinuation(
    run: Run,
    provider: ProviderProfile | undefined,
    model: string | undefined,
    planning: PlanningPayload,
    summary: RunSummaryRecord,
    diff: string
  ): Promise<AutonomyDecisionPayload> {
    const fallback = buildFallbackAutonomyDecision(run, planning, summary);
    const effectiveGoal = this.getEffectiveRunGoal(run);

    if (!provider || !model || run.iterationCount >= run.maxIterations) {
      return fallback;
    }

    try {
      const payload = await this.providers.generateJson<AutonomyDecisionPayload>(
        provider,
        model,
        AUTONOMY_CHECK_PROMPT,
        JSON.stringify({
          goal: effectiveGoal,
          iterationCount: run.iterationCount,
          maxIterations: run.maxIterations,
          taskPlan: planning,
          executionTrace: this.ensureExecutionTrace(run),
          runSummary: summary,
          diff: diff.slice(0, 12_000)
        })
      );
      return normalizeAutonomyDecisionPayload(payload, fallback);
    } catch {
      return fallback;
    }
  }

  private async syncRunWorkspaceToProject(
    run: Run
  ): Promise<{ mode: "direct" | "worktree"; syncedFiles: string[]; deletedFiles: string[] } | null> {
    void run;
    return null;
  }

  private async releaseRunLease(run: Run): Promise<void> {
    void run;
  }

  private async captureRollbackSnapshot(run: Run, workspacePath: string, files: string[]): Promise<void> {
    if (files.length === 0) {
      return;
    }

    const timestamp = nowIso();
    const existing = this.state.rollbackSnapshots.find((snapshot) => snapshot.runId === run.id);
    const snapshot: RollbackSnapshot = existing || {
      id: createId("rollback"),
      runId: run.id,
      projectId: run.projectId,
      workspacePath,
      files: [],
      createdAt: timestamp,
      updatedAt: timestamp
    };
    const knownPaths = new Set(snapshot.files.map((file) => file.path));

    for (const relativePath of files) {
      if (knownPaths.has(relativePath)) {
        continue;
      }

      const existingContent = await this.workspace.readWorkspaceFileIfExists(workspacePath, relativePath);
      snapshot.files.push({
        path: relativePath,
        existed: existingContent !== null,
        content: existingContent
      });
      knownPaths.add(relativePath);
    }

    snapshot.updatedAt = timestamp;
    this.state.rollbackSnapshots = [
      snapshot,
      ...this.state.rollbackSnapshots.filter((entry) => entry.runId !== run.id)
    ].slice(0, 120);
    this.attachArtifact(
      run.id,
      "note",
      "Rollback Snapshot",
      JSON.stringify(
        {
          workspacePath,
          files: snapshot.files.map((file) => ({ path: file.path, existed: file.existed }))
        },
        null,
        2
      )
    );
  }

  private async runContinuousQa(
    run: Run,
    workspacePath: string,
    stopOnFailure = true
  ): Promise<QualityCommandResult[]> {
    const commands = await this.workspace.detectQualityCommands(workspacePath);
    const results: QualityCommandResult[] = [];

    if (commands.length === 0) {
      this.attachArtifact(
        run.id,
        "note",
        "Continuous QA",
        "No package or test/build commands were detected for this workspace."
      );
      this.pushDetailedEvent(run.id, "qa", "status", "Continuous QA found no runnable test or build commands.", [
        "The run can still complete, but validation relied on file generation and diff inspection."
      ]);
      return results;
    }

    for (const qaCommand of commands) {
      const unsafeReason = getUnsafeCommandReason(qaCommand.command);
      if (unsafeReason) {
        this.attachArtifact(
          run.id,
          "note",
          `QA Skipped: ${qaCommand.command}`,
          `Skipped because it violates the command safety policy: ${unsafeReason}`
        );
        continue;
      }

      this.pushDetailedEvent(run.id, "qa", "status", `Running QA: ${qaCommand.command}`, [
        qaCommand.reason
      ]);
      const result = await this.commands.run(qaCommand.command, workspacePath, 3 * 60 * 1000);
      const analysis = analyzeCommandResult(result);
      this.recordTraceCommand(run, result, analysis);
      results.push({
        command: qaCommand.command,
        reason: qaCommand.reason,
        result,
        analysis
      });
      this.attachArtifact(
        run.id,
        "log",
        `QA: ${qaCommand.command}`,
        formatCommandArtifact(qaCommand.reason, result, analysis)
      );

      if (!result.success) {
        this.pushDetailedEvent(run.id, "qa", "log", `QA failed: ${qaCommand.command}`, [
          analysis.summary
        ]);
        if (stopOnFailure) {
          break;
        }
        continue;
      }

      this.pushDetailedEvent(run.id, "qa", "decision", `QA passed: ${qaCommand.command}`, [
        analysis.summary
      ]);
    }

    this.attachArtifact(
      run.id,
      "note",
      "Continuous QA",
      JSON.stringify(
        results.map((entry) => ({
          command: entry.command,
          success: entry.result.success,
          exitCode: entry.result.code,
          summary: entry.analysis.summary,
          actionableInsights: entry.analysis.actionableInsights
        })),
        null,
        2
      )
    );

    return results;
  }

  private async trySelfHealCommand(
    run: Run,
    failedCommand: ExecutionCommandPayload,
    result: CommandResult,
    analysis: CommandAnalysis
  ): Promise<boolean> {
    const toolingBlocker = this.getToolingBlocker(run.id, failedCommand.command, analysis);
    if (toolingBlocker) {
      this.attachArtifact(run.id, "note", "Tooling Blocker", toolingBlocker);
      this.pushDetailedEvent(run.id, "worker", "log", "Self-healing stopped because a required tool is unavailable.", [
        toolingBlocker
      ]);
      return false;
    }

    const existingAttempts = this.state.artifacts.filter(
      (artifact) => artifact.runId === run.id && artifact.label.startsWith("Self-Healing Attempt")
    ).length;

    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;
    if (!provider || !model) {
      return false;
    }

    const attempt = existingAttempts + 1;
    const workspacePath = this.getWorkspacePathForRun(run);
    this.pushDetailedEvent(run.id, "worker", "status", `Diagnosing the failure and preparing self-heal attempt ${attempt}.`, [
      `Command: ${failedCommand.command}`,
      analysis.summary
    ]);

    try {
      const contextBundle = await this.refreshProjectContext(run.projectId, `self-heal-${attempt}`, workspacePath);
      const contextInjection = this.buildContextInjection(run, contextBundle);
      const planning = this.readStructuredArtifact<PlanningPayload>(
        run.id,
        "Task Plan",
        normalizePlanningPayload
      );
      const workspaceContext = await this.buildTaskWorkspaceContext(
        run,
        workspacePath,
        contextBundle,
        planning,
        {
          reason: `Self-heal failed command ${failedCommand.command}.`,
          focusTasks: [failedCommand.reason, analysis.summary],
          source: "adaptive"
        }
      );
      const rawBlueprint = await this.providers.generateJson<ExecutionBlueprintPayload>(
        provider,
        model,
        SELF_HEAL_PROMPT,
        buildLlmPrompt([
          ["Goal", this.getEffectiveRunGoal(run)],
          ["Failed Command", failedCommand],
          ["Command Result", {
            exitCode: result.code,
            output: result.combined.slice(0, 6000)
          }],
          ["Analysis", analysis],
          ["Project Brief", contextInjection],
          ["Workspace Context", workspaceContext.slice(0, 10_000)]
        ])
      );
      const blueprint = this.validateExecutionBlueprint(
        run.id,
        workspacePath,
        normalizeExecutionBlueprint(rawBlueprint)
      );

      const generatedFiles = await this.generateExecutionFiles(
        run,
        provider,
        model,
        workspacePath,
        workspaceContext,
        contextInjection,
        blueprint.files.slice(0, 6)
      );

      if (generatedFiles.length > 0) {
        const writePreview = await this.workspace.buildWritePreview(workspacePath, generatedFiles);
        this.attachArtifact(run.id, "diff", `Self-Healing Diff ${attempt}`, writePreview);
      }

      const retryCommands =
        blueprint.commands.length > 0
          ? blueprint.commands
          : [
            {
              command: failedCommand.command,
              reason: `Retry after self-healing attempt ${attempt}.`
            }
          ];
      const sanitizedCommands = sanitizeExecutionCommands(retryCommands, generatedFiles);
      const repairActions: QueuedAction[] = [
        ...(generatedFiles.length > 0
          ? [
            {
              kind: "write-batch" as const,
              files: generatedFiles
            }
          ]
          : []),
        ...sanitizedCommands.commands.map<QueuedAction>((command) => ({
          kind: "shell",
          command: command.command,
          reason: command.reason
        }))
      ];

      if (repairActions.length === 0) {
        return false;
      }

      const repairSignature = JSON.stringify({
        files: generatedFiles.map((file) => file.path).sort(),
        commands: sanitizedCommands.commands.map((command) => command.command).sort()
      });
      if (this.hasRepeatedSelfHealSignature(run.id, repairSignature)) {
        this.attachArtifact(
          run.id,
          "note",
          `Self-Healing Stalled ${attempt}`,
          "The repair plan repeated the same file/command actions, so automatic retries stopped to avoid a loop."
        );
        return false;
      }

      this.attachArtifact(
        run.id,
        "plan",
        `Self-Healing Attempt ${attempt}`,
        JSON.stringify(
          {
            failedCommand: failedCommand.command,
            analysis,
            blueprint,
            repairSignature
          },
          null,
          2
        )
      );

      const nextQueue = [...this.getExecutionQueue(run.id), ...repairActions];
      this.attachArtifact(run.id, "plan", "Execution Queue", JSON.stringify(nextQueue, null, 2));
      this.pushDetailedEvent(run.id, "worker", "decision", `Queued self-healing attempt ${attempt}.`, [
        blueprint.summary || "Repair actions were appended to the execution queue.",
        generatedFiles.length > 0 ? `Files: ${compactList(generatedFiles.map((file) => file.path), 4)}` : null,
        sanitizedCommands.commands.length > 0 ? `Retry commands: ${compactList(sanitizedCommands.commands.map((command) => command.command), 2)}` : null
      ]);
      run.status = "waiting_approval";
      run.updatedAt = nowIso();
      return true;
    } catch (error) {
      this.attachArtifact(
        run.id,
        "log",
        `Self-Healing Failed ${attempt}`,
        error instanceof Error ? error.message : "Unknown self-healing error."
      );
      return false;
    }
  }

  private validateExecutionBlueprint(
    runId: string,
    workspacePath: string,
    blueprint: ExecutionBlueprintPayload
  ): ExecutionBlueprintPayload {
    const skippedFiles: string[] = [];
    const safeFiles = blueprint.files.filter((file) => {
      try {
        file.path = this.workspace.validateRelativePath(workspacePath, file.path);
        return true;
      } catch (error) {
        skippedFiles.push(
          `${file.path}: ${error instanceof Error ? error.message : "invalid workspace path"}`
        );
        return false;
      }
    });

    const skippedCommands: string[] = [];
    const safeCommands = blueprint.commands.filter((command) => {
      const unsafeReason = getUnsafeCommandReason(command.command);
      if (unsafeReason) {
        skippedCommands.push(`${command.command}: ${unsafeReason}`);
        return false;
      }
      return true;
    });

    if (skippedFiles.length > 0 || skippedCommands.length > 0) {
      this.attachArtifact(
        runId,
        "note",
        "Validation Skips",
        [
          skippedFiles.length > 0 ? "Files:" : "",
          ...skippedFiles.map((entry) => `- ${entry}`),
          skippedCommands.length > 0 ? "" : "",
          skippedCommands.length > 0 ? "Commands:" : "",
          ...skippedCommands.map((entry) => `- ${entry}`)
        ]
          .filter(Boolean)
          .join("\n")
      );
    }

    return {
      ...blueprint,
      files: safeFiles,
      commands: safeCommands
    };
  }

  private enforceSingleThreadPerProject(): boolean {
    let dirty = false;
    const validProjectIds = new Set(this.state.projects.map((project) => project.id));

    const orphanThreadIds = new Set(
      this.state.threads.filter((thread) => !validProjectIds.has(thread.projectId)).map((thread) => thread.id)
    );
    if (orphanThreadIds.size > 0) {
      this.state.threads = this.state.threads.filter((thread) => !orphanThreadIds.has(thread.id));
      dirty = true;
    }

    for (const project of this.state.projects) {
      const projectThreads = this.state.threads
        .filter((thread) => thread.projectId === project.id)
        .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));

      let primaryThread = projectThreads[0];

      if (!primaryThread) {
        primaryThread = this.createPrimaryThreadForProject(project, project.name, nowIso());
        this.state.threads.unshift(primaryThread);
        dirty = true;
      }

      if (!primaryThread.title.trim()) {
        primaryThread.title = project.name;
        dirty = true;
      }

      const latestRun = this.state.runs
        .filter((run) => run.projectId === project.id)
        .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];

      if (latestRun && primaryThread.lastRunId !== latestRun.id) {
        primaryThread.lastRunId = latestRun.id;
        dirty = true;
      }

      const duplicateIds = projectThreads.slice(1).map((thread) => thread.id);
      if (duplicateIds.length > 0) {
        for (const run of this.state.runs) {
          if (run.projectId === project.id && duplicateIds.includes(run.threadId)) {
            run.threadId = primaryThread.id;
          }
        }

        this.state.threads = this.state.threads.filter((thread) => !duplicateIds.includes(thread.id));
        dirty = true;
      }
    }

    // Fix localhost and port issues in provider endpoints
    for (const provider of this.state.providers) {
      const original = provider.endpoint;

      // Convert localhost to 127.0.0.1
      if (provider.endpoint.includes("localhost")) {
        provider.endpoint = provider.endpoint.replace("localhost", "127.0.0.1");
      }

      // Force local llama provider to 8123 if it's pointing to 8080 or 1234 (common defaults)
      if (provider.id === "provider_local_llama" || provider.label.toLowerCase().includes("local") || provider.endpoint.includes("127.0.0.1")) {
        if (provider.endpoint.includes(":8080") || provider.endpoint.includes(":1234") || provider.endpoint.includes(":11434")) {
          provider.endpoint = provider.endpoint.replace(/:[0-9]+/, ":8123");
        }
      }

      if (provider.endpoint !== original) {
        dirty = true;
      }
    }

    return dirty;
  }

  private pruneOrphanIntelligenceState(): boolean {
    let dirty = false;
    const validProjectIds = new Set(this.state.projects.map((project) => project.id));
    const validThreadIds = new Set(this.state.threads.map((thread) => thread.id));
    const validRunIds = new Set(this.state.runs.map((run) => run.id));

    const nextProjectContexts = this.state.projectContexts.filter((context) => validProjectIds.has(context.projectId));
    const nextFileInsights = this.state.fileInsights.filter((insight) => validProjectIds.has(insight.projectId));
    const nextContextUpdates = this.state.contextUpdates.filter((update) => validProjectIds.has(update.projectId));
    const nextExecutionTraces = this.state.executionTraces.filter(
      (trace) => validProjectIds.has(trace.projectId) && validRunIds.has(trace.runId)
    );
    const nextThreadMemories = this.state.threadMemories.filter(
      (memory) => validProjectIds.has(memory.projectId) && validThreadIds.has(memory.threadId)
    );
    const nextRunSummaries = this.state.runSummaries.filter(
      (summary) => validProjectIds.has(summary.projectId) && validRunIds.has(summary.runId)
    );
    const nextHistoricalKnowledge = this.state.historicalKnowledge.filter(
      (entry) => validProjectIds.has(entry.projectId) && validRunIds.has(entry.sourceRunId)
    );
    const nextRollbackSnapshots = this.state.rollbackSnapshots.filter(
      (snapshot) => validProjectIds.has(snapshot.projectId) && validRunIds.has(snapshot.runId)
    );

    if (nextProjectContexts.length !== this.state.projectContexts.length) {
      this.state.projectContexts = nextProjectContexts;
      dirty = true;
    }

    if (nextFileInsights.length !== this.state.fileInsights.length) {
      this.state.fileInsights = nextFileInsights;
      dirty = true;
    }

    if (nextContextUpdates.length !== this.state.contextUpdates.length) {
      this.state.contextUpdates = nextContextUpdates;
      dirty = true;
    }

    if (nextExecutionTraces.length !== this.state.executionTraces.length) {
      this.state.executionTraces = nextExecutionTraces;
      dirty = true;
    }

    if (nextThreadMemories.length !== this.state.threadMemories.length) {
      this.state.threadMemories = nextThreadMemories;
      dirty = true;
    }

    if (nextRunSummaries.length !== this.state.runSummaries.length) {
      this.state.runSummaries = nextRunSummaries;
      dirty = true;
    }

    if (nextHistoricalKnowledge.length !== this.state.historicalKnowledge.length) {
      this.state.historicalKnowledge = nextHistoricalKnowledge;
      dirty = true;
    }

    if (nextRollbackSnapshots.length !== this.state.rollbackSnapshots.length) {
      this.state.rollbackSnapshots = nextRollbackSnapshots;
      dirty = true;
    }

    return dirty;
  }

  private getPrimaryThreadForProject(projectId: string): Thread | undefined {
    return this.state.threads
      .filter((thread) => thread.projectId === projectId)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  }

  private createPrimaryThreadForProject(project: Project, title: string, timestamp: string): Thread {
    return {
      id: createId("thread"),
      projectId: project.id,
      title: title.trim() || project.name,
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }

  private rehomeProjectRunsToThread(projectId: string, threadId: string): void {
    for (const run of this.state.runs) {
      if (run.projectId === projectId) {
        run.threadId = threadId;
      }
    }
  }

  private removeDuplicateThreadsForProject(projectId: string, primaryThreadId: string): void {
    this.state.threads = this.state.threads.filter(
      (thread) => thread.projectId !== projectId || thread.id === primaryThreadId
    );
  }

  private requireProject(projectId: string): Project {
    const project = this.state.projects.find((entry) => entry.id === projectId);
    if (!project) {
      throw new Error("Project not found.");
    }
    return project;
  }

  private requireThread(threadId: string): Thread {
    const thread = this.state.threads.find((entry) => entry.id === threadId);
    if (!thread) {
      throw new Error("Thread not found.");
    }
    return thread;
  }

  private requireRun(runId: string): Run {
    const run = this.state.runs.find((entry) => entry.id === runId);
    if (!run) {
      throw new Error("Run not found.");
    }
    return run;
  }

  private requireProvider(providerId: string): ProviderProfile {
    const provider = this.state.providers.find((entry) => entry.id === providerId);
    if (!provider) {
      throw new Error("Provider not found.");
    }
    return provider;
  }

  private resolveProvider(providerId?: string): ProviderProfile | undefined {
    const resolvedId = providerId || this.state.settings.defaultProviderId;
    return resolvedId ? this.state.providers.find((entry) => entry.id === resolvedId) : undefined;
  }

  // Terminal session management
  startTerminalSession(command: string, cwd: string, shell?: "default" | "powershell" | "bash", timeoutMs?: number) {
    if (!this.terminalManager) return { success: false, error: "Terminal not available" };
    const session = this.terminalManager.start({ command, cwd, shell, timeoutMs: timeoutMs || 300000 });
    return { success: true, session };
  }

  writeTerminalInput(sessionId: string, input: string) {
    if (!this.terminalManager) return false;
    return this.terminalManager.write(sessionId, input);
  }

  stopTerminalSession(sessionId: string) {
    if (!this.terminalManager) return false;
    return this.terminalManager.stop(sessionId);
  }

  getTerminalOutput(sessionId: string) {
    if (!this.terminalManager) return null;
    return this.terminalManager.getOutput(sessionId);
  }

  listTerminals() {
    if (!this.terminalManager) return [];
    return this.terminalManager.listSessions();
  }

  // Browser service
  navigateBrowser(url: string) {
    if (!this.browserService) return { success: false, error: "Browser not available" };
    return this.browserService.navigate(url);
  }

  evaluateBrowser(expression: string) {
    if (!this.browserService) return { success: false, error: "Browser not available" };
    return this.browserService.evaluate(expression);
  }

  browserScreenshot() {
    if (!this.browserService) return { success: false, error: "Browser not available" };
    return this.browserService.screenshot();
  }

  getBrowserPage() {
    if (!this.browserService) return null;
    const page = this.browserService.getPage();
    if (!page) return null;
    return { url: page.url, title: page.title, content: page.content };
  }

  clearBrowser() {
    if (!this.browserService) return;
    this.browserService.clear();
  }

  private async persist(): Promise<void> {
    await this.store.save(this.state);
    this.emit("snapshot", this.getSnapshot());
  }

  // #7: Retry with exponential backoff and provider failover
  private async withRetry<T>(
    provider: ProviderProfile,
    model: string,
    fn: (p: ProviderProfile, m: string) => Promise<T>,
    runId: string
  ): Promise<T> {
    const maxAttempts = 3;
    try {
      return await fn(provider, model);
    } catch (error) {
      if (!isRetryableError(error)) throw error;
      let lastError = error instanceof Error ? error : new Error(String(error));
      for (let attempt = 1; attempt < maxAttempts; attempt++) {
        this.pushEvent(runId, "system", "log", `Provider error (retryable), attempt ${attempt}/${maxAttempts}: ${lastError.message}`);
        await new Promise(r => setTimeout(r, computeBackoffMs(attempt)));
        try {
          return await fn(provider, model);
        } catch (e) {
          lastError = e instanceof Error ? e : new Error(String(e));
        }
      }
      throw lastError;
    }
  }

  // #3: Context cache
  private getCachedContext(projectId: string): ProjectContextBundle | null {
    const entry = this.contextCache.get(projectId);
    if (!entry || Date.now() - entry.injectedAt > entry.ttlMs) {
      entry && this.contextCache.delete(projectId);
      return null;
    }
    return entry.contextBundle;
  }

  private cacheContext(projectId: string, bundle: ProjectContextBundle): void {
    this.contextCache.set(projectId, {
      fingerprint: bundle.context.fileFingerprint,
      contextBundle: bundle,
      injectedAt: Date.now(),
      ttlMs: this.CONTEXT_CACHE_TTL_MS
    });
  }

  // #12: Metrics tracking
  private recordProviderCall(runId: string, stage: string, durationMs: number, estimatedTokens: number, inputTokens: number, outputTokens: number): void {
    const run = this.state.runs.find(r => r.id === runId);
    if (!run || !run.metrics) return;
    run.metrics.providerCalls += 1;
    run.metrics.totalTokens += estimatedTokens;
    run.metrics.inputTokens += inputTokens;
    run.metrics.outputTokens += outputTokens;
    run.metrics.estimatedCost += (inputTokens / 1_000_000) * 0.001 + (outputTokens / 1_000_000) * 0.003;
    run.metrics.stageDurations.push({ stage, durationMs });
    run.tokensUsed += estimatedTokens;
  }

  // #6: Token budget check
  private checkTokenBudget(run: Run): boolean {
    const budget = run.tokenBudget || 1_000_000;
    return run.tokensUsed < budget * 0.95;
  }

  // #4: Smart model selection
  private selectModelForTask(task: string): { model: string; provider: ProviderProfile } | null {
    const providers = this.state.providers.filter(p => p.enabled);
    if (providers.length === 0 || !this.smartRouter) return null;
    const availableModels: ModelProfile[] = providers.map((p) => ({
      id: p.id, name: p.label, endpoint: p.endpoint, apiKeyRef: p.apiKeyRef,
      capabilities: { streaming: p.capabilities.streaming, toolCalls: p.capabilities.toolCalls,
        jsonMode: p.capabilities.jsonMode, vision: p.capabilities.vision,
        costPer1M: { prompt: 0, completion: 0 }, maxTokens: 128000 },
      category: this._inferCategory(p)
    }));
    const selected = this.smartRouter.selectModelForTask(task, availableModels);
    const provider = this.state.providers.find(p => p.id === selected.id && p.enabled);
    if (!provider) return null;
    return { model: provider.defaultModel, provider };
  }
}

function createFileInsight({
  content,
  contentHash,
  existingId,
  mtimeMs,
  path: relativePath,
  projectId,
  size,
  updatedAt
}: {
  existingId?: string;
  projectId: string;
  path: string;
  size: number;
  mtimeMs: number;
  contentHash: string;
  content: string;
  updatedAt: string;
}): FileInsight {
  const language = detectLanguage(relativePath);
  const role = classifyFileRole(relativePath, content);
  const imports = extractImports(relativePath, content);
  const exports = extractExports(relativePath, content);
  const isEntryPoint = role === "entry" || hasEntryPointMarker(relativePath, content);
  const isCoreModule = role === "core";

  return {
    id: existingId || createId("file_insight"),
    projectId,
    path: relativePath,
    purpose: describeFilePurpose(relativePath, role, language, content),
    role,
    language,
    imports,
    exports,
    relatedFiles: [],
    isEntryPoint,
    isCoreModule,
    size,
    mtimeMs,
    contentHash,
    updatedAt
  };
}

function enrichFileRelationships(insights: FileInsight[]): void {
  const allPaths = new Set(insights.map((insight) => insight.path));
  const inboundCounts = new Map<string, number>();

  for (const insight of insights) {
    insight.relatedFiles = resolveRelatedFiles(insight.path, insight.imports, allPaths).slice(0, 24);
    for (const relatedFile of insight.relatedFiles) {
      inboundCounts.set(relatedFile, (inboundCounts.get(relatedFile) || 0) + 1);
    }
  }

  for (const insight of insights) {
    const inboundCount = inboundCounts.get(insight.path) || 0;
    if (inboundCount >= 2 && canPromoteToCore(insight.role)) {
      insight.isCoreModule = true;
      if (!insight.isEntryPoint) {
        insight.role = "core";
      }
    }
  }
}

function resolveRelatedFiles(sourcePath: string, imports: string[], allPaths: Set<string>): string[] {
  const related = new Set<string>();

  for (const imported of imports) {
    if (!imported.startsWith(".")) {
      continue;
    }

    const joined = normalizeRelativePath(path.posix.join(path.posix.dirname(sourcePath), imported));
    const candidates = [
      joined,
      `${joined}.ts`,
      `${joined}.tsx`,
      `${joined}.js`,
      `${joined}.jsx`,
      `${joined}.json`,
      `${joined}.css`,
      `${joined}.py`,
      `${joined}/index.ts`,
      `${joined}/index.tsx`,
      `${joined}/index.js`,
      `${joined}/index.jsx`
    ];

    for (const candidate of candidates) {
      if (allPaths.has(candidate) && candidate !== sourcePath) {
        related.add(candidate);
        break;
      }
    }
  }

  return Array.from(related);
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "svg", "ico", "webp", "woff2", "ttf", "mp3", "mp4", "wav", "bmp", "heic", "webm", "pdf", "exe", "dll", "so", "dylib", "zip", "tar", "gz", "rar", "7z", "dmg", "pkg"]);

function isBinaryFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() || "";
  return IMAGE_EXTENSIONS.has(ext);
}

function isCompleteFileContent(filePath: string, content: string, existingContent: string | null | undefined): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;

  const ext = filePath.split(".").pop()?.toLowerCase() || "";

  // For code files, check structural completeness
  if (["ts", "tsx", "js", "jsx", "py", "go", "rs", "java", "kt", "rb", "php", "cs", "swift", "cpp", "c", "h"].includes(ext)) {
    // Reject if content ends with common truncation markers
    const truncationMarkers = ["// ...", "/* ...", "...", "TODO(", "FIXME(", "placeholder", "stubb", "stub_", "HACK:", "XXX:"];
    const lastChars = trimmed.slice(-50);
    for (const marker of truncationMarkers) {
      if (lastChars.includes(marker)) return false;
    }

    // Check balanced braces for code files
    const codeContent = trimmed.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const braceCount = (codeContent.match(/{/g) || []).length - (codeContent.match(/}/g) || []).length;
    const parenCount = (codeContent.match(/\(/g) || []).length - (codeContent.match(/\)/g) || []).length;
    const bracketCount = (codeContent.match(/\[/g) || []).length - (codeContent.match(/\]/g) || []).length;

    if (Math.abs(braceCount) > 3 || Math.abs(parenCount) > 3 || Math.abs(bracketCount) > 3) {
      return false;
    }

    // Minimum size thresholds by language
    const minSizes: Record<string, number> = { ts: 50, tsx: 50, js: 30, jsx: 30, py: 20, go: 30, rs: 30 };
    const minSize = minSizes[ext] || 10;
    if (trimmed.length < minSize && !existingContent) return false;

    // For Python, check for proper indentation and structure
    if (ext === "py") {
      const lines = trimmed.split("\n");
      if (lines.length > 2 && lines.some(l => l.match(/^\s*class\s+\w+$/))) return true; // Has class def
      if (lines.some(l => l.match(/^\s*def\s+\w+/))) return true; // Has function def
    }

    // For JSON files, check balanced braces
    if (ext === "json") {
      const braceCount2 = (trimmed.match(/{/g) || []).length - (trimmed.match(/}/g) || []).length;
      const bracketCount2 = (trimmed.match(/\[/g) || []).length - (trimmed.match(/\]/g) || []).length;
      if (braceCount2 !== 0 || bracketCount2 !== 0) return false;
    }
  }

  // For markup files
  if (["html", "htm", "xml"].includes(ext)) {
    const openTags = trimmed.match(/<[^/!][^>]*>/g) || [];
    const closeTags = trimmed.match(/<\/[^>]+>/g) || [];
    if (openTags.length > 0 && Math.abs(openTags.length - closeTags.length) > 2) return false;
  }

  return true;
}

async function readFirstWorkspaceFile(
  workspace: WorkspaceService,
  workspacePath: string,
  candidates: string[]
): Promise<string | null> {
  for (const candidate of candidates) {
    if (isBinaryFile(candidate)) continue;
    const content = await workspace.readWorkspaceFileIfExists(workspacePath, candidate);
    if (content) {
      return content;
    }
  }

  return null;
}

function deriveProjectSummary(
  project: Project,
  insights: FileInsight[],
  readme: string | null,
  latestGoal?: string
): string {
  const heading = extractReadmeHeading(readme);
  const languages = appendManyUnique([], insights.map((insight) => insight.language).filter(Boolean), 5);
  const coreFiles = insights.filter((insight) => insight.isCoreModule || insight.isEntryPoint).length;
  const subject = heading || latestGoal || `${project.name} workspace`;
  return `${project.name}: ${subject}. Indexed ${insights.length} files, including ${coreFiles} entry/core files${languages.length > 0 ? ` across ${languages.join(", ")}` : ""
    }.`;
}

function deriveProjectPurpose(project: Project, readme: string | null, latestGoal?: string): string {
  const paragraph = extractReadmeParagraph(readme);
  if (paragraph) {
    return paragraph;
  }

  if (latestGoal) {
    return `Current development purpose inferred from recent goal: ${latestGoal}`;
  }

  return `Software project workspace for ${project.name}.`;
}

function deriveTechStack(files: string[], packageJson: string | null, insights: FileInsight[]): string[] {
  const stack: string[] = [];
  const add = (value: string) => {
    if (!stack.includes(value)) {
      stack.push(value);
    }
  };

  if (files.some((file) => file === "package.json")) {
    add("Node.js");
  }

  if (files.some((file) => file.endsWith(".ts") || file.endsWith(".tsx") || file === "tsconfig.json")) {
    add("TypeScript");
  }

  if (files.some((file) => file.endsWith(".py") || file === "pyproject.toml" || file === "requirements.txt")) {
    add("Python");
  }

  if (files.some((file) => file === "Cargo.toml" || file.endsWith(".rs"))) {
    add("Rust");
  }

  if (files.some((file) => file === "go.mod" || file.endsWith(".go"))) {
    add("Go");
  }

  if (packageJson) {
    try {
      const parsed = JSON.parse(packageJson) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = new Set([
        ...Object.keys(parsed.dependencies || {}),
        ...Object.keys(parsed.devDependencies || {})
      ]);
      if (deps.has("react")) add("React");
      if (deps.has("vue")) add("Vue");
      if (deps.has("svelte")) add("Svelte");
      if (deps.has("vite")) add("Vite");
      if (deps.has("electron")) add("Electron");
      if (deps.has("express")) add("Express");
      if (deps.has("next")) add("Next.js");
      if (deps.has("typescript")) add("TypeScript");
    } catch {
      // Leave stack inference to filenames when package.json is malformed.
    }
  }

  for (const insight of insights) {
    if (insight.language === "HTML") add("HTML");
    if (insight.language === "CSS") add("CSS");
  }

  return stack.slice(0, 16);
}

function selectKeyFiles(insights: FileInsight[]): string[] {
  return [...insights]
    .sort((left, right) => scoreKeyFile(right) - scoreKeyFile(left) || left.path.localeCompare(right.path))
    .slice(0, 24)
    .map((insight) => insight.path);
}

function scoreKeyFile(insight: FileInsight): number {
  let score = 0;
  if (insight.isEntryPoint) score += 100;
  if (insight.isCoreModule) score += 80;
  if (insight.role === "config") score += 60;
  if (insight.role === "docs") score += 35;
  if (insight.path === "package.json") score += 50;
  if (insight.path.includes("/")) score += 5;
  return score;
}

function classifyFileRole(relativePath: string, content: string): FileInsight["role"] {
  const normalized = relativePath.toLowerCase();
  const basename = path.posix.basename(normalized);

  if (/readme|changelog|license|docs\//.test(normalized) || normalized.endsWith(".md")) {
    return "docs";
  }

  if (
    basename === "package.json" ||
    basename === "tsconfig.json" ||
    basename.startsWith("vite.config") ||
    basename.startsWith("webpack.config") ||
    basename.startsWith("eslint.config") ||
    basename.startsWith("tailwind.config") ||
    basename === "pyproject.toml" ||
    basename === "requirements.txt" ||
    basename === "cargo.toml" ||
    basename === "go.mod" ||
    basename === "dockerfile"
  ) {
    return "config";
  }

  if (/(\btests?\b|__tests__|\.test\.|\.spec\.)/.test(normalized)) {
    return "test";
  }

  if (/\.(png|jpg|jpeg|gif|svg|ico|webp|woff2?|ttf|mp3|mp4|wav)$/.test(normalized)) {
    return "asset";
  }

  if (
    /(^|\/)(main|index|app|server|cli)\.(ts|tsx|js|jsx|py|go|rs)$/.test(normalized) ||
    basename === "index.html" ||
    hasEntryPointMarker(relativePath, content)
  ) {
    return "entry";
  }

  if (/^(src|app|packages|lib|core|services|components)\//.test(normalized)) {
    return "core";
  }

  return "support";
}

function describeFilePurpose(
  relativePath: string,
  role: FileInsight["role"],
  language: string,
  content: string
): string {
  const basename = path.posix.basename(relativePath);
  const exported = extractExports(relativePath, content).slice(0, 3);
  const exportSuffix = exported.length > 0 ? ` Exposes ${exported.join(", ")}.` : "";

  if (role === "entry") {
    return `${basename} starts or renders part of the application.${exportSuffix}`;
  }

  if (role === "core") {
    return `${basename} contains core ${language || "project"} implementation logic.${exportSuffix}`;
  }

  if (role === "config") {
    return `${basename} configures tooling, dependencies, or runtime behavior.`;
  }

  if (role === "test") {
    return `${basename} validates project behavior.`;
  }

  if (role === "docs") {
    return `${basename} documents project purpose, usage, or decisions.`;
  }

  if (role === "asset") {
    return `${basename} is a static asset used by the application.`;
  }

  return `${basename} supports the project.${exportSuffix}`;
}

function detectLanguage(relativePath: string): string {
  const extension = path.posix.extname(relativePath).toLowerCase();
  const languageByExtension: Record<string, string> = {
    ".ts": "TypeScript",
    ".tsx": "TypeScript React",
    ".js": "JavaScript",
    ".jsx": "JavaScript React",
    ".json": "JSON",
    ".py": "Python",
    ".go": "Go",
    ".rs": "Rust",
    ".java": "Java",
    ".kt": "Kotlin",
    ".rb": "Ruby",
    ".php": "PHP",
    ".cs": "C#",
    ".swift": "Swift",
    ".html": "HTML",
    ".css": "CSS",
    ".scss": "SCSS",
    ".md": "Markdown",
    ".toml": "TOML",
    ".yml": "YAML",
    ".yaml": "YAML"
  };

  return languageByExtension[extension] || "";
}

function extractImports(relativePath: string, content: string): string[] {
  const imports = new Set<string>();
  const patterns = [
    /import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["']/g,
    /import\s+["']([^"']+)["']/g,
    /require\(\s*["']([^"']+)["']\s*\)/g,
    /@import\s+["']([^"']+)["']/g
  ];

  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      imports.add(match[1]);
    }
  }

  if (relativePath.endsWith(".py")) {
    for (const match of content.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) {
      imports.add(match[1] || match[2]);
    }
  }

  return Array.from(imports).slice(0, 40);
}

function extractExports(relativePath: string, content: string): string[] {
  const exports = new Set<string>();

  for (const match of content.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:class|function|const|let|var|interface|type|enum)?\s*([A-Za-z0-9_$]*)/g)) {
    exports.add(match[1] || "default");
  }

  for (const match of content.matchAll(/module\.exports(?:\.([A-Za-z0-9_$]+))?\s*=/g)) {
    exports.add(match[1] || "module.exports");
  }

  if (relativePath.endsWith(".py")) {
    for (const match of content.matchAll(/^\s*(?:class|def)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      exports.add(match[1]);
    }
  }

  return Array.from(exports).filter(Boolean).slice(0, 40);
}

function hasEntryPointMarker(relativePath: string, content: string): boolean {
  const normalized = relativePath.toLowerCase();
  return (
    normalized.endsWith(".py") && content.includes('if __name__ == "__main__"')
  ) || (
      /\.(tsx|jsx|ts|js)$/.test(normalized) && /createRoot\(|app\.listen\(|new BrowserWindow\(|program\.parse\(/.test(content)
    );
}

function canPromoteToCore(role: FileInsight["role"]): boolean {
  return role !== "docs" && role !== "config" && role !== "test" && role !== "asset";
}

function extractReadmeHeading(readme: string | null): string | null {
  if (!readme) {
    return null;
  }

  const heading = readme.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return heading || null;
}

function extractReadmeParagraph(readme: string | null): string | null {
  if (!readme) {
    return null;
  }

  const paragraph = readme
    .replace(/^#\s+.+$/m, "")
    .split(/\n\s*\n/)
    .map((entry) => entry.replace(/\s+/g, " ").trim())
    .find((entry) => entry && !entry.startsWith("#"));
  return paragraph ? paragraph.slice(0, 500) : null;
}

function summarizeIntent(goal: string): string {
  const normalized = goal.trim().replace(/\s+/g, " ");
  return normalized;
  // if (normalized.length <= 120) {
  //   return normalized;
  // }

  // return `${normalized.slice(0, 117)}...`;
}

function appendUnique(items: string[], item: string, limit: number): string[] {
  const trimmed = item.trim();
  if (!trimmed) {
    return items.slice(-limit);
  }

  return [...items.filter((entry) => entry !== trimmed), trimmed].slice(-limit);
}

function appendManyUnique(items: string[], nextItems: string[], limit: number): string[] {
  let result = [...items];
  for (const item of nextItems) {
    result = appendUnique(result, item, limit);
  }

  return result.slice(-limit);
}

function analyzeCommandResult(result: CommandResult): CommandAnalysis {
  if (result.success) {
    return {
      summary: "Command completed successfully.",
      failureType: "none",
      actionableInsights: []
    };
  }

  const output = result.combined || result.stderr || result.stdout || "";
  const normalized = output.toLowerCase();
  const command = result.command.toLowerCase();
  const insights: string[] = [];
  let failureType: CommandAnalysis["failureType"] = "unknown";

  if (normalized.includes("process terminated after timeout") || normalized.includes("timed out")) {
    failureType = "timeout";
    insights.push("The command timed out; narrow the command, disable watch mode, or fix a hanging process.");
  } else if (normalized.includes("missing script")) {
    failureType = "missing-script";
    insights.push("The package script does not exist; add it to package.json or run the correct script.");
  } else if (/is not recognized|command not found|not found:|enoent/.test(normalized)) {
    failureType = "command-not-found";
    insights.push("A required executable is unavailable; check package scripts, dependencies, or PATH.");
  } else if (/cannot find module|module not found|err_module_not_found|no module named/.test(normalized)) {
    failureType = "dependency";
    insights.push("A dependency or import target is missing; verify package metadata and import paths.");
  } else if (/permission denied|eperm|eacces|access is denied/.test(normalized)) {
    failureType = "permission";
    insights.push("The command lacks filesystem or process permission; avoid protected paths and locked files.");
  } else if (/econn|enotfound|network|fetch failed|unable to get local issuer certificate/.test(normalized)) {
    failureType = "network";
    insights.push("The command likely depends on network access or package registry connectivity.");
  } else if (/error ts\d+|typescript|tsc|compilation failed|build failed|syntaxerror/.test(normalized) || command.includes("build")) {
    failureType = "compile";
    insights.push("Compilation failed; inspect the first compiler error and repair the referenced file/config.");
  } else if (/assert|expected|received|failing|failed tests?|pytest|jest|vitest/.test(normalized) || command.includes("test")) {
    failureType = "test";
    insights.push("A test assertion failed; update implementation or tests based on the failing case.");
  } else if (/typeerror|referenceerror|rangeerror|uncaught|exception/.test(normalized)) {
    failureType = "runtime";
    insights.push("Runtime code failed; inspect stack traces and ensure required values are initialized.");
  }

  if (result.code !== null) {
    insights.push(`Process exited with code ${result.code}.`);
  }

  return {
    summary: summarizeCommandFailure(result, failureType),
    failureType,
    actionableInsights: appendManyUnique([], insights, 6)
  };
}

function summarizeCommandFailure(result: CommandResult, failureType: CommandAnalysis["failureType"]): string {
  const output = (result.combined || "").split("\n").map((line) => line.trim()).filter(Boolean);
  const firstUsefulLine = output.find((line) => !/^\s*>/.test(line)) || output[0] || "No command output was captured.";
  return `${failureType === "unknown" ? "Command failed" : `Detected ${failureType} failure`}: ${firstUsefulLine.slice(0, 240)}`;
}

function formatCommandArtifact(reason: string, result: CommandResult, analysis: CommandAnalysis): string {
  return [
    `Reason: ${reason}`,
    `Success: ${result.success}`,
    `Exit code: ${result.code ?? "unknown"}`,
    `Duration: ${result.durationMs}ms`,
    `CWD: ${result.cwd}`,
    "",
    "Analysis:",
    JSON.stringify(analysis, null, 2),
    "",
    result.combined || "(no output)"
  ].join("\n");
}

function normalizeSpecPayload(payload: Partial<SpecPayload>, goal: string): SpecPayload {
  const summary =
    typeof payload.summary === "string" && payload.summary.trim()
      ? payload.summary.trim()
      : summarizeIntent(goal);

  return {
    summary,
    goals: normalizeStringArray(payload.goals, [goal]),
    constraints: normalizeStringArray(payload.constraints),
    acceptanceCriteria: normalizeStringArray(payload.acceptanceCriteria, [
      "Produce working project changes aligned with the goal.",
      "Keep edits inside the workspace.",
      "Leave runnable validation steps when possible."
    ])
  };
}

function normalizeArchitecturePayload(payload: Partial<ArchitecturePayload>): ArchitecturePayload {
  return {
    components: normalizeStringArray(payload.components),
    dataFlow: normalizeStringArray(payload.dataFlow),
    risks: normalizeStringArray(payload.risks),
    rollout: normalizeStringArray(payload.rollout)
  };
}

function normalizePlanningPayload(
  payload: Partial<PlanningPayload>,
  architecture?: ArchitecturePayload
): PlanningPayload {
  const fallbackTasks = architecture?.components?.map((component) => `Implement ${component}.`) || [];

  return {
    tasks: normalizeStringArray(payload.tasks, fallbackTasks),
    milestones: normalizeStringArray(payload.milestones),
    validation: normalizeStringArray(payload.validation, architecture?.risks || [])
  };
}

function normalizeReviewPayload(payload: Partial<ReviewPayload>): ReviewPayload {
  return {
    approvals: normalizeStringArray(payload.approvals),
    testFocus: normalizeStringArray(payload.testFocus),
    cautions: normalizeStringArray(payload.cautions)
  };
}

function normalizeWorkspaceReviewPayload(payload: Partial<WorkspaceReviewPayload>): WorkspaceReviewPayload {
  const findings = Array.isArray(payload.findings)
    ? payload.findings
      .filter(
        (finding) =>
          finding &&
          typeof finding.file === "string" &&
          typeof finding.issue === "string" &&
          typeof finding.recommendation === "string"
      )
      .map((finding) => ({
        severity:
          finding.severity === "high" || finding.severity === "medium" || finding.severity === "low"
            ? finding.severity
            : "medium",
        file: finding.file.trim() || "general",
        issue: finding.issue.trim(),
        recommendation: finding.recommendation.trim()
      }))
      .filter((finding) => finding.issue && finding.recommendation)
    : [];

  return {
    summary: typeof payload.summary === "string" ? payload.summary.trim() : "",
    findings,
    nextSteps: normalizeStringArray(payload.nextSteps)
  };
}

function normalizeRunSummaryPayload(
  payload: Partial<RunSummaryPayload>,
  fallback: Omit<RunSummaryRecord, "id" | "runId" | "projectId" | "createdAt" | "updatedAt">
): Omit<RunSummaryRecord, "id" | "runId" | "projectId" | "createdAt" | "updatedAt"> {
  return {
    overview:
      typeof payload.overview === "string" && payload.overview.trim()
        ? payload.overview.trim()
        : fallback.overview,
    whatBuilt: normalizeStringArray(payload.whatBuilt, fallback.whatBuilt),
    howItWorks: normalizeStringArray(payload.howItWorks, fallback.howItWorks),
    runInstructions: normalizeStringArray(payload.runInstructions, fallback.runInstructions),
    testInstructions: normalizeStringArray(payload.testInstructions, fallback.testInstructions),
    remainingWork: normalizeStringArray(payload.remainingWork, fallback.remainingWork)
  };
}

function normalizeAutonomyDecisionPayload(
  payload: Partial<AutonomyDecisionPayload>,
  fallback: AutonomyDecisionPayload
): AutonomyDecisionPayload {
  return {
    shouldContinue: typeof payload.shouldContinue === "boolean" ? payload.shouldContinue : fallback.shouldContinue,
    rationale:
      typeof payload.rationale === "string" && payload.rationale.trim()
        ? payload.rationale.trim()
        : fallback.rationale,
    nextGoal:
      typeof payload.nextGoal === "string" && payload.nextGoal.trim()
        ? payload.nextGoal.trim()
        : fallback.nextGoal,
    focusTasks: normalizeStringArray(payload.focusTasks, fallback.focusTasks)
  };
}

function normalizeTestReportPayload(
  payload: Partial<TestReportPayload>,
  fallback: TestReportPayload
): TestReportPayload {
  const issues = Array.isArray(payload.issues)
    ? payload.issues
      .filter(
        (issue) =>
          issue &&
          typeof issue.issue === "string" &&
          typeof issue.recommendation === "string"
      )
      .map((issue) => ({
        severity:
          issue.severity === "high" || issue.severity === "medium" || issue.severity === "low"
            ? issue.severity
            : "medium",
        file: typeof issue.file === "string" && issue.file.trim() ? issue.file.trim() : "general",
        issue: issue.issue.trim(),
        evidence: typeof issue.evidence === "string" ? issue.evidence.trim() : "",
        recommendation: issue.recommendation.trim()
      }))
      .filter((issue) => issue.issue.length > 0)
    : fallback.issues;

  const commandsRun = Array.isArray(payload.commandsRun)
    ? payload.commandsRun
      .filter((entry) => entry && typeof entry.command === "string")
      .map((entry) => ({
        command: entry.command.trim(),
        success: Boolean(entry.success),
        summary: typeof entry.summary === "string" ? entry.summary.trim() : "",
        exitCode: typeof entry.exitCode === "number" || entry.exitCode === null ? entry.exitCode : null
      }))
    : fallback.commandsRun;

  return {
    summary: typeof payload.summary === "string" && payload.summary.trim() ? payload.summary.trim() : fallback.summary,
    overallStatus:
      payload.overallStatus === "pass" || payload.overallStatus === "issues" || payload.overallStatus === "blocked"
        ? payload.overallStatus
        : fallback.overallStatus,
    commandsRun,
    issues,
    recommendations: normalizeStringArray(payload.recommendations, fallback.recommendations)
  };
}

function normalizeStringArray(value: unknown, fallback: string[] = []): string[] {
  function stringify(entry: unknown): string | null {
    if (entry == null) return null;

    if (typeof entry === "string") return entry;
    if (typeof entry === "number" || typeof entry === "boolean") {
      return String(entry);
    }

    if (Array.isArray(entry)) {
      return entry
        .map(stringify)
        .filter(Boolean)
        .join(", ");
    }

    if (typeof entry === "object") {
      const obj = entry as Record<string, unknown>;

      // 🔑 CRITICAL: preserve entry grouping
      const parts: string[] = [];

      for (const [key, val] of Object.entries(obj)) {
        if (val == null) continue;

        if (typeof val === "object") {
          parts.push(`${key}: ${stringify(val)}`);
        } else {
          parts.push(`${key}: ${String(val)}`);
        }
      }

      return parts.join(", ");
    }

    return null;
  }

  const inputArray = Array.isArray(value)
    ? value
    : value != null
      ? [value]
      : fallback;

  const normalized = inputArray
    .map(stringify)
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);

  return normalized.length > 0 ? normalized : fallback;
}

function buildFallbackRunSummary(
  run: Run,
  trace: ExecutionTrace,
  qaResults: QualityCommandResult[]
): Omit<RunSummaryRecord, "id" | "runId" | "projectId" | "createdAt" | "updatedAt"> {
  const successfulCommands = trace.commands.filter((command) => command.success).map((command) => command.command);
  return {
    overview: `Completed ${run.goal} with ${trace.changedFiles.length} changed file${trace.changedFiles.length === 1 ? "" : "s"}.`,
    whatBuilt:
      trace.changedFiles.length > 0
        ? trace.changedFiles.slice(-10).map((file) => `Updated ${file}.`)
        : ["No file changes were recorded."],
    howItWorks:
      successfulCommands.length > 0
        ? successfulCommands.slice(-6).map((command) => `Validated with ${command}.`)
        : ["Behavior is based on the changed files recorded in the execution trace."],
    runInstructions: successfulCommands.length > 0 ? successfulCommands.slice(-3) : ["Inspect the updated workspace files."],
    testInstructions:
      qaResults.length > 0
        ? qaResults.map((entry) => entry.command)
        : ["Run the workspace test or build commands appropriate for this project."],
    remainingWork: trace.changedFiles.length === 0 ? ["No meaningful file changes were recorded yet."] : []
  };
}

function buildFallbackAutonomyDecision(
  run: Run,
  planning: PlanningPayload,
  summary: RunSummaryRecord
): AutonomyDecisionPayload {
  const remainingTasks = planning.tasks.filter(
    (task) => scoreKeywordOverlap(extractGoalTerms(task), summary.overview) === 0 && !summary.remainingWork.includes(task)
  );

  if (run.iterationCount >= run.maxIterations || (remainingTasks.length === 0 && summary.remainingWork.length === 0)) {
    return {
      shouldContinue: false,
      rationale: summary.remainingWork.length > 0
        ? "Autonomous continuation stopped because the maximum iteration count was reached."
        : "No clear remaining work was detected after this pass.",
      nextGoal: "",
      focusTasks: []
    };
  }

  return {
    shouldContinue: true,
    rationale: "Planned work still appears incomplete after the latest pass.",
    nextGoal: summary.remainingWork[0] || remainingTasks[0],
    focusTasks: [...summary.remainingWork, ...remainingTasks].slice(0, 4)
  };
}

function extractGoalTerms(value: string): string[] {
  return Array.from(
    new Set(
      value
        .toLowerCase()
        .replace(/[^a-z0-9\s/._-]/g, " ")
        .split(/\s+/)
        .map((term) => term.trim())
        .filter((term) => term.length >= 3 && !STOP_WORDS.has(term))
    )
  );
}

function scoreKeywordOverlap(terms: string[], haystack: string): number {
  if (terms.length === 0) {
    return 0;
  }

  const normalizedHaystack = haystack.toLowerCase();
  return terms.reduce((score, term) => score + (normalizedHaystack.includes(term) ? 1 : 0), 0);
}

function selectRelevantFilesForGoal({
  contextUpdate,
  diff,
  directive,
  goal,
  insights,
  keyFiles,
  planning
}: {
  goal: string;
  planning: PlanningPayload;
  directive: ExecutionDirective;
  contextUpdate: ContextUpdateRecord;
  keyFiles: string[];
  insights: FileInsight[];
  diff: string;
}): string[] {
  const focusTerms = extractGoalTerms(
    [goal, ...planning.tasks, ...directive.focusTasks, ...planning.validation].join(" ")
  );
  const diffTerms = new Set(parseDiffPaths(diff));
  const changedPaths = new Set(contextUpdate.changedFiles);
  const scored = [...insights]
    .map((insight) => {
      let score = 0;
      if (changedPaths.has(insight.path)) score += 80;
      if (diffTerms.has(insight.path)) score += 80;
      if (keyFiles.includes(insight.path)) score += 45;
      if (insight.isEntryPoint) score += 40;
      if (insight.isCoreModule) score += 35;
      if (insight.role === "config") score += 25;
      if (insight.role === "test") score += 10;
      score += scoreKeywordOverlap(
        focusTerms,
        `${insight.path} ${insight.purpose} ${insight.imports.join(" ")} ${insight.exports.join(" ")}`
      ) * 12;
      return { path: insight.path, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
    .slice(0, 14)
    .map((entry) => entry.path);

  return scored.length > 0 ? scored : keyFiles.slice(0, 10);
}

function parseDiffPaths(diff: string): string[] {
  return Array.from(
    new Set(
      Array.from(diff.matchAll(/(?:\+\+\+\sb\/|---\sa\/)([^\r\n]+)/g))
        .map((match) => match[1]?.trim())
        .filter((entry) => entry && entry !== "/dev/null")
    )
  );
}

function shouldSyncBackPath(relativePath: string): boolean {
  return !/^(dist|build|coverage|node_modules|\.next|\.turbo|\.cache|target|vendor)\//i.test(relativePath);
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "will",
  "have",
  "should",
  "make",
  "build",
  "create",
  "update",
  "modify",
  "project",
  "files"
]);

function normalizeExecutionBlueprint(payload: Partial<ExecutionBlueprintPayload>): ExecutionBlueprintPayload {
  return {
    summary: typeof payload.summary === "string" ? payload.summary : "",
    files: Array.isArray(payload.files)
      ? payload.files
        .filter((file) => file && typeof file.path === "string" && typeof file.reason === "string")
        .map((file) => ({
          path: file.path.trim(),
          reason: file.reason.trim(),
          purpose: typeof file.purpose === "string" ? file.purpose.trim() : ""
        }))
        .filter((file) => Boolean(file.path))
      : [],
    commands: Array.isArray(payload.commands)
      ? payload.commands
        .filter(
          (command) =>
            command &&
            typeof command.command === "string" &&
            typeof command.reason === "string" &&
            command.command.trim()
        )
        .map((command) => ({
          command: command.command.trim(),
          reason: command.reason.trim()
        }))
      : [],
    validation: Array.isArray(payload.validation)
      ? payload.validation.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
      : []
  };
}

function normalizeGeneratedFileContent(content: string, filePath: string): string {
  let unfenced = content.replace(/^\uFEFF/, "");

  // Strip outer code fence if present (handles trailing commentary after fence)
  const fencedMatch = unfenced.match(/^```[^\n]*\n([\s\S]*?)\n?```\s*$/);
  if (fencedMatch) {
    unfenced = fencedMatch[1];
  } else {
    // Try matching with possible trailing text after fence
    const fencedMatch2 = unfenced.match(/^```[^\n]*\n([\s\S]*?)```/);
    if (fencedMatch2) {
      unfenced = fencedMatch2[1];
    }
  }

  unfenced = unfenced.replace(/\r\n/g, "\n");

  // If content still starts with code fence markers, strip them line-by-line
  if (unfenced.includes("\n````") || unfenced.startsWith("```")) {
    const lines = unfenced.split("\n");
    let startIdx = 0;
    let endIdx = lines.length;
    if (/^```/.test(lines[0] || "")) startIdx = 1;
    const lastLine = lines[lines.length - 1] || "";
    if (/^```/.test(lastLine)) endIdx = lines.length - 1;
    if (startIdx > 0 || endIdx < lines.length) {
      unfenced = lines.slice(startIdx, endIdx).join("\n");
    }
  }

  if (!unfenced.trim()) {
    throw new Error(`Model returned empty content for ${filePath}.`);
  }

  // Validate content doesn't contain leaked code fence markers in the middle
  const hasLeakedFences = unfenced.replace(/^```[^\n]*\n/, "").includes("```");
  if (hasLeakedFences) {
    unfenced = unfenced.split("```")[0].trim();
    if (!unfenced.trim()) {
      throw new Error(`Model returned content with leaked code fences for ${filePath}.`);
    }
  }

  return `${unfenced.trim()}\n`;
}

function ensureWritableTextContent(filePath: string, content: string, existingContent?: string | null): string {
  const normalized = content.replace(/\r\n/g, "\n");
  const visibleContent = normalized.trim();

  if (!visibleContent) {
    throw new Error(`Blocked writing an empty or whitespace-only file: ${filePath}`);
  }

  if (/^(undefined|null)$/i.test(visibleContent)) {
    throw new Error(`Blocked writing suspicious placeholder content to ${filePath}.`);
  }

  if (isTextLikeFile(filePath) && visibleContent.length < 2 && !existingContent) {
    throw new Error(`Blocked writing suspiciously short text content to ${filePath}.`);
  }

  return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
}

function previewGeneratedContent(content: string): string {
  if (content.length <= 4000) {
    return content;
  }

  return `${content.slice(0, 4000)}\n... output truncated for preview ...`;
}

function buildExecutionEnvironment(): { platform: string; shell: string } {
  return {
    platform: process.platform,
    shell: process.platform === "win32" ? "powershell/cmd" : "/bin/sh"
  };
}

function buildFallbackTestReport(
  run: Run,
  qaResults: QualityCommandResult[],
  toolingBlocker?: string
): TestReportPayload {
  const failedResults = qaResults.filter((entry) => !entry.result.success);
  return {
    summary:
      toolingBlocker ||
      (failedResults.length > 0
        ? `Testing found ${failedResults.length} failing command${failedResults.length === 1 ? "" : "s"}.`
        : qaResults.length > 0
          ? "Testing commands completed without detected failures."
          : "No runnable validation commands were detected for this workspace."),
    overallStatus: toolingBlocker ? "blocked" : failedResults.length > 0 ? "issues" : "pass",
    commandsRun: qaResults.map((entry) => ({
      command: entry.command,
      success: entry.result.success,
      summary: entry.analysis.summary,
      exitCode: entry.result.code
    })),
    issues: [
      ...(toolingBlocker
        ? [
          {
            severity: "high" as const,
            file: "environment",
            issue: toolingBlocker,
            evidence: toolingBlocker,
            recommendation: "Install the missing tool or expose it on PATH, then rerun the testing audit."
          }
        ]
        : []),
      ...failedResults.map((entry) => ({
        severity: entry.analysis.failureType === "compile" || entry.analysis.failureType === "runtime" ? "high" as const : "medium" as const,
        file: inferFileFromCommandOutput(entry.result.combined) || "general",
        issue: entry.analysis.summary,
        evidence: firstNonEmptyLine(entry.result.combined) || entry.command,
        recommendation: entry.analysis.actionableInsights[0] || "Inspect the failing output and repair the referenced code or configuration."
      }))
    ],
    recommendations: failedResults.length > 0
      ? failedResults.flatMap((entry) => entry.analysis.actionableInsights).slice(0, 8)
      : [`Confirm the behavior requested in "${run.goal}" with a manual smoke test if needed.`]
  };
}

function formatWorkspaceReviewReport(review: WorkspaceReviewPayload): string {
  return [
    `# Workspace Review`,
    review.summary || "Review completed.",
    ``,
    `## Findings`,
    ...(review.findings.length > 0
      ? review.findings.map(
        (finding, index) =>
          `${index + 1}. [${finding.severity.toUpperCase()}] ${finding.file}: ${finding.issue}\nRecommendation: ${finding.recommendation}`
      )
      : ["No concrete findings were reported."]),
    review.nextSteps.length > 0 ? `` : null,
    review.nextSteps.length > 0 ? `## Next Steps` : null,
    ...review.nextSteps.map((step, index) => `${index + 1}. ${step}`)
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n");
}

function formatTestingReport(report: TestReportPayload): string {
  return [
    `# Testing Report`,
    `Status: ${report.overallStatus}`,
    report.summary,
    ``,
    `## Commands`,
    ...(report.commandsRun.length > 0
      ? report.commandsRun.map(
        (entry) => `- ${entry.command}: ${entry.success ? "pass" : "fail"}${entry.summary ? ` (${entry.summary})` : ""}`
      )
      : ["- No validation commands were run."]),
    report.issues.length > 0 ? `` : null,
    report.issues.length > 0 ? `## Issues` : null,
    ...report.issues.map(
      (issue, index) =>
        `${index + 1}. [${issue.severity.toUpperCase()}] ${issue.file}: ${issue.issue}\nEvidence: ${issue.evidence || "n/a"}\nRecommendation: ${issue.recommendation}`
    ),
    report.recommendations.length > 0 ? `` : null,
    report.recommendations.length > 0 ? `## Recommendations` : null,
    ...report.recommendations.map((item, index) => `${index + 1}. ${item}`)
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n");
}

function firstNonEmptyLine(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || "";
}

function extractCommandExecutable(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) {
    return null;
  }

  const firstToken = trimmed.match(/^(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
  const executable = (firstToken?.[1] || firstToken?.[2] || firstToken?.[3] || "").trim();
  if (!executable) {
    return null;
  }

  return path.basename(executable).replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

function inferFileFromCommandOutput(output: string): string | null {
  const normalized = output.replaceAll("\\", "/");
  const match = normalized.match(/([A-Za-z0-9_.\-\/]+?\.(?:ts|tsx|js|jsx|json|py|go|rs|java|kt|rb|php|cs|swift|html|css|scss|md|toml|ya?ml))(?::\d+)?/);
  return match?.[1] || null;
}

function formatAttachmentMetadata(file: FileInput): string {
  return `- ${file.name} (${file.kind}, ${file.mimeType || "application/octet-stream"}, ${formatByteSize(file.size)})`;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "unknown size";
  }

  if (bytes < 1024) {
    return `${bytes} B`;
  }

  const kib = bytes / 1024;
  if (kib < 1024) {
    return `${kib.toFixed(kib >= 10 ? 0 : 1)} KB`;
  }

  const mib = kib / 1024;
  return `${mib.toFixed(mib >= 10 ? 0 : 1)} MB`;
}

function isMutationRequest(text: string): boolean {
  const normalized = text.toLowerCase();
  return /\b(build|create|implement|modify|update|change|patch|edit|fix|repair|refactor|add|remove|delete|replace|write|generate|scaffold|improve|optimi[sz]e|integrate|configure|setup|set up|install)\b/.test(normalized);
}

function sanitizeExecutionCommands(
  commands: ExecutionCommandPayload[],
  generatedFiles: ExecutionFilePayload[]
): { commands: ExecutionCommandPayload[]; skipped: string[] } {
  const kept: ExecutionCommandPayload[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  const plannedFiles = new Set(generatedFiles.map((file) => normalizeRelativePath(file.path)));
  const plannedDirectories = collectPlannedDirectories(plannedFiles);

  for (const command of commands) {
    const normalizedCommand = command.command.trim();
    if (!normalizedCommand) {
      continue;
    }

    const dedupeKey = normalizedCommand.replace(/\s+/g, " ").toLowerCase();
    if (seen.has(dedupeKey)) {
      skipped.push(`${normalizedCommand} (duplicate command)`);
      continue;
    }

    seen.add(dedupeKey);

    if (isRedundantScaffoldCommand(normalizedCommand, plannedFiles, plannedDirectories)) {
      skipped.push(`${normalizedCommand} (covered by planned file writes)`);
      continue;
    }

    const unsafeReason = getUnsafeCommandReason(normalizedCommand);
    if (unsafeReason) {
      skipped.push(`${normalizedCommand} (${unsafeReason})`);
      continue;
    }

    kept.push({
      command: normalizedCommand,
      reason: command.reason.trim()
    });
  }

  return { commands: kept, skipped };
}

function isRedundantScaffoldCommand(
  command: string,
  plannedFiles: Set<string>,
  plannedDirectories: Set<string>
): boolean {
  const mkdirMatch = command.match(/^mkdir(?:\s+-p)?\s+(.+)$/i);
  if (mkdirMatch) {
    const target = normalizeRelativePath(stripWrappingQuotes(mkdirMatch[1].trim()));
    return plannedDirectories.has(target) || Array.from(plannedFiles).some((file) => file.startsWith(`${target}/`));
  }

  const touchMatch = command.match(/^touch\s+(.+)$/i);
  if (touchMatch) {
    const target = normalizeRelativePath(stripWrappingQuotes(touchMatch[1].trim()));
    return plannedFiles.has(target);
  }

  return false;
}

function collectPlannedDirectories(plannedFiles: Set<string>): Set<string> {
  const directories = new Set<string>();

  for (const file of plannedFiles) {
    const segments = file.split("/");
    segments.pop();

    let current = "";
    for (const segment of segments) {
      current = current ? `${current}/${segment}` : segment;
      directories.add(current);
    }
  }

  return directories;
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath.replaceAll("\\", "/").replace(/^\.?\//, "").replace(/\/+/g, "/");
}

function stripWrappingQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }

  return value;
}

function assessCommandRisk(command: string): ApprovalRequest["risk"] {
  const normalized = command.toLowerCase();
  if (/\b(npm|pnpm|yarn)\s+(install|add|update|audit\s+fix)\b/.test(normalized)) {
    return "high";
  }

  if (/\b(git|gh|npm|pnpm|yarn|python|py|pip|cargo|go|dotnet|mvn|gradle)\b/.test(normalized)) {
    return "medium";
  }

  return "low";
}

function getUnsafeCommandReason(command: string): string | null {
  const normalized = command.trim().toLowerCase();

  if (!normalized) {
    return "empty command";
  }

  const destructivePatterns = [
    /\brm\s+-rf\b/,
    /\brmdir\s+\/s\b/,
    /\bdel\s+\/[sq]\b/,
    /\bgit\s+reset\s+--hard\b/,
    /\bgit\s+clean\b/,
    /\bformat\b/,
    /\bshutdown\b/,
    /\brestart-computer\b/,
    /\bstop-computer\b/,
    /\bremove-item\b.*\s-(recurse|r)\b.*\s-(force|f)\b/
  ];

  if (destructivePatterns.some((pattern) => pattern.test(normalized))) {
    return "destructive commands are blocked by the workspace safety policy";
  }

  if (normalized.includes("..\\") || normalized.includes("../")) {
    return "commands that reference parent directories are blocked";
  }

  if (/\b(curl|wget|irm|iwr|invoke-webrequest|invoke-restmethod)\b/.test(normalized)) {
    return "direct network download commands are blocked; use provider-generated files or explicit package managers";
  }

  const fileMutationPatterns = [
    /\btouch\b/,
    /\b(copy|cp|move|mv|ren|rename|xcopy|robocopy)\b/,
    /\b(set-content|add-content|out-file|tee-object)\b/,
    /\bnew-item\b.*\b-itemtype\s+file\b/,
    /\b(cat|echo|printf|type\s+nul)\b.*(?:>|>>)/,
    /(^|[^\w])>{1,2}(?![=])/
  ];

  if (fileMutationPatterns.some((pattern) => pattern.test(normalized))) {
    return "direct file mutation commands are blocked; use structured workspace file writes instead";
  }

  return null;
}

function formatDetailedMessage(headline: string, details: Array<string | null | undefined> = []): string {
  const normalizedDetails = details
    .map((detail) => detail?.trim())
    .filter((detail): detail is string => Boolean(detail));
  const headlineTxt = headline.trim();
  if (!headlineTxt) {
    return normalizedDetails.join("\n");
  }
  // if (normalizedDetails.length > 1) {
  //   return [headlineTxt, ...normalizedDetails.map((detail) => `- ${detail}`)].join("\n");
  // }
  return [headlineTxt, ...normalizedDetails].join("\n");
}

function formatProviderStreamMessage(
  providerLabel: string,
  model: string,
  activity: ProviderActivity,
  status: "waiting" | "receiving" | "complete",
  startedAt: number,
  receivedCharacters: number
): string {
  const elapsedSeconds = startedAt ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : 0;
  const verb = status === "waiting" ? "Starting" : status === "receiving" ? "Working" : "Finishing";
  const progress =
    receivedCharacters > 0
      ? `${receivedCharacters.toLocaleString()} response characters received`
      : "Waiting for the first provider chunk";
  return [
    `${verb}: ${activity.title}`,
    activity.detail,
    `${providerLabel} / ${model}`,
    `${progress} / ${elapsedSeconds}s elapsed`
  ].join("\n");
}

function clipForBrief(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }

  return `${normalized.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function clipPlainText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }

  const headChars = Math.floor(maxChars * 0.7);
  const tailChars = Math.max(200, maxChars - headChars - 96);
  return [
    value.slice(0, headChars).trimEnd(),
    "",
    `[... ${value.length - headChars - tailChars} characters omitted from project brief ...]`,
    "",
    value.slice(-tailChars).trimStart()
  ].join("\n");
}

function buildLlmPrompt(sections: Array<[string, unknown]>): string {
  return sections
    .map(([title, value]) => {
      const body = formatPromptValue(value).trim();
      return body ? `# ${title}\n${body}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function formatPromptValue(value: unknown, depth = 0): string {
  if (value === null || value === undefined) {
    return "";
  }

  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "none";
    }

    return value
      .map((item) => {
        const rendered = formatPromptValue(item, depth + 1).trim();
        if (!rendered) return "";
        return rendered.includes("\n")
          ? `- ${rendered.replace(/\n/g, "\n  ")}`
          : `- ${rendered}`;
      })
      .filter(Boolean)
      .join("\n");
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, entryValue]) => {
        const rendered = formatPromptValue(entryValue, depth + 1).trim();
        if (!rendered) return "";
        const label = key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
        return rendered.includes("\n")
          ? `${label}:\n${rendered.split("\n").map((line) => `  ${line}`).join("\n")}`
          : `${label}: ${rendered}`;
      })
      .filter(Boolean);

    return entries.length ? entries.join("\n") : "none";
  }

  return String(value);
}

function compactList(items: string[], limit: number): string {
  const normalizedItems = items.map((item) => item.trim()).filter(Boolean);
  if (normalizedItems.length === 0) {
    return "none";
  }

  if (normalizedItems.length <= limit) {
    return normalizedItems.join(", ");
  }

  return `${normalizedItems.slice(0, limit).join(", ")}, +${normalizedItems.length - limit} more`;
}

function isTextLikeFile(filePath: string): boolean {
  return /\.(ts|tsx|js|jsx|json|md|html|css|scss|py|go|rs|java|kt|rb|php|cs|swift|toml|ya?ml|txt|svg)$/i.test(filePath);
}
