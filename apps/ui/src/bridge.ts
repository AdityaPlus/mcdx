import type {
  CreateProjectInput,
  CreateRunInput,
  CreateThreadInput,
  ProviderTestResult,
  ResolveApprovalInput,
  Run,
  RunEvent,
  SaveSettingsInput,
  SaveProviderInput,
  Snapshot
} from "@codenoker/shared";

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "svg", "ico", "webp", "woff2", "ttf", "mp3", "mp4", "wav", "bmp", "heic", "webm"]);

function isImageFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() || "";
  return IMAGE_EXTENSIONS.has(ext);
}

function isBinaryFile(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() || "";
  return IMAGE_EXTENSIONS.has(ext) || ["pdf", "exe", "dll", "so", "dylib", "zip", "tar", "gz", "rar", "7z", "dmg", "pkg"].includes(ext);
}

export interface TerminalSession {
  id: string;
  command: string;
  cwd: string;
  pid: number | null;
  isRunning: boolean;
  stdout: string;
  stderr: string;
  startedAt: number;
  exitedAt: number | null;
  exitCode: number | null;
}

export interface BrowserResult {
  success: boolean;
  error?: string;
  page?: { url: string; title: string; content: string };
  data?: unknown;
}

export interface TerminalOutput {
  stdout: string;
  stderr: string;
}

export interface DesktopApi {
  getSnapshot(): Promise<Snapshot>;
  createProject(input: CreateProjectInput): Promise<import("@codenoker/shared").Project>;
  deleteProject(projectId: string): Promise<void>;
  createThread(input: CreateThreadInput): Promise<import("@codenoker/shared").Thread>;
  createRun(input: CreateRunInput): Promise<import("@codenoker/shared").Run>;
  cancelRun(runId: string): Promise<import("@codenoker/shared").Run>;
  retryRun(runId: string): Promise<import("@codenoker/shared").Run>;
  saveProvider(input: SaveProviderInput): Promise<import("@codenoker/shared").ProviderProfile>;
  deleteProvider(input: string): Promise<void>;
  saveSettings(input: SaveSettingsInput): Promise<Snapshot["settings"]>;
  testProvider(providerId: string): Promise<ProviderTestResult>;
  resolveApproval(input: ResolveApprovalInput): Promise<void>;
  pickWorkspace(): Promise<string | null>;
  pickModelsDir(): Promise<string | null>;
  openPath(targetPath: string): Promise<string>;
  onSnapshot(listener: (snapshot: Snapshot) => void): () => void;
  onEvent(listener: (event: RunEvent) => void): () => void;
  onLlamaLog(listener: (log: string) => void): () => void;
  startTerminal(input: { command: string; cwd: string; shell?: string; timeoutMs?: number }): Promise<{ success: boolean; error?: string; session: TerminalSession }>;
  writeTerminal(sessionId: string, input: string): Promise<boolean>;
  stopTerminal(sessionId: string): Promise<boolean>;
  getTerminalOutput(sessionId: string): Promise<TerminalOutput | null>;
  listTerminals(): Promise<TerminalSession[]>;
  navigateBrowser(url: string): Promise<BrowserResult>;
  evaluateBrowser(expression: string): Promise<BrowserResult>;
  browserScreenshot(): Promise<BrowserResult>;
  getBrowserPage(): Promise<{ url: string; title: string; content: string } | null>;
  clearBrowser(): Promise<void>;
  restartLlama(args?: string[]): Promise<boolean>;
  stopLlama(): Promise<boolean>;
  getLlamaArgs(): Promise<string[]>;
  isLlamaRunning(): Promise<boolean>;
  downloadModel(url: string): Promise<import("@codenoker/shared").ModelDownload>;
  pauseDownload(id: string): Promise<boolean>;
  resumeDownload(id: string): Promise<boolean>;
  cancelDownload(id: string): Promise<boolean>;
  getDownloads(): Promise<import("@codenoker/shared").ModelDownload[]>;
  listLocalModels(): Promise<Array<{ name: string; path: string }>>;
  getLicenseInfo(): Promise<{ activated: boolean; trial_valid: boolean; days_left: number; machineId: string; purchaseUrl: string }>;
  refreshLicense(): Promise<any>;
  openPurchase(): Promise<void>;
  onDownloadProgress(listener: (progress: import("@codenoker/shared").DownloadProgress) => void): () => void;
}


declare global {
  interface Window {
    codenoker?: DesktopApi;
  }
}

const now = () => new Date().toISOString();
const isLikelyElectron = typeof navigator !== "undefined" && navigator.userAgent.includes("Electron");

function createMockApi(): DesktopApi {
  let snapshot: Snapshot = {
    projects: [
      {
        id: "project_demo",
        name: "Demo Workspace",
        workspacePath: "C:\\workspace",
        defaultBranch: "main",
        preferredEditor: "vscode",
        createdAt: now(),
        updatedAt: now()
      }
    ],
    threads: [
      {
        id: "thread_demo",
        projectId: "project_demo",
        title: "Parity build thread",
        createdAt: now(),
        updatedAt: now()
      }
    ],
    runs: [],
    events: [],
    approvals: [],
    artifacts: [],
    providers: [
      {
        id: "provider_openai",
        label: "OpenAI",
        kind: "openai-cloud",
        endpoint: "https://api.openai.com/v1",
        defaultModel: "gpt-5.1-codex",
        apiKeyRef: "OPENAI_API_KEY",
        capabilities: { streaming: true, toolCalls: true, jsonMode: true, vision: true },
        enabled: true
      },
      {
        id: "provider_lm_studio",
        label: "LM Studio",
        kind: "lm-studio",
        endpoint: "http://127.0.0.1:8123/v1",
        defaultModel: "",
        capabilities: { streaming: true, toolCalls: false, jsonMode: true, vision: false },
        enabled: true
      }
    ],
    leases: [],
    agentProfiles: [],
    settings: {
      dataDir: "app-data",
      pythonPath: "python",
      defaultProviderId: "provider_openai",
      defaultModel: "gpt-5.1-codex",
      cachedWebAccess: "manual"
    },
    projectContexts: [],
    fileInsights: [],
    contextUpdates: [],
    executionTraces: [],
    threadMemories: [],
    runSummaries: [],
    historicalKnowledge: [],
    rollbackSnapshots: []
  };

  const snapshotListeners = new Set<(value: Snapshot) => void>();
  const eventListeners = new Set<(value: RunEvent) => void>();
  const llamaLogListeners = new Set<(value: string) => void>();

  const publishSnapshot = () => {
    for (const listener of snapshotListeners) {
      listener(snapshot);
    }
  };

  const publishEvent = (event: RunEvent) => {
    for (const listener of eventListeners) {
      listener(event);
    }
  };

  return {
    async getSnapshot() {
      return snapshot;
    },
    async createProject(input) {
      const project = {
        id: `project_${Date.now()}`,
        name: input.name,
        workspacePath: input.workspacePath,
        defaultBranch: input.defaultBranch || "main",
        preferredEditor: input.preferredEditor || "vscode",
        createdAt: now(),
        updatedAt: now()
      };
      snapshot = { ...snapshot, projects: [project, ...snapshot.projects] };
      publishSnapshot();
      return project;
    },
    async deleteProject(projectId) {
      const threadsToDelete = new Set(
        snapshot.threads.filter((thread) => thread.projectId === projectId).map((thread) => thread.id)
      );
      const runsToDelete = new Set(
        snapshot.runs.filter((run) => run.projectId === projectId).map((run) => run.id)
      );
      snapshot = {
        ...snapshot,
        projects: snapshot.projects.filter((project) => project.id !== projectId),
        threads: snapshot.threads.filter((thread) => !threadsToDelete.has(thread.id)),
        runs: snapshot.runs.filter((run) => !runsToDelete.has(run.id)),
        events: snapshot.events.filter((event) => !runsToDelete.has(event.runId)),
        approvals: snapshot.approvals.filter((approval) => !runsToDelete.has(approval.runId)),
        artifacts: snapshot.artifacts.filter((artifact) => !runsToDelete.has(artifact.runId)),
        leases: snapshot.leases.filter((lease) => lease.projectId !== projectId)
      };
      publishSnapshot();
    },
    async createThread(input) {
      const thread = {
        id: `thread_${Date.now()}`,
        projectId: input.projectId,
        title: input.title,
        createdAt: now(),
        updatedAt: now()
      };
      snapshot = { ...snapshot, threads: [thread, ...snapshot.threads] };
      publishSnapshot();
      return thread;
    },
    async createRun(input) {
      const run: Run = {
        id: `run_${Date.now()}`,
        threadId: input.threadId,
        projectId:
          snapshot.threads.find((thread) => thread.id === input.threadId)?.projectId ||
          "project_demo",
        goal: input.goal,
        mode: input.mode || "code",
        stage: "intake" as Run["stage"],
        status: "running" as Run["status"],
        providerId: input.providerId,
        model: input.model || snapshot.settings.defaultModel,
        approvalIds: [],
        artifactIds: [],
        autonomous: true,
        iterationCount: 0,
        maxIterations: 10,
        tokenBudget: snapshot.settings.maxRunTokenBudget || 1_000_000,
        tokensUsed: 0,
        metrics: {
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCost: 0,
          providerCalls: 0,
          stageDurations: []
        },
        createdAt: now(),
        updatedAt: now()
      };
      snapshot = { ...snapshot, runs: [run, ...snapshot.runs] };
      publishSnapshot();
      publishEvent({
        id: `event_${Date.now()}`,
        runId: run.id,
        timestamp: now(),
        source: "planner",
        kind: "status",
        message: "Mock runtime created a run. Launch Electron with a live bridge to use the real core service."
      });
      return run;
    },
    async cancelRun(runId) {
      const run = snapshot.runs.find((entry) => entry.id === runId);
      if (!run) {
        throw new Error("Run not found.");
      }

      if (run.status !== "done" && run.status !== "error" && run.status !== "cancelled") {
        run.status = "cancelled";
        run.stage = "cancelled";
        run.updatedAt = now();
        snapshot = {
          ...snapshot,
          runs: snapshot.runs.map((entry) => entry.id === run.id ? run : entry),
          approvals: snapshot.approvals.map((approval) =>
            approval.runId === run.id && approval.status === "pending"
              ? { ...approval, status: "rejected", resolvedAt: now() }
              : approval
          )
        };
        publishSnapshot();
        publishEvent({
          id: `event_${Date.now()}`,
          runId: run.id,
          timestamp: now(),
          source: "system",
          kind: "status",
          message: "Run stopped by user."
        });
      }

      return run;
    },
    async retryRun(runId) {
      const previousRun = snapshot.runs.find((run) => run.id === runId);
      if (!previousRun) {
        throw new Error("Run not found.");
      }
      const run: Run = {
        id: `run_${Date.now()}`,
        threadId: previousRun.threadId,
        projectId: previousRun.projectId,
        goal: previousRun.goal,
        mode: previousRun.mode,
        stage: "planning" as Run["stage"],
        status: "running" as Run["status"],
        providerId: previousRun.providerId,
        model: previousRun.model || snapshot.settings.defaultModel,
        approvalIds: [],
        artifactIds: [],
        autonomous: true,
        iterationCount: 0,
        maxIterations: 10,
        tokenBudget: snapshot.settings.maxRunTokenBudget || 1_000_000,
        tokensUsed: 0,
        metrics: {
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCost: 0,
          providerCalls: 0,
          stageDurations: []
        },
        createdAt: now(),
        updatedAt: now()
      };
      snapshot = { ...snapshot, runs: [run, ...snapshot.runs] };
      publishSnapshot();
      publishEvent({
        id: `event_${Date.now()}`,
        runId: run.id,
        timestamp: now(),
        source: "planner",
        kind: "status",
        message: "Mock retry created a run."
      });
      return run;
    },
    async saveProvider(input) {
      const provider = {
        id: input.id || `provider_${Date.now()}`,
        label: input.label,
        kind: input.kind,
        endpoint: input.endpoint,
        defaultModel: input.defaultModel,
        apiKeyRef: input.apiKeyRef,
        headers: input.headers,
        capabilities: { streaming: true, toolCalls: false, jsonMode: true, vision: false },
        enabled: input.enabled ?? true
      };
      snapshot = {
        ...snapshot,
        providers: [provider, ...snapshot.providers.filter((entry) => entry.id !== provider.id)]
      };
      publishSnapshot();
      return provider;
    },
    async deleteProvider(input) {
      snapshot = {
        ...snapshot,
        providers: snapshot.providers.filter((entry) => entry.id !== input)
      };
      publishSnapshot();
    },
    async saveSettings(input) {
      snapshot = {
        ...snapshot,
        settings: { ...snapshot.settings, ...input }
      };
      publishSnapshot();
      return snapshot.settings;
    },
    async testProvider(providerId) {
      const models =
        providerId === "provider_lm_studio"
          ? ["qwen2.5-coder-7b-instruct", "deepseek-r1-distill-qwen-7b"]
          : ["gpt-5.1-codex"];
      return { ok: true, message: "Mock provider test.", models };
    },
    async resolveApproval() {
      return;
    },
    async pickWorkspace() {
      return null;
    },
    async pickModelsDir() {
      return null;
    },
    async openPath() {
      return "";
    },
    async startTerminal(input) {
      return { success: true, session: { id: `mock_term_${Date.now()}`, command: input.command, cwd: input.cwd, pid: null, isRunning: true, stdout: "", stderr: "", startedAt: Date.now(), exitedAt: null, exitCode: null } };
    },
    async writeTerminal() {
      return true;
    },
    async stopTerminal() {
      return true;
    },
    async getTerminalOutput() {
      return null;
    },
    async listTerminals() {
      return [];
    },
    async navigateBrowser(url) {
      return { success: true, data: { url, title: "Mock Page", content: "Mock browser content" } };
    },
    async evaluateBrowser() {
      return { success: true, data: null };
    },
    async browserScreenshot() {
      return { success: true, data: null };
    },
    async getBrowserPage() {
      return null;
    },
    async clearBrowser() {
      return;
    },
    async restartLlama() {
      return true;
    },
    async stopLlama() {
      return true;
    },
    async getLlamaArgs() {
      return [];
    },
    async isLlamaRunning() {
      return false;
    },
    async downloadModel(url) {
      return {
        id: "dl_1",
        url,
        fileName: "model.gguf",
        filePath: "/mock/model.gguf",
        totalBytes: 1000000,
        downloadedBytes: 0,
        status: "downloading",
        createdAt: now()
      };
    },
    async pauseDownload() {
      return true;
    },
    async resumeDownload() {
      return true;
    },
    async cancelDownload() {
      return true;
    },
    async getDownloads() {
      return [];
    },
    async listLocalModels() {
      return [
        { name: "mock-model-1.gguf", path: "/mock/mock-model-1.gguf" },
        { name: "mock-model-2.gguf", path: "/mock/mock-model-2.gguf" }
      ];
    },
    async getLicenseInfo() {
      return { activated: false, trial_valid: true, days_left: 3, machineId: "MOCK-MACHINE-ID-1234", purchaseUrl: "#" };
    },
    async refreshLicense() {
      return { activated: true };
    },
    async openPurchase() {
      console.log("Opening purchase page...");
    },
    onSnapshot(listener) {
      snapshotListeners.add(listener);
      return () => snapshotListeners.delete(listener);
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onLlamaLog(listener) {
      llamaLogListeners.add(listener);
      return () => llamaLogListeners.delete(listener);
    },
    onDownloadProgress() {
      return () => undefined;
    }
  };
}

function createUnavailableApi(): DesktopApi {
  const emptySnapshot: Snapshot = {
    projects: [],
    threads: [],
    runs: [],
    events: [],
    approvals: [],
    artifacts: [],
    providers: [],
    leases: [],
    agentProfiles: [],
    settings: {
      dataDir: "",
      cachedWebAccess: "manual"
    },
    projectContexts: [],
    fileInsights: [],
    contextUpdates: [],
    executionTraces: [],
    threadMemories: [],
    runSummaries: [],
    historicalKnowledge: [],
    rollbackSnapshots: []
  };

  return {
    async getSnapshot() {
      return emptySnapshot;
    },
    async createProject() {
      throw new Error("Desktop bridge unavailable.");
    },
    async deleteProject() {
      throw new Error("Desktop bridge unavailable.");
    },
    async createThread() {
      throw new Error("Desktop bridge unavailable.");
    },
    async createRun() {
      throw new Error("Desktop bridge unavailable.");
    },
    async cancelRun() {
      throw new Error("Desktop bridge unavailable.");
    },
    async retryRun() {
      throw new Error("Desktop bridge unavailable.");
    },
    async saveProvider() {
      throw new Error("Desktop bridge unavailable.");
    },
    async deleteProvider() {
      throw new Error("Desktop bridge unavailable.");
    },
    async saveSettings() {
      throw new Error("Desktop bridge unavailable.");
    },
    async testProvider() {
      return { ok: false, message: "Desktop bridge unavailable.", models: [] };
    },
    async resolveApproval() {
      throw new Error("Desktop bridge unavailable.");
    },
    async pickWorkspace() {
      throw new Error("Desktop bridge unavailable.");
    },
    async pickModelsDir() {
      throw new Error("Desktop bridge unavailable.");
    },
    async openPath() {
      throw new Error("Desktop bridge unavailable.");
    },
    async startTerminal() {
      throw new Error("Desktop bridge unavailable.");
    },
    async writeTerminal() {
      throw new Error("Desktop bridge unavailable.");
    },
    async stopTerminal() {
      throw new Error("Desktop bridge unavailable.");
    },
    async getTerminalOutput() {
      throw new Error("Desktop bridge unavailable.");
    },
    async listTerminals() {
      throw new Error("Desktop bridge unavailable.");
    },
    async navigateBrowser() {
      throw new Error("Desktop bridge unavailable.");
    },
    async evaluateBrowser() {
      throw new Error("Desktop bridge unavailable.");
    },
    async browserScreenshot() {
      throw new Error("Desktop bridge unavailable.");
    },
    async getBrowserPage() {
      throw new Error("Desktop bridge unavailable.");
    },
    async clearBrowser() {
      throw new Error("Desktop bridge unavailable.");
    },
    async restartLlama() {
      throw new Error("Desktop bridge unavailable.");
    },
    async stopLlama() {
      throw new Error("Desktop bridge unavailable.");
    },
    async getLlamaArgs() {
      throw new Error("Desktop bridge unavailable.");
    },
    async isLlamaRunning() {
      throw new Error("Desktop bridge unavailable.");
    },
    async downloadModel() {
      throw new Error("Desktop bridge unavailable.");
    },
    async pauseDownload() {
      throw new Error("Desktop bridge unavailable.");
    },
    async resumeDownload() {
      throw new Error("Desktop bridge unavailable.");
    },
    async cancelDownload() {
      throw new Error("Desktop bridge unavailable.");
    },
    async getDownloads() {
      throw new Error("Desktop bridge unavailable.");
    },
    async listLocalModels() {
      throw new Error("Desktop bridge unavailable.");
    },
    async getLicenseInfo() {
      throw new Error("Desktop bridge unavailable.");
    },
    async refreshLicense() {
      throw new Error("Desktop bridge unavailable.");
    },
    async openPurchase() {
      throw new Error("Desktop bridge unavailable.");
    },
    onSnapshot() {
      return () => undefined;
    },
    onEvent() {
      return () => undefined;
    },
    onLlamaLog() {
      return () => undefined;
    }
  };
}

export const bridgeMode: "live" | "mock" | "missing" = window.codenoker
  ? "live"
  : isLikelyElectron
    ? "missing"
    : "mock";

export const desktopApi: DesktopApi =
  window.codenoker ?? (bridgeMode === "mock" ? createMockApi() : createUnavailableApi());
