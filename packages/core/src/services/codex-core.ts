import { EventEmitter } from "node:events";
import path from "node:path";
import type {
  Artifact,
  ApprovalRequest,
  CreateProjectInput,
  CreateRunInput,
  CreateThreadInput,
  Project,
  ProviderProfile,
  ProviderTestResult,
  ResolveApprovalInput,
  Run,
  RunEvent,
  SaveProviderInput,
  SaveSettingsInput,
  Snapshot,
  Thread
} from "@mcodex/shared";
import {
  ARCHITECT_PROMPT,
  EXECUTION_PLAN_PROMPT,
  FILE_GENERATION_PROMPT,
  PLANNER_PROMPT,
  PM_PROMPT,
  REVIEW_PROMPT,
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
import { CommandRunner } from "./command-runner.js";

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
      createdAt: timestamp,
      updatedAt: timestamp
    };

    this.state.runs.unshift(run);
    thread.lastRunId = run.id;
    thread.updatedAt = timestamp;

    this.pushEvent(run.id, "user", "goal", run.goal);
    await this.persist();

    void this.startRun(run.id);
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
      this.pushEvent(run.id, "system", "approval", `Approval rejected: ${approval.title}`);
      await this.persist();
      return;
    }

    this.pushEvent(run.id, "system", "approval", `Approval granted: ${approval.title}`);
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

    if (!this.state.settings.approvalPolicy) {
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

    for (const run of this.state.runs) {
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

  private async startRun(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const provider = run.providerId ? this.requireProvider(run.providerId) : undefined;
    const model = run.model;

    run.status = "running";
    run.stage = "spec";
    run.updatedAt = nowIso();
    this.pushEvent(run.id, "pm", "status", "Generating spec.");
    await this.persist();

    try {
      if (!provider || !model) {
        throw new Error("Select a provider and model before starting a run.");
      }

      const spec = await this.providers.generateJson<SpecPayload>(provider, model, PM_PROMPT, run.goal);
      this.attachArtifact(run.id, "plan", "Spec", JSON.stringify(spec, null, 2));

      run.stage = "architecture";
      run.updatedAt = nowIso();
      this.pushEvent(run.id, "architect", "status", "Designing architecture.");
      await this.persist();

      const architecture = await this.providers.generateJson<ArchitecturePayload>(
        provider,
        model,
        ARCHITECT_PROMPT,
        JSON.stringify(spec)
      );
      this.attachArtifact(run.id, "plan", "Architecture", JSON.stringify(architecture, null, 2));

      run.stage = "planning";
      run.updatedAt = nowIso();
      this.pushEvent(run.id, "planner", "status", "Breaking work into tasks.");
      await this.persist();

      const planning = await this.providers.generateJson<PlanningPayload>(
        provider,
        model,
        PLANNER_PROMPT,
        JSON.stringify(architecture)
      );
      this.attachArtifact(run.id, "plan", "Task Plan", JSON.stringify(planning, null, 2));

      run.stage = "review";
      run.updatedAt = nowIso();
      this.pushEvent(run.id, "critic", "status", "Collecting checkpoints.");
      await this.persist();

      const review = await this.providers.generateJson<ReviewPayload>(
        provider,
        model,
        REVIEW_PROMPT,
        JSON.stringify({ spec, architecture, planning })
      );
      this.attachArtifact(run.id, "note", "Execution Checkpoints", JSON.stringify(review, null, 2));

      if (run.mode === "ask") {
        run.stage = "done";
        run.status = "done";
        run.updatedAt = nowIso();
        this.pushEvent(run.id, "system", "status", "Ask-mode run completed.");
        await this.persist();
        return;
      }

      run.stage = "execution";
      run.updatedAt = nowIso();
      this.pushEvent(run.id, "worker", "status", "Preparing execution workspace.");
      await this.persist();

      const project = this.requireProject(run.projectId);
      const isGitWorkspace = await this.worktrees.isGitWorkspace(project.workspacePath);

      if (!isGitWorkspace) {
        this.pushEvent(
          run.id,
          "system",
          "status",
          "Workspace is not a git repository. Continuing in direct workspace mode."
        );
        await this.persist();
        await this.prepareWorkspace(run.id);
        return;
      }

      run.status = "waiting_approval";
      run.updatedAt = nowIso();

      const approval = this.createApproval(run.id, {
        title: "Prepare execution workspace",
        description:
          "Create an isolated git worktree for this run so the current checkout stays untouched.",
        tool: "worktree",
        risk: "medium",
        scope: project.workspacePath
      });

      run.approvalIds.push(approval.id);
      this.pushEvent(run.id, "system", "approval", "Waiting for workspace preparation approval.");
      await this.persist();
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
    this.pushEvent(run.id, "system", "status", `Workspace prepared in ${lease.mode} mode.`);

    await this.persist();
    await this.planExecution(run.id);
  }

  private async planExecution(runId: string): Promise<void> {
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
    this.pushEvent(run.id, "worker", "status", "Inspecting workspace.");
    await this.persist();

    const workspaceContext = await this.workspace.summarizeWorkspace(workspacePath);
    this.attachArtifact(run.id, "note", "Workspace Context", workspaceContext);

    if (run.mode === "review") {
      const reviewPayload = await this.providers.generateJson<WorkspaceReviewPayload>(
        provider,
        model,
        WORKSPACE_REVIEW_PROMPT,
        JSON.stringify({
          goal: run.goal,
          workspaceContext,
          diff: await this.safeCollectDiff(workspacePath)
        })
      );

      this.attachArtifact(run.id, "note", "Review Findings", JSON.stringify(reviewPayload, null, 2));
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
        workspaceContext,
        environment: buildExecutionEnvironment()
      })
    );

    const blueprint = this.validateExecutionBlueprint(
      run.id,
      workspacePath,
      normalizeExecutionBlueprint(rawBlueprint)
    );
    this.attachArtifact(run.id, "plan", "Execution Blueprint", JSON.stringify(blueprint, null, 2));

    const generatedFiles = await this.generateExecutionFiles(
      run,
      provider,
      model,
      workspacePath,
      workspaceContext,
      blueprint.files
    );

    if (generatedFiles.length > 0) {
      const writePreview = await this.workspace.buildWritePreview(workspacePath, generatedFiles);
      this.attachArtifact(run.id, "diff", "Proposed File Changes", writePreview);
      this.pushEvent(
        run.id,
        "worker",
        "decision",
        `Prepared a diff preview for ${generatedFiles.length} file${generatedFiles.length === 1 ? "" : "s"}.`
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
      this.pushEvent(
        run.id,
        "worker",
        "log",
        `Skipped ${sanitizedCommands.skipped.length} redundant scaffold command${
          sanitizedCommands.skipped.length === 1 ? "" : "s"
        }.`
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
    blueprintFiles: ExecutionBlueprintFilePayload[]
  ): Promise<ExecutionFilePayload[]> {
    const plannedFiles = blueprintFiles.slice(0, 14);
    const generatedFiles: ExecutionFilePayload[] = [];

    if (blueprintFiles.length > plannedFiles.length) {
      this.pushEvent(
        run.id,
        "worker",
        "log",
        `Execution plan proposed ${blueprintFiles.length} files. Only the first ${plannedFiles.length} will be generated in this pass.`
      );
    }

    for (const file of plannedFiles) {
      const safePath = this.workspace.validateRelativePath(workspacePath, file.path);
      file.path = safePath;
      this.pushEvent(run.id, "worker", "status", `Drafting ${file.path}.`);
      const existingContent = await this.workspace.readWorkspaceFileIfExists(workspacePath, file.path);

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
            workspaceSummary: workspaceContext.slice(0, 12_000),
            existingContent: existingContent ? existingContent.slice(0, 12_000) : null
          })
        );

        const content = normalizeGeneratedFileContent(rawContent, file.path);
        generatedFiles.push({
          path: file.path,
          reason: file.reason,
          content
        });

        this.attachArtifact(run.id, "note", `Draft ${file.path}`, previewGeneratedContent(content));
        this.pushEvent(run.id, "worker", "decision", `Prepared ${file.path}.`);
      } catch (error) {
        this.pushEvent(
          run.id,
          "worker",
          "log",
          `Failed to prepare ${file.path}: ${
            error instanceof Error ? error.message : "Unknown file generation error."
          }`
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
    const approval = this.createApproval(
      runId,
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

    run.approvalIds.push(approval.id);
    run.status = "waiting_approval";
    run.updatedAt = nowIso();
    this.pushEvent(run.id, "system", "approval", `Waiting for approval: ${approval.title}`);
    await this.persist();
  }

  private async executeApprovedAction(approval: ApprovalRequest): Promise<void> {
    const run = this.requireRun(approval.runId);
    const workspacePath = this.getWorkspacePathForRun(run);

    if (!approval.payload) {
      throw new Error("Approval payload is missing.");
    }

    const payload = JSON.parse(approval.payload) as QueuedAction;

    if (payload.kind === "write-batch") {
      for (const file of payload.files) {
        file.path = this.workspace.validateRelativePath(workspacePath, file.path);
        const writtenFile = await this.workspace.writeWorkspaceFile(workspacePath, file.path, file.content);
        this.attachArtifact(
          run.id,
          "note",
          `Wrote ${file.path}`,
          `Reason: ${file.reason}\nWritten to: ${writtenFile}`
        );
        this.pushEvent(run.id, "worker", "decision", `Wrote ${file.path}.`);
      }

      return;
    }

    const unsafeReason = getUnsafeCommandReason(payload.command);
    if (unsafeReason) {
      throw new Error(`Blocked unsafe command "${payload.command}": ${unsafeReason}`);
    }

    const result = await this.commands.run(payload.command, workspacePath);
    this.attachArtifact(
      run.id,
      "log",
      `Command: ${payload.command}`,
      [
        `Reason: ${payload.reason}`,
        `Success: ${result.success}`,
        `Exit code: ${result.code ?? "unknown"}`,
        `CWD: ${result.cwd}`,
        "",
        result.combined || "(no output)"
      ].join("\n")
    );

    if (!result.success) {
      this.pushEvent(run.id, "worker", "log", `Command failed: ${payload.command}`);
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

    this.pushEvent(run.id, "worker", "decision", `Command completed: ${payload.command}`);
  }

  private async finalizeRun(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const workspacePath = this.getWorkspacePathForRun(run);

    run.stage = "qa";
    run.status = "running";
    run.updatedAt = nowIso();
    this.pushEvent(run.id, "qa", "status", "Collecting final diff and run summary.");
    await this.persist();

    const diff = await this.safeCollectDiff(workspacePath);
    this.attachArtifact(run.id, "diff", "Workspace Diff", diff);

    run.stage = "done";
    run.status = "done";
    run.updatedAt = nowIso();
    this.pushEvent(run.id, "system", "status", "Run completed.");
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

  private attachArtifact(runId: string, kind: Artifact["kind"], label: string, content: string): Artifact {
    const existing = this.state.artifacts.find((artifact) => artifact.runId === runId && artifact.label === label);
    if (existing) {
      existing.kind = kind;
      existing.content = content;
      existing.createdAt = nowIso();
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

  private async failRun(runId: string, error: unknown): Promise<void> {
    const run = this.requireRun(runId);
    const message = error instanceof Error ? error.message : "Unknown run error.";
    const details = error instanceof Error && error.stack ? `${message}\n\n${error.stack}` : message;
    run.stage = "error";
    run.status = "error";
    run.updatedAt = nowIso();
    this.attachArtifact(run.id, "log", "Run Error", details);
    this.pushEvent(run.id, "system", "log", message);
    await this.persist();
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

  return null;
}
