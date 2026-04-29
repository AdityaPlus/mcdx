import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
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
} from "@mcodex/shared";
import {
  ARCHITECT_PROMPT,
  AUTONOMY_CHECK_PROMPT,
  EXECUTION_PLAN_PROMPT,
  FILE_GENERATION_PROMPT,
  INPUT_INTENT_REVIEW_PROMPT,
  PLANNER_PROMPT,
  PM_PROMPT,
  REVIEW_PROMPT,
  RUN_SUMMARY_PROMPT,
  SELF_HEAL_PROMPT,
  WORKSPACE_REVIEW_PROMPT
} from "../prompts.js";
import { createDefaultState } from "../store/default-state.js";
import { FileStateStore } from "../store/file-state-store.js";
import { ProviderRegistry } from "./provider-registry.js";
import { WorktreeManager } from "./worktree-manager.js";
import { detectPythonPath } from "./python-path.js";
import { createId } from "../utils/id.js";
import { nowIso } from "../utils/time.js";
import { WorkspaceService } from "./workspace-service.js";
import { CommandRunner, type CommandResult } from "./command-runner.js";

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
}

interface QualityCommandResult {
  command: string;
  reason: string;
  result: CommandResult;
  analysis: CommandAnalysis;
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

export class CodexCore extends EventEmitter {
  private state = createDefaultState("");
  private readonly store: FileStateStore;
  private readonly providers = new ProviderRegistry();
  private readonly worktrees: WorktreeManager;
  private readonly workspace = new WorkspaceService();
  private readonly commands = new CommandRunner();

  constructor(private readonly dataDir: string) {
    super();
    this.store = new FileStateStore(dataDir);
    this.worktrees = new WorktreeManager(dataDir);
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

    if (dirty) {
      await this.persist();
    }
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

    const run: Run = {
      id: createId("run"),
      threadId: thread.id,
      projectId: project.id,
      goal: input.goal.trim(),
      mode: input.mode,
      stage: "intake",
      status: "queued",
      providerId: provider?.id,
      model,
      approvalIds: [],
      artifactIds: [],
      autonomous: this.state.settings.approvalPolicy === "trusted-workspace",
      iterationCount: 0,
      maxIterations: 3,
      createdAt: timestamp,
      updatedAt: timestamp
    };

    this.state.runs.unshift(run);
    thread.lastRunId = run.id;
    thread.updatedAt = timestamp;
    this.ensureExecutionTrace(run);
    this.updateThreadMemory(run);

    // this.pushDetailedEvent(run.id, "user", "goal", "New request received.", [
    //   `Goal: ${run.goal}`,
    //   `Mode: ${run.mode}`,
    //   `Autonomous execution: ${run.autonomous ? "enabled" : "disabled"}`
    // ]);
    this.pushDetailedEvent(run.id, "user", "goal", "", [run.goal]);
    await this.persist();

    // void this.startRun(run.id);
    void this.startPmRun(run.id);
    return this.requireRun(run.id);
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

  private normalizeState(): boolean {
    const baseState = createDefaultState(this.dataDir);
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

    if (this.state.settings.dataDir !== this.dataDir) {
      this.state.settings.dataDir = this.dataDir;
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
        run.maxIterations = 3;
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

    return dirty;
  }

  private async startPmRun(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    // const project = this.requireProject(run.projectId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;
    if (!provider || !model) {
      throw new Error("Select a provider and model before starting a run.");
    }
    run.status = "running";
    run.stage = "intake";
    run.updatedAt = nowIso();
    await this.persist();
    try {
      const contextBundle = await this.refreshProjectContext(run.projectId, "run-start");
      this.attachContextArtifacts(run.id, contextBundle);
      const contextInjection = this.buildContextInjection(run, contextBundle);

      const userIntent = await this.providers.generateJson<UserIntentPayload>(
        provider,
        model,
        INPUT_INTENT_REVIEW_PROMPT,
        JSON.stringify({
          goal: run.goal,
          context: JSON.parse(contextInjection)
        })
      );
      // this.pushDetailedEvent(run.id, "pm", "decision", "", [
      //   `status: ${userIntent.status}`,
      //   `User Message: ${userIntent.user_message}`,
      //   `Intent: ${userIntent.intent}`,
      //   `Reasoning: ${userIntent.reasoning}`,
      //   `Next agent: ${userIntent.next_action?.agent ?? "none"}`,
      //   `Next prompt: ${userIntent.next_action?.prompt ?? "none"}`,
      //   `Confidence: ${userIntent.confidence}`,
      //   `Entities: ${JSON.stringify(userIntent.entities)}`
      // ]);
      this.pushDetailedEvent(run.id, "system", "goal", "", [
        userIntent.user_message
      ]);
      switch (userIntent.next_action?.agent ?? "router_fallback") {
        case "coder_agent":
          this.codeRun(run.id);
          break;

        case "debugger_agent":
          this.debugRun(run.id);
          break;

        case "explainer_agent":
          this.explainRun(run.id);
          break;

        case "architect_agent":
          this.architectRun(run.id);
          break;

        case "review_agent":
          this.reviewRun(run.id);
          break;

        case "test_agent":
          this.testRun(run.id);
          break;

        case "devops_agent":
          this.devopsRun(run.id);
          break;

        case "project_agent":
          this.projectRun(run.id);
          break;

        case "router_fallback":
          this.routerFallbackRun(run.id);
          break;

        default:
          throw new Error(`Unrecognized agent directive: ${userIntent.next_action.agent}`);
      }
      run.stage = "done";
      run.status = "done";
      run.updatedAt = nowIso();
      await this.persist();
    } catch (error) {
      await this.failRun(run.id, error);
    }
  }

  private async codeRun(runId: string): Promise<void> {
    // Implementation for code run
  }

  private async debugRun(runId: string): Promise<void> {
    // Implementation for debug run
  }

  private async explainRun(runId: string): Promise<void> {
    // Implementation for explain run
  }

  private async architectRun(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    // const project = this.requireProject(run.projectId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;

    try {
      if (!provider || !model) {
        throw new Error("Select a provider and model before starting a run.");
      }
      const contextBundle = await this.refreshProjectContext(run.projectId, "run-start");
      this.attachContextArtifacts(run.id, contextBundle);
      const contextInjection = this.buildContextInjection(run, contextBundle);
      const architecture = await this.providers.generateJson<ArchitecturePayload>(
        provider,
        model,
        ARCHITECT_PROMPT,
        JSON.stringify({
          // spec: normalizedSpec,
          spec: "normalizedSpec",
          context: JSON.parse(contextInjection)
        })
      );
      const normalizedArchitecture = normalizeArchitecturePayload(architecture);
      // console.log("Generated architecture:", normalizedArchitecture, "Original response:", architecture);
      this.recordContractRepair(run.id, "Architecture", architecture, normalizedArchitecture);
      this.attachArtifact(run.id, "plan", "Architecture", JSON.stringify(normalizedArchitecture, null, 2));
      this.pushDetailedEvent(run.id, "architect", "decision", "Architecture drafted.", [
        `${normalizedArchitecture.components.length} component${normalizedArchitecture.components.length === 1 ? "" : "s"} outlined`,
        normalizedArchitecture.risks.length > 0 ? `Key risk: ${normalizedArchitecture.risks[0]}` : "No major risks were reported."
      ]);

      run.stage = "planning";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "planner", "status", "Breaking the architecture into execution tasks.", [
        `${normalizedArchitecture.components.length} component${normalizedArchitecture.components.length === 1 ? "" : "s"} will be sequenced`
      ]);
      await this.persist();

      const planning = await this.providers.generateJson<PlanningPayload>(
        provider,
        model,
        PLANNER_PROMPT,
        JSON.stringify({
          architecture: normalizedArchitecture,
          context: JSON.parse(contextInjection)
        })
      );
      const normalizedPlanning = normalizePlanningPayload(planning, normalizedArchitecture);
      this.recordContractRepair(run.id, "Task Plan", planning, normalizedPlanning);
      this.attachArtifact(run.id, "plan", "Task Plan", JSON.stringify(normalizedPlanning, null, 2));
      // this.pushDetailedEvent(run.id, "planner", "decision", "Execution plan ready.", [
      //   `${normalizedPlanning.tasks.length} task${normalizedPlanning.tasks.length === 1 ? "" : "s"} planned`,
      //   normalizedPlanning.milestones.length > 0 ? `Next milestone: ${normalizedPlanning.milestones[0]}` : null,
      //   normalizedPlanning.validation.length > 0 ? `Validation focus: ${normalizedPlanning.validation[0]}` : null
      // ]);
      this.pushDetailedEvent(run.id, "planner", "decision", "Execution plan ready.", [
        ...normalizedPlanning.tasks.map((t, i) =>
          `Task ${i + 1}: ${t}`
        ),
        normalizedPlanning.milestones.length > 0
          ? `Next milestone: ${normalizedPlanning.milestones[0]}`
          : null,
        normalizedPlanning.validation.length > 0
          ? `Validation focus: ${normalizedPlanning.validation[0]}`
          : null
      ]);

      run.stage = "review";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "critic", "status", "Reviewing the plan for risks and checkpoints.", [
        "Looking for missing approvals, test focus, and caution areas."
      ]);
      await this.persist();
    } catch (error) {
      await this.failRun(run.id, error);
    }
  }

  private async reviewRun(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;
    try {
      if (!provider || !model) {
        throw new Error("Select a provider and model before starting a review.");
      }
      const review = await this.providers.generateJson<ReviewPayload>(
        provider,
        model,
        REVIEW_PROMPT,
        JSON.stringify({
          spec: "normalizedSpec",
          architecture: "normalizedArchitecture",
          planning: "normalizedPlanning",
          context: JSON.parse("contextInjection")
        })
      );
      const normalizedReview = normalizeReviewPayload(review);
      this.recordContractRepair(run.id, "Execution Checkpoints", review, normalizedReview);
      this.attachArtifact(run.id, "note", "Execution Checkpoints", JSON.stringify(normalizedReview, null, 2));
      this.integrateCriticFeedback(run, normalizedReview);
      this.pushDetailedEvent(run.id, "critic", "decision", "Checkpoints prepared.", [
        `${normalizedReview.approvals.length} approval checkpoint${normalizedReview.approvals.length === 1 ? "" : "s"}`,
        normalizedReview.testFocus.length > 0 ? `Test focus: ${normalizedReview.testFocus[0]}` : null,
        normalizedReview.cautions.length > 0 ? `Main caution: ${normalizedReview.cautions[0]}` : null
      ]);

      run.stage = "execution";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "worker", "status", "Preparing the execution workspace.", [
        `Workspace: ${project.workspacePath}`,
        provider ? `Provider: ${provider.label}` : null,
        model ? `Model: ${model}` : null
      ]);
      await this.persist();
    } catch (error) {
      await this.failRun(run.id, error);
    }
  }

  private async testRun(runId: string): Promise<void> {
    // Implementation for test run
  }

  private async devopsRun(runId: string): Promise<void> {
    // Implementation for devops run
  }

  private async projectRun(runId: string): Promise<void> {
    // Implementation for project run
  }

  private async routerFallbackRun(runId: string): Promise<void> {
    // Implementation for router fallback run
  }

  private async executeRun(runId: string, directive: ExecutionDirective): Promise<void> {
    // Implementation for executing the run based on the planned tasks and checkpoints
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const lease = await this.worktrees.prepareLease(project, run.id);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;
    const workspacePath = this.getWorkspacePathForRun(run);

    try {
      if (!provider || !model) {
        throw new Error("Execution requires a configured provider and model.");
      }

      this.state.leases.unshift(lease);
      run.leaseId = lease.id;
      run.status = "running";
      run.stage = "execution";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "worker", "status", "", ["Inspecting the workspace and gathering focused context."]);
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
        `Files: ${compactList(contextBundle.context.keyFiles, contextBundle.context.keyFiles.length)}`
      ]);

      const rawBlueprint = await this.providers.generateJson<ExecutionBlueprintPayload>(
        provider,
        model,
        EXECUTION_PLAN_PROMPT,
        JSON.stringify({
          goal: run.goal,
          spec: this.findArtifactContent(run.id, "Spec"),
          architecture: this.findArtifactContent(run.id, "Architecture"),
          plan: this.findArtifactContent(run.id, "Task Plan"),
          checkpoints: this.findArtifactContent(run.id, "Execution Checkpoints"),
          context: JSON.parse(contextInjection),
          workspaceContext,
          environment: buildExecutionEnvironment(),
          directive
        })
      );

      const blueprint = this.validateExecutionBlueprint(
        run.id,
        workspacePath,
        normalizeExecutionBlueprint(rawBlueprint)
      );
      const alignment = this.evaluateAlignment(run, planning, blueprint, directive);
      this.attachArtifact(run.id, "note", "Task Alignment", JSON.stringify(alignment, null, 2));

      if (alignment.shouldReplan && directive.source !== "adaptive") {
        this.pushDetailedEvent(run.id, "planner", "status", "Execution actions were weakly aligned, so the plan is being adjusted.", [
          alignment.remainingTasks.length > 0 ? `Still uncovered: ${compactList(alignment.remainingTasks, alignment.remainingTasks.length)}` : null
        ]);
        await this.executeRun(run.id, {
          reason: "Replan because proposed actions were weakly aligned with the task plan.",
          focusTasks: alignment.remainingTasks.slice(0, 4),
          source: "adaptive"
        });
        return;
      }

      this.attachArtifact(run.id, "plan", "Execution Blueprint", JSON.stringify(blueprint, null, 2));
      this.pushDetailedEvent(run.id, "worker", "decision", "Implementation blueprint is ready.", [
        blueprint.summary || "The worker selected the next concrete implementation slice.",
        `${blueprint.files.length} file change${blueprint.files.length === 1 ? "" : "s"} planned`,
        `${blueprint.commands.length} command${blueprint.commands.length === 1 ? "" : "s"} queued`,
        alignment.remainingTasks.length > 0 ? `Remaining focus: ${compactList(alignment.remainingTasks, alignment.remainingTasks.length)}` : null
      ]);

      const generatedFiles = await this.generateExecutionFiles(
        run,
        provider,
        model,
        workspacePath,
        workspaceContext,
        contextInjection,
        blueprint.files
      );

      if (generatedFiles.length > 0) {
        const writePreview = await this.workspace.buildWritePreview(workspacePath, generatedFiles);
        this.attachArtifact(run.id, "diff", "Proposed File Changes", writePreview);
        this.pushEvent(
          run.id,
          "worker",
          "decision",
          formatDetailedMessage(`Prepared a diff preview for ${generatedFiles.length} file${generatedFiles.length === 1 ? "" : "s"}.`, [
            `Files: ${compactList(generatedFiles.map((file) => file.path), generatedFiles.length)}`
          ])
        );
      }

      const sanitizedCommands = sanitizeExecutionCommands(blueprint.commands, generatedFiles);
      if (sanitizedCommands.skipped.length > 0) {
        this.attachArtifact(
          run.id,
          "note",
          "Skipped Commands",
          sanitizedCommands.skipped.join("\n")
        );
        this.pushDetailedEvent(
          run.id,
          "worker",
          "log",
          `Skipped ${sanitizedCommands.skipped.length} command${sanitizedCommands.skipped.length === 1 ? "" : "s"} that were unsafe or redundant.`,
          sanitizedCommands.skipped.slice(0, 3)
        );
      }

      const actions: QueuedAction[] = [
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

      this.attachArtifact(run.id, "plan", "Execution Queue", JSON.stringify(actions, null, 2));

      if (actions.length === 0) {
        throw new Error(
          "The selected model did not return any executable file or command actions for this run."
        );
      }

      run.status = "waiting_approval";
      run.updatedAt = nowIso();
      await this.persist();
      await this.advanceExecutionQueue(run.id);

    } catch (error) {
      await this.failRun(run.id, error);
    }
  }

  private async startRun(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;

    run.status = "running";
    run.stage = "spec";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "pm", "status", "Turning the request into a scoped specification.", [
      `Project: ${project.name}`,
      `Goal: ${summarizeIntent(run.goal)}`
    ]);
    await this.persist();

    try {
      if (!provider || !model) {
        throw new Error("Select a provider and model before starting a run.");
      }

      const contextBundle = await this.refreshProjectContext(run.projectId, "run-start");
      this.attachContextArtifacts(run.id, contextBundle);
      const contextInjection = this.buildContextInjection(run, contextBundle);

      const spec = await this.providers.generateJson<SpecPayload>(
        provider,
        model,
        PM_PROMPT,
        JSON.stringify({
          goal: run.goal,
          context: JSON.stringify(contextInjection)
        })
      );
      const normalizedSpec = normalizeSpecPayload(spec, run.goal);
      // console.log("Generated specification:", normalizedSpec, "Original response:", spec);
      this.recordContractRepair(run.id, "Spec", spec, normalizedSpec);
      this.attachArtifact(run.id, "plan", "Spec", JSON.stringify(normalizedSpec, null, 2));
      this.pushDetailedEvent(run.id, "pm", "decision", "Specification ready.", [
        normalizedSpec.summary,
        `${normalizedSpec.goals.length} goal${normalizedSpec.goals.length === 1 ? "" : "s"}`,
        `${normalizedSpec.acceptanceCriteria.length} acceptance check${normalizedSpec.acceptanceCriteria.length === 1 ? "" : "s"}`
      ]);

      run.stage = "architecture";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "architect", "status", "Designing the implementation architecture.", [
        `${normalizedSpec.summary}`,
        `Spec goals: ${normalizedSpec.goals}`,
      ]);
      await this.persist();

      const architecture = await this.providers.generateJson<ArchitecturePayload>(
        provider,
        model,
        ARCHITECT_PROMPT,
        JSON.stringify({
          spec: normalizedSpec,
          context: JSON.stringify(contextInjection)
        })
      );
      const normalizedArchitecture = normalizeArchitecturePayload(architecture);
      // console.log("Generated architecture:", normalizedArchitecture, "Original response:", architecture);
      this.recordContractRepair(run.id, "Architecture", architecture, normalizedArchitecture);
      this.attachArtifact(run.id, "plan", "Architecture", JSON.stringify(normalizedArchitecture, null, 2));
      this.pushDetailedEvent(run.id, "architect", "decision", "Architecture drafted.", [
        `${normalizedArchitecture.components.length} component${normalizedArchitecture.components.length === 1 ? "" : "s"} outlined`,
        normalizedArchitecture.risks.length > 0 ? `Key risk: ${normalizedArchitecture.risks[0]}` : "No major risks were reported."
      ]);

      run.stage = "planning";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "planner", "status", "Breaking the architecture into execution tasks.", [
        `${normalizedArchitecture.components.length} component${normalizedArchitecture.components.length === 1 ? "" : "s"} will be sequenced`
      ]);
      await this.persist();

      const planning = await this.providers.generateJson<PlanningPayload>(
        provider,
        model,
        PLANNER_PROMPT,
        JSON.stringify({
          architecture: normalizedArchitecture,
          context: JSON.parse(contextInjection)
        })
      );
      const normalizedPlanning = normalizePlanningPayload(planning, normalizedArchitecture);
      this.recordContractRepair(run.id, "Task Plan", planning, normalizedPlanning);
      this.attachArtifact(run.id, "plan", "Task Plan", JSON.stringify(normalizedPlanning, null, 2));
      // this.pushDetailedEvent(run.id, "planner", "decision", "Execution plan ready.", [
      //   `${normalizedPlanning.tasks.length} task${normalizedPlanning.tasks.length === 1 ? "" : "s"} planned`,
      //   normalizedPlanning.milestones.length > 0 ? `Next milestone: ${normalizedPlanning.milestones[0]}` : null,
      //   normalizedPlanning.validation.length > 0 ? `Validation focus: ${normalizedPlanning.validation[0]}` : null
      // ]);
      this.pushDetailedEvent(run.id, "planner", "decision", "Execution plan ready.", [
        ...normalizedPlanning.tasks.map((t, i) =>
          `Task ${i + 1}: ${t}`
        ),
        normalizedPlanning.milestones.length > 0
          ? `Next milestone: ${normalizedPlanning.milestones[0]}`
          : null,
        normalizedPlanning.validation.length > 0
          ? `Validation focus: ${normalizedPlanning.validation[0]}`
          : null
      ]);

      run.stage = "review";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "critic", "status", "Reviewing the plan for risks and checkpoints.", [
        "Looking for missing approvals, test focus, and caution areas."
      ]);
      await this.persist();

      const review = await this.providers.generateJson<ReviewPayload>(
        provider,
        model,
        REVIEW_PROMPT,
        JSON.stringify({
          spec: normalizedSpec,
          architecture: normalizedArchitecture,
          planning: normalizedPlanning,
          context: JSON.stringify(contextInjection)
        })
      );
      const normalizedReview = normalizeReviewPayload(review);
      this.recordContractRepair(run.id, "Execution Checkpoints", review, normalizedReview);
      this.attachArtifact(run.id, "note", "Execution Checkpoints", JSON.stringify(normalizedReview, null, 2));
      this.integrateCriticFeedback(run, normalizedReview);
      this.pushDetailedEvent(run.id, "critic", "decision", "Checkpoints prepared.", [
        `${normalizedReview.approvals.length} approval checkpoint${normalizedReview.approvals.length === 1 ? "" : "s"}`,
        normalizedReview.testFocus.length > 0 ? `Test focus: ${normalizedReview.testFocus[0]}` : null,
        normalizedReview.cautions.length > 0 ? `Main caution: ${normalizedReview.cautions[0]}` : null
      ]);

      if (run.mode === "ask") {
        run.stage = "done";
        run.status = "done";
        run.updatedAt = nowIso();
        this.pushDetailedEvent(run.id, "system", "status", "Ask-mode run completed.", [
          "Specification, architecture, plan, and review notes were generated without changing files."
        ]);
        await this.persist();
        return;
      }

      run.stage = "execution";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "worker", "status", "Preparing the execution workspace.", [
        `Workspace: ${project.workspacePath}`,
        provider ? `Provider: ${provider.label}` : null,
        model ? `Model: ${model}` : null
      ]);
      await this.persist();

      const isGitWorkspace = await this.worktrees.isGitWorkspace(project.workspacePath);

      if (!isGitWorkspace) {
        this.pushDetailedEvent(
          run.id,
          "system",
          "status",
          "Workspace is not a git repository. Continuing in direct workspace mode.",
          [`Path: ${project.workspacePath}`]
        );
        await this.persist();
        await this.prepareWorkspace(run.id);
        return;
      }

      run.status = "waiting_approval";
      run.updatedAt = nowIso();
      await this.enqueueApprovalOrExecute(run, {
        title: "Prepare execution workspace",
        description:
          "Create an isolated git worktree for this run so the current checkout stays untouched.",
        tool: "worktree",
        risk: "medium",
        scope: project.workspacePath
      });
    } catch (error) {
      await this.failRun(run.id, error);
    }
  }

  private async prepareWorkspace(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const project = this.requireProject(run.projectId);
    const lease = await this.worktrees.prepareLease(project, run.id);

    this.state.leases.unshift(lease);
    run.leaseId = lease.id;
    run.updatedAt = nowIso();

    this.attachArtifact(
      run.id,
      "note",
      "Workspace Ready",
      `Mode: ${lease.mode}\nPath: ${lease.worktreePath}\nBranch: ${lease.branchName}`
    );
    this.pushDetailedEvent(run.id, "system", "status", `Workspace prepared in ${lease.mode} mode.`, [
      `Path: ${lease.worktreePath}`,
      `Branch: ${lease.branchName}`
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

    if (run.mode === "review") {
      const reviewPayload = await this.providers.generateJson<WorkspaceReviewPayload>(
        provider,
        model,
        WORKSPACE_REVIEW_PROMPT,
        JSON.stringify({
          goal: run.goal,
          context: JSON.stringify(contextInjection),
          workspaceContext,
          diff: await this.safeCollectDiff(workspacePath)
        })
      );

      const normalizedWorkspaceReview = normalizeWorkspaceReviewPayload(reviewPayload);
      this.recordContractRepair(run.id, "Review Findings", reviewPayload, normalizedWorkspaceReview);
      this.attachArtifact(run.id, "note", "Review Findings", JSON.stringify(normalizedWorkspaceReview, null, 2));
      this.integrateWorkspaceCriticFeedback(run, normalizedWorkspaceReview);
      await this.finalizeRun(run.id);
      return;
    }

    const rawBlueprint = await this.providers.generateJson<ExecutionBlueprintPayload>(
      provider,
      model,
      EXECUTION_PLAN_PROMPT,
      JSON.stringify({
        goal: run.goal,
        spec: this.findArtifactContent(run.id, "Spec"),
        architecture: this.findArtifactContent(run.id, "Architecture"),
        plan: this.findArtifactContent(run.id, "Task Plan"),
        checkpoints: this.findArtifactContent(run.id, "Execution Checkpoints"),
        context: JSON.stringify(contextInjection),
        workspaceContext,
        environment: buildExecutionEnvironment(),
        directive
      })
    );

    const blueprint = this.validateExecutionBlueprint(
      run.id,
      workspacePath,
      normalizeExecutionBlueprint(rawBlueprint)
    );
    const alignment = this.evaluateAlignment(run, planning, blueprint, directive);
    this.attachArtifact(run.id, "note", "Task Alignment", JSON.stringify(alignment, null, 2));

    if (alignment.shouldReplan && directive.source !== "adaptive") {
      this.pushDetailedEvent(run.id, "planner", "status", "Execution actions were weakly aligned, so the plan is being adjusted.", [
        alignment.remainingTasks.length > 0 ? `Still uncovered: ${compactList(alignment.remainingTasks, 3)}` : null
      ]);
      await this.planExecution(run.id, {
        reason: "Replan because proposed actions were weakly aligned with the task plan.",
        focusTasks: alignment.remainingTasks.slice(0, 4),
        source: "adaptive"
      });
      return;
    }

    this.attachArtifact(run.id, "plan", "Execution Blueprint", JSON.stringify(blueprint, null, 2));
    this.pushDetailedEvent(run.id, "worker", "decision", "Implementation blueprint is ready.", [
      blueprint.summary || "The worker selected the next concrete implementation slice.",
      `${blueprint.files.length} file change${blueprint.files.length === 1 ? "" : "s"} planned`,
      `${blueprint.commands.length} command${blueprint.commands.length === 1 ? "" : "s"} queued`,
      alignment.remainingTasks.length > 0 ? `Remaining focus: ${compactList(alignment.remainingTasks, 3)}` : null
    ]);

    const generatedFiles = await this.generateExecutionFiles(
      run,
      provider,
      model,
      workspacePath,
      workspaceContext,
      contextInjection,
      blueprint.files
    );

    if (generatedFiles.length > 0) {
      const writePreview = await this.workspace.buildWritePreview(workspacePath, generatedFiles);
      this.attachArtifact(run.id, "diff", "Proposed File Changes", writePreview);
      this.pushEvent(
        run.id,
        "worker",
        "decision",
        formatDetailedMessage(`Prepared a diff preview for ${generatedFiles.length} file${generatedFiles.length === 1 ? "" : "s"}.`, [
          `Files: ${compactList(generatedFiles.map((file) => file.path), 4)}`
        ])
      );
    }

    const sanitizedCommands = sanitizeExecutionCommands(blueprint.commands, generatedFiles);
    if (sanitizedCommands.skipped.length > 0) {
      this.attachArtifact(
        run.id,
        "note",
        "Skipped Commands",
        sanitizedCommands.skipped.join("\n")
      );
      this.pushDetailedEvent(
        run.id,
        "worker",
        "log",
        `Skipped ${sanitizedCommands.skipped.length} command${sanitizedCommands.skipped.length === 1 ? "" : "s"} that were unsafe or redundant.`,
        sanitizedCommands.skipped.slice(0, 3)
      );
    }

    const actions: QueuedAction[] = [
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

    this.attachArtifact(run.id, "plan", "Execution Queue", JSON.stringify(actions, null, 2));

    if (actions.length === 0) {
      throw new Error(
        "The selected model did not return any executable file or command actions for this run."
      );
    }

    run.status = "waiting_approval";
    run.updatedAt = nowIso();
    await this.persist();
    await this.advanceExecutionQueue(run.id);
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
        const rawContent = await this.providers.generateText(
          provider,
          model,
          FILE_GENERATION_PROMPT,
          JSON.stringify({
            goal: run.goal,
            file,
            spec: this.findArtifactContent(run.id, "Spec"),
            architecture: this.findArtifactContent(run.id, "Architecture"),
            taskPlan: this.findArtifactContent(run.id, "Task Plan"),
            checkpoints: this.findArtifactContent(run.id, "Execution Checkpoints"),
            context: JSON.stringify(contextInjection),
            workspaceSummary: workspaceContext.slice(0, 12_000),
            existingContent: existingContent ? existingContent.slice(0, 12_000) : null
          })
        );

        const content = ensureWritableTextContent(
          file.path,
          normalizeGeneratedFileContent(rawContent, file.path),
          existingContent
        );
        generatedFiles.push({
          path: file.path,
          reason: file.reason,
          content
        });

        this.attachArtifact(run.id, "note", `Draft ${file.path}`, previewGeneratedContent(content));
        this.pushDetailedEvent(run.id, "worker", "decision", `Prepared ${file.path}.`, [
          existingContent === null ? "New file draft completed." : "Existing file draft updated.",
          `${content.trim().length} visible characters generated`
        ]);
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

    run.stage = "qa";
    run.status = "running";
    run.updatedAt = nowIso();
    this.pushDetailedEvent(run.id, "qa", "status", "Running final validation and assembling the run summary.", [
      "Collecting workspace diff, QA command results, and completion notes."
    ]);
    await this.persist();

    const diff = await this.safeCollectDiff(workspacePath);
    this.attachArtifact(run.id, "diff", "Workspace Diff", diff);

    const qaResults = await this.runContinuousQa(run, workspacePath);
    const failedQa = qaResults.find((entry) => !entry.result.success);
    if (failedQa) {
      const didQueueSelfHeal = await this.trySelfHealCommand(
        run,
        {
          command: failedQa.command,
          reason: failedQa.reason
        },
        failedQa.result,
        failedQa.analysis
      );

      if (didQueueSelfHeal) {
        run.stage = "execution";
        run.status = "waiting_approval";
        run.updatedAt = nowIso();
        await this.persist();
        await this.advanceExecutionQueue(run.id);
        return;
      }

      throw new Error(`Continuous QA failed: ${failedQa.command}\n${failedQa.result.combined.slice(0, 4000)}`);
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

    const syncSummary = await this.syncRunWorkspaceToProject(run);
    if (syncSummary) {
      this.attachArtifact(run.id, "note", "Workspace Sync", JSON.stringify(syncSummary, null, 2));
      this.pushDetailedEvent(run.id, "system", "decision", "Synced worktree changes back to the project workspace.", [
        syncSummary.syncedFiles.length > 0 ? `Files: ${compactList(syncSummary.syncedFiles, 4)}` : "No source files needed syncing.",
        syncSummary.deletedFiles.length > 0 ? `Deleted files still need manual review: ${compactList(syncSummary.deletedFiles, 3)}` : null
      ]);
    }

    await this.releaseRunLease(run);

    const projectWorkspacePath = this.requireProject(run.projectId).workspacePath;
    const contextBundle = await this.refreshProjectContext(run.projectId, "qa-complete", projectWorkspacePath);
    this.attachContextArtifacts(run.id, contextBundle);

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
    try {
      return await this.worktrees.collectDiff(workspacePath);
    } catch (error) {
      return error instanceof Error ? error.message : "Unable to collect diff.";
    }
  }

  private getExecutionQueue(runId: string): QueuedAction[] {
    const content = this.findArtifactContent(runId, "Execution Queue");
    if (!content) {
      return [];
    }

    try {
      return JSON.parse(content) as QueuedAction[];
    } catch {
      return [];
    }
  }

  private getWorkspacePathForRun(run: Run): string {
    const lease = run.leaseId
      ? this.state.leases.find((entry) => entry.id === run.leaseId)
      : undefined;

    return lease?.worktreePath || this.requireProject(run.projectId).workspacePath;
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

    if (!this.shouldAutoApproveRun(run)) {
      run.status = "waiting_approval";
      run.updatedAt = nowIso();
      this.pushDetailedEvent(run.id, "system", "approval", `Waiting for approval: ${approval.title}`, [
        approval.description
      ]);
      await this.persist();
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

  private async failRun(runId: string, error: unknown): Promise<void> {
    const run = this.requireRun(runId);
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
    this.pushEvent(run.id, "system", "log", message);
    await this.persist();
  }

  private async refreshProjectContext(
    projectId: string,
    reason: string,
    workspacePathOverride?: string
  ): Promise<ProjectContextBundle> {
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
      const metadata = await this.workspace.getWorkspaceFileMetadata(workspacePath, file);
      if (!metadata) {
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

    return {
      context,
      fileInsights: nextInsights,
      update
    };
  }

  private attachContextArtifacts(runId: string, bundle: ProjectContextBundle): void {
    this.attachArtifact(runId, "note", "Project Context", JSON.stringify(bundle.context, null, 2));
    this.attachArtifact(
      runId,
      "note",
      "Workspace Intelligence",
      JSON.stringify(
        {
          filesAnalyzed: bundle.fileInsights.length,
          files: bundle.fileInsights.slice(0, 80).map((insight) => ({
            path: insight.path,
            purpose: insight.purpose,
            role: insight.role,
            language: insight.language,
            imports: insight.imports.slice(0, 12),
            exports: insight.exports.slice(0, 12),
            relatedFiles: insight.relatedFiles.slice(0, 12)
          }))
        },
        null,
        2
      )
    );
    this.attachArtifact(runId, "note", "Context Update", JSON.stringify(bundle.update, null, 2));
  }

  private buildContextInjection(run: Run, bundle: ProjectContextBundle): string {
    const memory = this.state.threadMemories.find((entry) => entry.threadId === run.threadId);
    const previousRuns = this.state.runs
      .filter((entry) => entry.threadId === run.threadId && entry.id !== run.id)
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .slice(0, 6)
      .map((entry) => ({
        goal: entry.goal,
        mode: entry.mode,
        stage: entry.stage,
        status: entry.status,
        updatedAt: entry.updatedAt
      }));
    const previousTraces = this.state.executionTraces
      .filter((trace) => trace.projectId === run.projectId && trace.runId !== run.id)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, 4)
      .map((trace) => ({
        task: trace.task,
        changedFiles: trace.changedFiles.slice(0, 12),
        commands: trace.commands.slice(-6).map((command) => ({
          command: command.command,
          success: command.success,
          summary: command.analysis.summary
        }))
      }));
    const previousSummaries = this.state.runSummaries
      .filter((summary) => summary.projectId === run.projectId && summary.runId !== run.id)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, 4)
      .map((summary) => ({
        overview: summary.overview,
        whatBuilt: summary.whatBuilt.slice(0, 6),
        remainingWork: summary.remainingWork.slice(0, 4)
      }));
    const historicalKnowledge = this.getRelevantHistoricalKnowledge(run.projectId, run.goal)
      .filter((entry) => entry.sourceRunId !== run.id)
      .map((entry) => ({
        goal: entry.goal,
        summary: entry.summary,
        triggers: entry.triggers.slice(0, 8),
        solutionPatterns: entry.solutionPatterns.slice(0, 6),
        changedFiles: entry.changedFiles.slice(0, 10),
        successfulCommands: entry.successfulCommands.slice(0, 6)
      }));

    return JSON.stringify(
      {
        projectContext: bundle.context,
        fileIntelligence: bundle.fileInsights.slice(0, 40).map((insight) => ({
          path: insight.path,
          purpose: insight.purpose,
          role: insight.role,
          language: insight.language,
          isEntryPoint: insight.isEntryPoint,
          isCoreModule: insight.isCoreModule,
          relatedFiles: insight.relatedFiles.slice(0, 8)
        })),
        incrementalUpdate: bundle.update,
        threadMemory: memory || null,
        previousRuns,
        previousExecutionTraces: previousTraces,
        previousRunSummaries: previousSummaries,
        historicalKnowledge
      },
      null,
      2
    );//.slice(0, 24000);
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
    const selectedFiles = selectRelevantFilesForGoal({
      goal: run.goal,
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
          goal: run.goal,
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

    if (!provider || !model || run.iterationCount >= run.maxIterations) {
      return fallback;
    }

    try {
      const payload = await this.providers.generateJson<AutonomyDecisionPayload>(
        provider,
        model,
        AUTONOMY_CHECK_PROMPT,
        JSON.stringify({
          goal: run.goal,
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
    const lease = run.leaseId ? this.state.leases.find((entry) => entry.id === run.leaseId) : undefined;
    if (!lease || lease.mode !== "worktree") {
      return null;
    }

    const project = this.requireProject(run.projectId);
    const changed = await this.worktrees.listChangedFiles(lease.worktreePath);
    const syncableFiles = changed.changed.filter((file) => shouldSyncBackPath(file));
    const syncedFiles: string[] = [];

    if (syncableFiles.length > 0) {
      await this.captureRollbackSnapshot(run, project.workspacePath, syncableFiles);
    }

    for (const relativePath of syncableFiles) {
      const content = await this.workspace.readWorkspaceFileIfExists(lease.worktreePath, relativePath);
      if (content === null) {
        continue;
      }

      try {
        const safeContent = ensureWritableTextContent(relativePath, content);
        await this.workspace.writeWorkspaceFile(project.workspacePath, relativePath, safeContent);
      } catch (error) {
        this.attachArtifact(
          run.id,
          "note",
          `Skipped Empty Sync ${relativePath}`,
          error instanceof Error ? error.message : "Skipping suspiciously empty synced file."
        );
        this.pushDetailedEvent(run.id, "system", "log", `Skipped syncing ${relativePath}.`, [
          error instanceof Error ? error.message : "The file content looked empty or unsafe."
        ]);
        continue;
      }
      syncedFiles.push(relativePath);
    }

    if (syncedFiles.length > 0) {
      this.recordTraceFiles(run, syncedFiles);
    }

    return {
      mode: lease.mode,
      syncedFiles,
      deletedFiles: changed.deleted.filter((file) => shouldSyncBackPath(file))
    };
  }

  private async releaseRunLease(run: Run): Promise<void> {
    if (!run.leaseId) {
      return;
    }

    const lease = this.state.leases.find((entry) => entry.id === run.leaseId);
    if (!lease || lease.status === "released") {
      return;
    }

    try {
      const project = this.requireProject(run.projectId);
      await this.worktrees.releaseLease(project, lease);
      lease.status = "released";
    } catch (error) {
      this.attachArtifact(
        run.id,
        "log",
        "Lease Release Warning",
        error instanceof Error ? error.message : "Unable to release workspace lease."
      );
    }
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

  private async runContinuousQa(run: Run, workspacePath: string): Promise<QualityCommandResult[]> {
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
        break;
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
    const existingAttempts = this.state.artifacts.filter(
      (artifact) => artifact.runId === run.id && artifact.label.startsWith("Self-Healing Attempt")
    ).length;

    if (existingAttempts >= 2) {
      return false;
    }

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
        JSON.stringify({
          goal: run.goal,
          failedCommand,
          commandResult: {
            exitCode: result.code,
            output: result.combined.slice(0, 8000)
          },
          analysis,
          context: JSON.stringify(contextInjection),
          workspaceContext: workspaceContext.slice(0, 12_000)
        })
      );
      const blueprint = this.validateExecutionBlueprint(
        run.id,
        workspacePath,
        normalizeExecutionBlueprint(rawBlueprint)
      );

      this.attachArtifact(
        run.id,
        "plan",
        `Self-Healing Attempt ${attempt}`,
        JSON.stringify(
          {
            failedCommand: failedCommand.command,
            analysis,
            blueprint
          },
          null,
          2
        )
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

  private async persist(): Promise<void> {
    await this.store.save(this.state);
    this.emit("snapshot", this.getSnapshot());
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

async function readFirstWorkspaceFile(
  workspace: WorkspaceService,
  workspacePath: string,
  candidates: string[]
): Promise<string | null> {
  for (const candidate of candidates) {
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
  const unfenced = content
    .replace(/^\uFEFF/, "")
    .replace(/^```[^\n]*\n([\s\S]*?)\n```$/, "$1")
    .replace(/\r\n/g, "\n")
    .trim();

  if (!unfenced) {
    throw new Error(`Model returned empty content for ${filePath}.`);
  }

  return `${unfenced}\n`;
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
