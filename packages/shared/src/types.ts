export type AgentRole =
  | "pm"
  | "architect"
  | "planner"
  | "worker"
  | "qa"
  | "critic";

export type RunMode = "ask" | "code" | "review";

export type RunStage =
  | "intake"
  | "spec"
  | "architecture"
  | "planning"
  | "execution"
  | "review"
  | "qa"
  | "done"
  | "error"
  | "cancelled";

export type RunStatus = "queued" | "running" | "waiting_approval" | "done" | "error" | "cancelled";

export type ApprovalStatus = "pending" | "approved" | "rejected";

export type ProviderKind =
  | "openai-compatible"
  | "openai-cloud"
  | "anthropic"
  | "gemini"
  | "ollama"
  | "lm-studio"
  | "custom";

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

export interface ProviderCapabilities {
  streaming: boolean;
  toolCalls: boolean;
  jsonMode: boolean;
  vision: boolean;
}

export interface ProviderProfile {
  id: string;
  label: string;
  kind: ProviderKind;
  endpoint: string;
  defaultModel: string;
  apiKeyRef?: string;
  headers?: Record<string, string>;
  capabilities: ProviderCapabilities;
  enabled: boolean;
}

export interface ProviderTestResult {
  ok: boolean;
  message: string;
  models: string[];
}

export interface AgentProfile {
  role: AgentRole;
  providerId?: string;
  model: string;
  reasoning: "low" | "medium" | "high";
  systemPrompt: string;
}

export interface Project {
  id: string;
  name: string;
  workspacePath: string;
  defaultBranch: string;
  preferredEditor: "vscode" | "cursor" | "windsurf" | "other";
  createdAt: string;
  updatedAt: string;
}

export interface Thread {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  lastRunId?: string;
}

export interface WorkspaceLease {
  id: string;
  projectId: string;
  runId: string;
  baseBranch: string;
  worktreePath: string;
  branchName: string;
  mode: "worktree" | "direct";
  status: "preparing" | "ready" | "failed" | "released";
  createdAt: string;
}

export interface Artifact {
  id: string;
  runId: string;
  kind: "log" | "diff" | "plan" | "note";
  label: string;
  content: string;
  createdAt: string;
}

export interface ApprovalRequest {
  id: string;
  runId: string;
  title: string;
  description: string;
  tool: "shell" | "write" | "patch" | "git" | "network" | "worktree" | "open-in-editor";
  risk: "low" | "medium" | "high";
  scope: string;
  payload?: string;
  status: ApprovalStatus;
  createdAt: string;
  resolvedAt?: string;
  executedAt?: string;
}

export interface RunEvent {
  id: string;
  runId: string;
  timestamp: string;
  source: "user" | "system" | AgentRole;
  kind: "goal" | "status" | "log" | "decision" | "approval" | "stream";
  message: string;
}

export interface QueuedAction {
  kind: "write-batch" | "shell";
  files?: Array<{ path: string; reason: string; content: string }>;
  command?: string;
  reason?: string;
}

export interface RunMetrics {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCost: number;
  providerCalls: number;
  stageDurations: Array<{ stage: string; durationMs: number }>;
  completedAt?: string;
}

export interface Run {
  id: string;
  threadId: string;
  projectId: string;
  goal: string;
  mode: RunMode;
  stage: RunStage;
  status: RunStatus;
  providerId?: string;
  model?: string;
  approvalIds: string[];
  artifactIds: string[];
  leaseId?: string;
  autonomous: boolean;
  iterationCount: number;
  maxIterations: number;
  tokenBudget?: number;
  tokensUsed: number;
  metrics?: RunMetrics;
  executionQueue?: QueuedAction[];
  createdAt: string;
  updatedAt: string;
}

export interface FileInsight {
  id: string;
  projectId: string;
  path: string;
  purpose: string;
  role: "entry" | "core" | "config" | "test" | "docs" | "asset" | "support";
  language: string;
  imports: string[];
  exports: string[];
  relatedFiles: string[];
  isEntryPoint: boolean;
  isCoreModule: boolean;
  size: number;
  mtimeMs: number;
  contentHash: string;
  updatedAt: string;
}

export interface ProjectContext {
  id: string;
  projectId: string;
  summary: string;
  purpose: string;
  techStack: string[];
  keyFiles: string[];
  entryPoints: string[];
  coreModules: string[];
  criticNotes: string[];
  fileFingerprint: string;
  version: number;
  updatedAt: string;
}

export interface ContextUpdateRecord {
  id: string;
  projectId: string;
  reason: string;
  changedFiles: string[];
  removedFiles: string[];
  reusedFiles: string[];
  createdAt: string;
}

export interface CommandAnalysis {
  summary: string;
  failureType:
    | "none"
    | "dependency"
    | "missing-script"
    | "compile"
    | "test"
    | "runtime"
    | "timeout"
    | "permission"
    | "command-not-found"
    | "network"
    | "unknown";
  actionableInsights: string[];
}

export interface ExecutionTraceCommand {
  command: string;
  success: boolean;
  exitCode: number | null;
  durationMs: number;
  analysis: CommandAnalysis;
  createdAt: string;
}

export interface ExecutionTrace {
  id: string;
  runId: string;
  projectId: string;
  task: string;
  changedFiles: string[];
  commands: ExecutionTraceCommand[];
  artifacts: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ThreadMemory {
  id: string;
  threadId: string;
  projectId: string;
  recentGoals: string[];
  intentHistory: string[];
  updatedAt: string;
}

export interface RunSummaryRecord {
  id: string;
  runId: string;
  projectId: string;
  overview: string;
  whatBuilt: string[];
  howItWorks: string[];
  runInstructions: string[];
  testInstructions: string[];
  remainingWork: string[];
  createdAt: string;
  updatedAt: string;
}

export interface HistoricalKnowledgeEntry {
  id: string;
  projectId: string;
  sourceRunId: string;
  goal: string;
  summary: string;
  triggers: string[];
  solutionPatterns: string[];
  changedFiles: string[];
  successfulCommands: string[];
  createdAt: string;
  updatedAt: string;
}

export interface RollbackSnapshotFile {
  path: string;
  existed: boolean;
  content: string | null;
}

export interface RollbackSnapshot {
  id: string;
  runId: string;
  projectId: string;
  workspacePath: string;
  files: RollbackSnapshotFile[];
  createdAt: string;
  updatedAt: string;
}

export interface AppSettings {
  dataDir: string;
  pythonPath?: string;
  defaultProviderId?: string;
  defaultModel?: string;
  preferredEditor?: Project["preferredEditor"];
  approvalPolicy?: "manual" | "trusted-workspace";
  approvalMode?: "granular" | "batch";
  theme?: "codex-dark" | "high-contrast";
  cachedWebAccess: "disabled" | "manual" | "enabled";
  maxRunTokenBudget?: number;
  modelsDir?: string;
}

export interface AppState {
  state_version?: number;
  projects: Project[];
  threads: Thread[];
  runs: Run[];
  events: RunEvent[];
  approvals: ApprovalRequest[];
  artifacts: Artifact[];
  providers: ProviderProfile[];
  leases: WorkspaceLease[];
  agentProfiles: AgentProfile[];
  projectContexts: ProjectContext[];
  fileInsights: FileInsight[];
  contextUpdates: ContextUpdateRecord[];
  executionTraces: ExecutionTrace[];
  threadMemories: ThreadMemory[];
  runSummaries: RunSummaryRecord[];
  historicalKnowledge: HistoricalKnowledgeEntry[];
  rollbackSnapshots: RollbackSnapshot[];
  settings: AppSettings;
}

export interface Snapshot {
  projects: Project[];
  threads: Thread[];
  runs: Run[];
  events: RunEvent[];
  approvals: ApprovalRequest[];
  artifacts: Artifact[];
  providers: ProviderProfile[];
  leases: WorkspaceLease[];
  agentProfiles: AgentProfile[];
  projectContexts: ProjectContext[];
  fileInsights: FileInsight[];
  contextUpdates: ContextUpdateRecord[];
  executionTraces: ExecutionTrace[];
  threadMemories: ThreadMemory[];
  runSummaries: RunSummaryRecord[];
  historicalKnowledge: HistoricalKnowledgeEntry[];
  rollbackSnapshots: RollbackSnapshot[];
  settings: AppSettings;
}

export interface CreateProjectInput {
  name: string;
  workspacePath: string;
  defaultBranch?: string;
  preferredEditor?: Project["preferredEditor"];
}

export interface CreateThreadInput {
  projectId: string;
  title: string;
}

export type FileInputKind = "image" | "document" | "data" | "archive";

export interface FileInput {
  kind: FileInputKind;
  name: string;
  mimeType: string;
  data: string;
  size: number;
}

export interface CreateRunInput {
  threadId: string;
  goal: string;
  mode?: RunMode;
  providerId?: string;
  model?: string;
  files?: FileInput[];
}

export interface ResolveApprovalInput {
  approvalId: string;
  approved: boolean;
}

export interface SaveProviderInput {
  id?: string;
  label: string;
  kind: ProviderKind;
  endpoint: string;
  defaultModel: string;
  apiKeyRef?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export interface SaveSettingsInput {
  defaultProviderId?: string;
  defaultModel?: string;
  pythonPath?: string;
  preferredEditor?: Project["preferredEditor"];
  approvalPolicy?: AppSettings["approvalPolicy"];
  cachedWebAccess?: AppSettings["cachedWebAccess"];
  theme?: AppSettings["theme"];
  modelsDir?: string;
}

export interface ModelDownload {
  id: string;
  url: string;
  fileName: string;
  filePath: string;
  totalBytes: number;
  downloadedBytes: number;
  status: "downloading" | "paused" | "completed" | "error" | "cancelled";
  errorMessage?: string;
  createdAt: string;
}

export interface DownloadProgress {
  id: string;
  downloadedBytes: number;
  totalBytes: number;
  speed: number;
}
