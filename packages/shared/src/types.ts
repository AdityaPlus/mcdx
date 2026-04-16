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
  tool: "shell" | "write" | "git" | "network" | "worktree" | "open-in-editor";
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
  kind: "goal" | "status" | "log" | "decision" | "approval";
  message: string;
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
  theme?: "codex-dark" | "high-contrast";
  cachedWebAccess: "disabled" | "manual" | "enabled";
}

export interface AppState {
  projects: Project[];
  threads: Thread[];
  runs: Run[];
  events: RunEvent[];
  approvals: ApprovalRequest[];
  artifacts: Artifact[];
  providers: ProviderProfile[];
  leases: WorkspaceLease[];
  agentProfiles: AgentProfile[];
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

export interface CreateRunInput {
  threadId: string;
  goal: string;
  mode: RunMode;
  providerId?: string;
  model?: string;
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
}
