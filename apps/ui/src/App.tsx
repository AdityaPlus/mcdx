import { startTransition, useDeferredValue, useEffect, useState, useRef, useMemo, useCallback, useLayoutEffect } from "react";
import type { ReactNode, UIEvent } from "react";
import type {
  ApprovalRequest,
  Artifact,
  ExecutionTrace,
  FileInsight,
  Project,
  ProjectContext,
  ProviderProfile,
  ProviderTestResult,
  Run,
  RunEvent,
  RunSummaryRecord,
  Snapshot,
  Thread
} from "@codenoker/shared";
import { bridgeMode, desktopApi } from "./bridge";
import { DiffRenderer } from "./components/DiffRenderer";
import "./styles.css";

type DiffCacheKey = string;
interface CachedDiff {
  segments: Array<{ file: string; raw: string }>;
  changedFiles: string[];
}

function getDiffCacheKey(runId: string, reason: string): DiffCacheKey {
  return `${runId}:${reason.slice(0, 40)}`;
}

type PanelKey = "workspace" | "providers" | "approvals" | "artifacts" | "filetree" | "llama" | null;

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

const providerKinds: Array<{ value: ProviderProfile["kind"]; label: string }> = [
  { value: "openai-compatible", label: "OpenAI-compatible" },
  { value: "openai-cloud", label: "OpenAI cloud" },
  { value: "anthropic", label: "Anthropic" },
  { value: "gemini", label: "Gemini" },
  { value: "ollama", label: "Ollama" },
  { value: "lm-studio", label: "LM Studio" },
  { value: "custom", label: "Custom" }
];

const suggestionCards: Array<{
  title: string;
  body: string;
  goal: string;
  icon: "build" | "write" | "plan";
}> = [
    {
      title: "Build an advanced calculator app",
      body: "Create a polished desktop-ready calculator with keyboard shortcuts and tests.",
      goal: "Build an advanced calculator app with a polished interface, keyboard shortcuts, history, and tests.",
      icon: "build"
    },
    {
      title: "Summarize this workspace",
      body: "Read the repo, explain the architecture, and produce a clean implementation brief.",
      goal: "Analyze this workspace and write a concise implementation brief with architecture, hotspots, and next steps.",
      icon: "write"
    },
    {
      title: "Create a build plan",
      body: "Break a feature into milestones, files, risks, and validation steps before coding.",
      goal: "Create a practical implementation plan for the next major feature in this workspace.",
      icon: "plan"
    }
  ];

export default function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>(emptySnapshot);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState("");
  const [projectName, setProjectName] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [threadTitle, setThreadTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [providerForm, setProviderForm] = useState({
    id: "",
    label: "",
    endpoint: "",
    defaultModel: "",
    kind: "openai-compatible" as ProviderProfile["kind"],
    apiKeyRef: ""
  });
  const [settingsForm, setSettingsForm] = useState({
    pythonPath: "",
    preferredEditor: "vscode" as Project["preferredEditor"],
    approvalPolicy: "trusted-workspace" as NonNullable<Snapshot["settings"]["approvalPolicy"]>,
    cachedWebAccess: "manual" as Snapshot["settings"]["cachedWebAccess"],
    modelsDir: ""
  });
  const [providerTestMessage, setProviderTestMessage] = useState("");
  const [providerModels, setProviderModels] = useState<Record<string, string[]>>({});
  const [statusMessage, setStatusMessage] = useState("");
  const [activePanel, setActivePanel] = useState<PanelKey>(null);
  const [threadSearch, setThreadSearch] = useState("");
  const [artifactSearch, setArtifactSearch] = useState("");
  const [eventRenderCount, setEventRenderCount] = useState(60);
  const [hasUnreadEvents, setHasUnreadEvents] = useState(false);
  const [isEventFeedNearBottom, setIsEventFeedNearBottom] = useState(true);
  const [attachments, setAttachments] = useState<Array<{ name: string; kind: string; mimeType: string; data: string; size: number }>>([]);
  const [llamaLogs, setLlamaLogs] = useState<string[]>([]);
  const [llamaArgs, setLlamaArgs] = useState<string[]>([]);
  const [isLlamaServerActive, setIsLlamaServerActive] = useState(false);
  const [localModels, setLocalModels] = useState<Array<{ name: string; path: string }>>([]);
  const [modelUrl, setModelUrl] = useState("");
  const [activeDownloads, setActiveDownloads] = useState<Record<string, ModelDownload>>({});
  const [downloadProgress, setDownloadProgress] = useState<Record<string, DownloadProgress>>({});
  const [licenseInfo, setLicenseInfo] = useState<{ activated: boolean; trial_valid: boolean; days_left: number; machineId: string; purchaseUrl: string } | null>(null);
  const [activationError, setActivationError] = useState("");
  const deferredThreadSearch = useDeferredValue(threadSearch).trim().toLowerCase();
  const deferredArtifactSearch = useDeferredValue(artifactSearch).trim().toLowerCase();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const eventFeedRef = useRef<HTMLDivElement | null>(null);
  const preserveScrollOffsetRef = useRef<number | null>(null);
  const previousTimelineLengthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const llamaTerminalRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    desktopApi.getLicenseInfo()
      .then(info => {
        setLicenseInfo(info);
        const authorized = info.activated || info.trial_valid;
        if (!authorized) return;

        // Core calls - only if authorized
        desktopApi.getSnapshot()
          .then((nextSnapshot) => {
            startTransition(() => {
              setSnapshot(nextSnapshot);
              const projectId = nextSnapshot.projects[0]?.id || "";
              setSelectedProjectId((current) => current || projectId);
              const threadId = nextSnapshot.threads.find((thread) => thread.projectId === projectId)?.id || "";
              setSelectedThreadId((current) => current || threadId);
              setSelectedProviderId(
                (current) =>
                  current ||
                  nextSnapshot.settings.defaultProviderId ||
                  nextSnapshot.providers[0]?.id ||
                  ""
              );
              setSelectedModel(
                (current) =>
                  current ||
                  nextSnapshot.settings.defaultModel ||
                  nextSnapshot.providers[0]?.defaultModel ||
                  ""
              );
              setSettingsForm({
                pythonPath: nextSnapshot.settings.pythonPath || "",
                preferredEditor: nextSnapshot.settings.preferredEditor || "vscode",
                approvalPolicy: nextSnapshot.settings.approvalPolicy || "trusted-workspace",
                cachedWebAccess: nextSnapshot.settings.cachedWebAccess,
                modelsDir: nextSnapshot.settings.modelsDir || ""
              });
            });
          })
          .catch((error) => {
            console.error("Failed to load snapshot:", error);
          });

        desktopApi.getLlamaArgs().then(setLlamaArgs).catch(() => {});
        desktopApi.listLocalModels().then(setLocalModels).catch(() => {});
        desktopApi.getDownloads().then(dls => {
          const map: Record<string, ModelDownload> = {};
          dls.forEach(d => map[d.id] = d);
          setActiveDownloads(map);
        }).catch(() => {});
      })
      .catch(console.error);

    const unsubscribeSnapshot = desktopApi.onSnapshot((nextSnapshot) => {
      startTransition(() => {
        setSnapshot(nextSnapshot);
        const projectId = nextSnapshot.projects[0]?.id || "";
        setSelectedProjectId((current) => current || projectId);
        const threadId = nextSnapshot.threads.find((thread) => thread.projectId === projectId)?.id || "";
        setSelectedThreadId((current) => current || threadId);
        setSelectedProviderId(
          (current) =>
            current ||
            nextSnapshot.settings.defaultProviderId ||
            nextSnapshot.providers[0]?.id ||
            ""
        );
        setSelectedModel(
          (current) =>
            current ||
            nextSnapshot.settings.defaultModel ||
            nextSnapshot.providers[0]?.defaultModel ||
            ""
        );
        setSettingsForm({
          pythonPath: nextSnapshot.settings.pythonPath || "",
          preferredEditor: nextSnapshot.settings.preferredEditor || "vscode",
          approvalPolicy: nextSnapshot.settings.approvalPolicy || "trusted-workspace",
          cachedWebAccess: nextSnapshot.settings.cachedWebAccess,
          modelsDir: nextSnapshot.settings.modelsDir || ""
        });
      });
    });

    const unsubscribeEvent = desktopApi.onEvent((event) => {
      startTransition(() => {
        setSnapshot((prev) => ({
          ...prev,
          events: upsertRunEvent(prev.events, event),
        }));
      });
    });

    const unsubscribeLlama = desktopApi.onLlamaLog((log) => {
      setLlamaLogs((current) => [...current, log].slice(-200));
    });

    const unsubscribeDownload = desktopApi.onDownloadProgress((prog: any) => {
      setDownloadProgress(prev => ({ ...prev, [prog.id]: prog }));
      if (prog.status === "completed" || prog.status === "error") {
        void desktopApi.getDownloads().then(dls => {
          const map: Record<string, ModelDownload> = {};
          dls.forEach(d => map[d.id] = d);
          setActiveDownloads(map);
        }).catch(() => {});
        void desktopApi.listLocalModels().then(setLocalModels).catch(() => {});
      }
    });

    const statusInterval = setInterval(() => {
      // Only poll llama status if authorized
      desktopApi.getLicenseInfo().then(info => {
        if (info.activated || info.trial_valid) {
          desktopApi.isLlamaRunning().then(setIsLlamaServerActive).catch(() => {});
        }
      });
    }, 2000);

    return () => {
      unsubscribeSnapshot();
      unsubscribeEvent();
      unsubscribeLlama();
      unsubscribeDownload();
      clearInterval(statusInterval);
    };
  }, []);

  useEffect(() => {
    if (!selectedThreadId) {
      return;
    }

    const thread = snapshot.threads.find((entry) => entry.id === selectedThreadId);
    if (thread && thread.projectId !== selectedProjectId) {
      setSelectedProjectId(thread.projectId);
    }
  }, [selectedProjectId, selectedThreadId, snapshot.threads]);

  const selectedThread = snapshot.threads.find((thread) => thread.id === selectedThreadId);
  const selectedProject =
    (selectedThread ? snapshot.projects.find((project) => project.id === selectedThread.projectId) : undefined) ||
    snapshot.projects.find((project) => project.id === selectedProjectId) ||
    snapshot.projects[0];

  const projectGroups = snapshot.projects
    .slice()
    .sort((left, right) => getProjectActivityTime(right.id, snapshot) - getProjectActivityTime(left.id, snapshot))
    .map((project) => ({
      project,
      threads: snapshot.threads
        .filter((thread) => thread.projectId === project.id)
        .filter((thread) =>
          deferredThreadSearch
            ? `${project.name} ${thread.title}`.toLowerCase().includes(deferredThreadSearch)
            : true
        )
        .slice()
        .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    }))
    .filter((group) => group.threads.length > 0 || !deferredThreadSearch);

  const runs = (selectedThread
    ? snapshot.runs.filter((run) => run.threadId === selectedThread.id)
    : selectedProject
      ? snapshot.runs.filter((run) => run.projectId === selectedProject.id)
      : snapshot.runs
  )
    .slice()
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));

  const runIdSet = useMemo(() => {
    return new Set(runs.map((run) => run.id));
  }, [runs]);
  const approvals = snapshot.approvals
    .filter((approval) => approval.status === "pending")
    .slice()
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  const artifacts = snapshot.artifacts
    .filter((artifact) => (runIdSet.size > 0 ? runIdSet.has(artifact.runId) : true))
    .filter((artifact) =>
      deferredArtifactSearch
        ? `${artifact.label} ${artifact.kind} ${artifact.content}`.toLowerCase().includes(deferredArtifactSearch)
        : true
    )
    .slice()
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));

  const timelineEvents = useMemo(() => {
    if (!selectedProjectId) return [];

    return snapshot.events
      .filter((event) => runIdSet.has(event.runId))
      .slice()
      .sort(
        (a, b) =>
          new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
      );
  }, [snapshot.events, runIdSet, selectedProjectId]);
  const visibleTimelineEvents = useMemo(
    () => timelineEvents.slice(-eventRenderCount),
    [eventRenderCount, timelineEvents]
  );

  useEffect(() => {
    setEventRenderCount(60);
    setHasUnreadEvents(false);
    setIsEventFeedNearBottom(true);
    previousTimelineLengthRef.current = 0;
  }, [selectedProjectId, selectedThreadId]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || preserveScrollOffsetRef.current === null) {
      return;
    }

    const preservedOffset = preserveScrollOffsetRef.current;
    preserveScrollOffsetRef.current = null;
    container.scrollTop = Math.max(0, container.scrollHeight - preservedOffset);
  }, [visibleTimelineEvents.length]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      previousTimelineLengthRef.current = timelineEvents.length;
      return;
    }

    const hasNewMessages = timelineEvents.length > previousTimelineLengthRef.current;
    if (!hasNewMessages) {
      previousTimelineLengthRef.current = timelineEvents.length;
      return;
    }

    if (isEventFeedNearBottom) {
      requestAnimationFrame(() => {
        const node = containerRef.current;
        if (!node) {
          return;
        }
        node.scrollTop = node.scrollHeight;
      });
      setHasUnreadEvents(false);
    } else {
      setHasUnreadEvents(true);
    }

    previousTimelineLengthRef.current = timelineEvents.length;
  }, [isEventFeedNearBottom, timelineEvents.length]);

  // Auto-scroll when existing RunEventCard grows in size/height
  const prevScrollHeightRef = useRef(0);

  useEffect(() => {
    const feed = eventFeedRef.current;
    const container = containerRef.current;
    if (!feed || !container) {
      return;
    }

    prevScrollHeightRef.current = container.scrollHeight;

    const observer = new ResizeObserver(() => {
      if (!isEventFeedNearBottom) {
        return;
      }
      if (container.scrollHeight > prevScrollHeightRef.current) {
        prevScrollHeightRef.current = container.scrollHeight;
        requestAnimationFrame(() => {
          const node = containerRef.current;
          if (!node) {
            return;
          }
          node.scrollTop = node.scrollHeight;
        });
      }
    });

    observer.observe(feed);

    return () => {
      observer.disconnect();
    };
  }, [isEventFeedNearBottom]);

  const selectedProvider =
    snapshot.providers.find((provider) => provider.id === selectedProviderId) || snapshot.providers[0];
  const discoveredModels = providerModels[selectedProviderId] || [];
  const effectiveModel = selectedModel.trim() || selectedProvider?.defaultModel || "";
  const activeProjectLabel =
    selectedProject?.name || projectName.trim() || inferProjectNameFromPath(workspacePath) || "workspace";
  const activeWorkspacePath = selectedProject?.workspacePath || workspacePath.trim();
  const latestRun = runs[0];
  const latestRunTrace = latestRun
    ? snapshot.executionTraces.find((trace) => trace.runId === latestRun.id)
    : undefined;
  const latestRunSummary = latestRun
    ? snapshot.runSummaries.find((summary) => summary.runId === latestRun.id)
    : undefined;
  const selectedProjectContext = selectedProject
    ? snapshot.projectContexts.find((context) => context.projectId === selectedProject.id)
    : undefined;
  const selectedFileInsights = selectedProject
    ? snapshot.fileInsights
      .filter((insight) => insight.projectId === selectedProject.id)
      .slice()
      .sort((left, right) => sortFileInsights(left, right))
    : [];
  const selectedContextUpdates = selectedProject
    ? snapshot.contextUpdates
      .filter((update) => update.projectId === selectedProject.id)
      .slice()
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .slice(0, 8)
    : [];
  const selectedExecutionTraces = selectedProject
    ? snapshot.executionTraces
      .filter((trace) => trace.projectId === selectedProject.id)
      .slice()
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, 8)
    : [];
  const selectedRunSummaries = selectedProject
    ? snapshot.runSummaries
      .filter((summary) => summary.projectId === selectedProject.id)
      .slice()
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, 6)
    : [];
  const selectedHistoricalKnowledge = selectedProject
    ? snapshot.historicalKnowledge
      .filter((entry) => entry.projectId === selectedProject.id)
      .slice()
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, 6)
    : [];
  const selectedRollbackSnapshots = selectedProject
    ? snapshot.rollbackSnapshots
      .filter((rollback) => rollback.projectId === selectedProject.id)
      .slice()
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, 4)
    : [];
  const latestContextUpdate = selectedContextUpdates[0];
  const hasActiveRun = runs.some((run) =>
    run.status === "queued" || run.status === "running" || run.status === "waiting_approval"
  );
  const hasStageContent = Boolean(selectedThread || runs.length || timelineEvents.length);
  const canStartRun =
    Boolean(goal.trim()) &&
    Boolean(selectedProviderId) &&
    Boolean(effectiveModel) &&
    Boolean(selectedProject || workspacePath.trim());

  useEffect(() => {
    if (selectedProviderId) {
      handleProviderTest(selectedProviderId);
    }
  }, [selectedProviderId]);


  async function handleBrowseWorkspace() {
    try {
      const selectedPath = await desktopApi.pickWorkspace();
      if (selectedPath) {
        setWorkspacePath(selectedPath);
        setProjectName((current) => current || inferProjectNameFromPath(selectedPath));
        setActivePanel("workspace");
      }
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Workspace picker failed.");
    }
  }

  async function handleCreateProject() {
    if (!projectName.trim() || !workspacePath.trim()) {
      setStatusMessage("Project name and workspace path are required.");
      return;
    }

    try {
      const project = await desktopApi.createProject({ name: projectName, workspacePath });
      setSelectedProjectId(project.id);
      setSelectedThreadId(
        snapshot.threads.find((thread) => thread.projectId === project.id)?.id || ""
      );
      setProjectName("");
      setWorkspacePath("");
      setStatusMessage("Project created.");
      setActivePanel(null);
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to create project.");
    }
  }

  async function handleOpenProject() {
    if (!selectedProject) {
      return;
    }

    try {
      await desktopApi.openPath(selectedProject.workspacePath);
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to open workspace.");
    }
  }

  async function handleCreateThread() {
    if (!selectedProject || !threadTitle.trim()) {
      setStatusMessage("Choose a project and enter a thread title first.");
      return;
    }

    try {
      const thread = await desktopApi.createThread({
        projectId: selectedProject.id,
        title: threadTitle
      });
      setSelectedThreadId(thread.id);
      setThreadTitle("");
      setStatusMessage("Project thread updated.");
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to update project thread.");
    }
  }

  async function handleRunState() {
    if(hasActiveRun) {
      handleCancelRun(latestRun);
    } else {
      if(canStartRun) {
        handleCreateRun();
      }
    }
  }

  async function handleCreateRun() {
    try {
      if (hasActiveRun) {
        setStatusMessage("A run is already in progress for this project. Wait for it to finish before starting another one.");
        return;
      }

      if (!goal.trim()) {
        setStatusMessage("Enter a goal before starting a run.");
        return;
      }

      if (!effectiveModel.trim()) {
        setStatusMessage("Choose a provider model first. Testing a provider can auto-discover models.");
        return;
      }

      const project = await ensureProjectForRun();
      const thread = await ensureThreadForRun(project.id);

      const filesInput = attachments.length > 0
        ? attachments.map(a => ({
            kind: a.kind as "image" | "document" | "data" | "archive",
            name: a.name,
            mimeType: a.mimeType,
            data: a.data,
            size: a.size
          }))
        : undefined;

      await desktopApi.createRun({
        threadId: thread.id,
        goal,
        providerId: selectedProviderId || undefined,
        model: effectiveModel,
        files: filesInput
      });

      setGoal("");
      setThreadTitle("");
      setAttachments([]);
      setStatusMessage(
        settingsForm.approvalPolicy === "trusted-workspace"
          ? "Run created. The app will execute autonomously and stream progress here."
          : "Run created. Watch the stage stream and approve file or command actions when they appear."
      );
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to create run.");
    }
  }

  function handleFileSelect(event: React.ChangeEvent<HTMLInputElement>) {
    const files = event.target.files;
    if (!files) return;

    const newAttachments: typeof attachments = [];

    void Promise.all(Array.from(files).map(file => {
      return new Promise<void>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => {
          const data = reader.result as string;
          newAttachments.push({
            name: file.name,
            kind: isImageFile(file.name) ? "image" : isArchiveFile(file.name) ? "archive" : isDocumentFile(file.name) ? "document" : "data",
            mimeType: file.type || "application/octet-stream",
            data,
            size: file.size
          });
          resolve();
        };
        reader.onerror = () => resolve();
        if (isImageFile(file.name)) {
          reader.readAsDataURL(file);
        } else {
          reader.readAsText(file);
        }
      });
    })).then(() => {
      setAttachments(prev => [...prev, ...newAttachments]);
    });

    event.target.value = "";
  }

  function handleRemoveAttachment(index: number) {
    setAttachments(prev => prev.filter((_, i) => i !== index));
  }

  async function handleRestartLlama() {
    setLlamaLogs(prev => [...prev, `\n[UI] ${isLlamaServerActive ? "Restarting" : "Starting"} AI server with user arguments...\n`]);
    await desktopApi.restartLlama(llamaArgs);
  }

  async function handleStopLlama() {
    setLlamaLogs(prev => [...prev, "\n[UI] Stopping AI server...\n"]);
    await desktopApi.stopLlama();
  }

  async function handlePickModelsDir() {
    try {
      const selected = await desktopApi.pickModelsDir();
      if (selected) {
        // Save only the modelsDir to avoid overwriting with stale settingsForm values
        await desktopApi.saveSettings({ modelsDir: selected });

        // Fetch fresh snapshot to ensure state is synchronized
        const nextSnapshot = await desktopApi.getSnapshot();
        setSnapshot(nextSnapshot);
        setSettingsForm(prev => ({
          ...prev,
          modelsDir: nextSnapshot.settings.modelsDir || selected
        }));

        setStatusMessage("Models folder updated.");

        // Refresh models list from the new folder
        const models = await desktopApi.listLocalModels();
        setLocalModels(models);
      }
    } catch (err) {
      console.error("Failed to pick models folder:", err);
      setStatusMessage(err instanceof Error ? err.message : "Failed to pick models folder");
    }
  }

  async function handleDownloadModel() {
    if (!modelUrl.trim()) return;
    try {
      const dl = await desktopApi.downloadModel(modelUrl);
      setActiveDownloads(prev => ({ ...prev, [dl.id]: dl }));
      setModelUrl("");
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Download failed");
    }
  }

  async function handleSelectLocalModel(fullPath: string) {
    if (!fullPath) return;
    const newArgs = [...llamaArgs];
    const modelIdx = newArgs.indexOf("--model");
    if (modelIdx !== -1 && modelIdx + 1 < newArgs.length) {
      newArgs[modelIdx + 1] = fullPath;
      setLlamaArgs(newArgs);
    } else {
      // If --model doesn't exist, add it
      setLlamaArgs([...newArgs, "--model", fullPath]);
    }
  }

  async function handleSelectMmprojModel(fullPath: string) {
    const newArgs = [...llamaArgs];
    const mmprojIdx = newArgs.indexOf("--mmproj");

    if (!fullPath) {
      if (mmprojIdx !== -1) {
        newArgs.splice(mmprojIdx, 2);
        setLlamaArgs(newArgs);
      }
      return;
    }

    if (mmprojIdx !== -1 && mmprojIdx + 1 < newArgs.length) {
      newArgs[mmprojIdx + 1] = fullPath;
      setLlamaArgs(newArgs);
    } else {
      // If --mmproj doesn't exist, add it
      setLlamaArgs([...newArgs, "--mmproj", fullPath]);
    }
  }

  function handleRemoveArgPair(index: number) {
    const newArgs = [...llamaArgs];
    newArgs.splice(index, 2);
    setLlamaArgs(newArgs);
  }

  const llamaArgPairs = useMemo(() => {
    const pairs: Array<{ flag: string; value: string; index: number }> = [];
    for (let i = 0; i < llamaArgs.length; i += 2) {
      pairs.push({
        flag: llamaArgs[i] || "",
        value: llamaArgs[i + 1] || "",
        index: i
      });
    }
    return pairs;
  }, [llamaArgs]);

  useEffect(() => {
    if (activePanel === "llama") {
      void desktopApi.listLocalModels().then(setLocalModels);
    }
  }, [activePanel]);

  useLayoutEffect(() => {
    if (llamaTerminalRef.current) {
      llamaTerminalRef.current.scrollTop = llamaTerminalRef.current.scrollHeight;
    }
  }, [llamaLogs, activePanel]);

  function isImageFile(name: string): boolean {
    const ext = name.split(".").pop()?.toLowerCase() || "";
    return ["png", "jpg", "jpeg", "gif", "svg", "ico", "webp", "bmp", "heic", "tiff"].includes(ext);
  }

  function isArchiveFile(name: string): boolean {
    const ext = name.split(".").pop()?.toLowerCase() || "";
    return ["zip", "tar", "gz", "rar", "7z", "dmg", "pkg"].includes(ext);
  }

  function isDocumentFile(name: string): boolean {
    const ext = name.split(".").pop()?.toLowerCase() || "";
    return ["pdf", "txt", "md", "doc", "docx", "csv", "json", "xml", "yml", "yaml"].includes(ext);
  }

  async function handleRetryRun(run: Run) {
    try {
      if (hasActiveRun) {
        setStatusMessage("A run is already in progress for this project. Wait for it to finish before retrying.");
        return;
      }

      const retry = await desktopApi.retryRun(run.id);
      setSelectedProjectId(retry.projectId);
      setSelectedThreadId(retry.threadId);
      setStatusMessage("Retry started. The activity stream will follow the new run.");
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to retry run.");
    }
  }

  async function handleCancelRun(run: Run) {
    try {
      if (run.status === "done" || run.status === "error" || run.status === "cancelled") {
        return;
      }

      await desktopApi.cancelRun(run.id);
      setStatusMessage("Run stopped.");
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to stop run.");
    }
  }

  async function ensureProjectForRun() {
    if (selectedProject) {
      return selectedProject;
    }

    if (!workspacePath.trim()) {
      throw new Error("Choose a workspace folder first.");
    }

    const inferredName = projectName.trim() || inferProjectNameFromPath(workspacePath);
    const project = await desktopApi.createProject({
      name: inferredName,
      workspacePath
    });

    setSelectedProjectId(project.id);
    setProjectName(inferredName);
    return project;
  }

  async function ensureThreadForRun(projectId: string): Promise<Thread> {
    const existingThread =
      snapshot.threads.find((thread) => thread.id === selectedThreadId) ||
      snapshot.threads.find((thread) => thread.projectId === projectId);

    if (existingThread) {
      existingThread.title = existingThread.title == "New Project" ? inferThreadTitleFromGoal(goal) : existingThread.title;
      const updatedThread = await desktopApi.createThread({
        projectId: existingThread.projectId,
        title: existingThread.title
      });
      setSelectedThreadId(updatedThread.id);
      return updatedThread;
    }

    const inferredTitle = inferThreadTitleFromGoal(goal);
    const thread = await desktopApi.createThread({
      projectId,
      title: inferredTitle
    });

    setSelectedThreadId(thread.id);
    return thread;
  }

  async function handleDeleteProvider(providerId:string) {
    if (!providerId || providerId.trim().length < 1) {
      setStatusMessage("Provider ID required.");
      return;
    }
    // try {
      await desktopApi.deleteProvider(providerId);
      setStatusMessage("Provider deleted.");
    // } catch (error) {
    //   // console.log(`error: ${JSON.stringify(error)}`);
    //   setStatusMessage(error instanceof Error ? error.message : "Failed to delete provider.");
    // }
  }

  async function handleSaveProvider() {
    if (!providerForm.label || !providerForm.endpoint) {
      setStatusMessage("Provider label and endpoint are required.");
      return;
    }

    try {
      const provider = await desktopApi.saveProvider({
        id: providerForm.id && providerForm.id.trim().length > 0 ? providerForm.id : undefined,
        label: providerForm.label,
        endpoint: providerForm.endpoint,
        defaultModel: providerForm.defaultModel,
        kind: providerForm.kind,
        apiKeyRef: providerForm.apiKeyRef || undefined,
        enabled: true
      });
      setProviderForm({
        id: "",
        label: "",
        endpoint: "",
        defaultModel: "",
        kind: "openai-compatible",
        apiKeyRef: ""
      });
      setSelectedProviderId(provider.id);
      setSelectedModel(provider.defaultModel);
      setStatusMessage("Provider saved.");
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to save provider.");
    }
  }

  async function handleSaveSettings() {
    try {
      await desktopApi.saveSettings({
        defaultProviderId: selectedProviderId || undefined,
        defaultModel: effectiveModel || undefined,
        pythonPath: settingsForm.pythonPath,
        preferredEditor: settingsForm.preferredEditor,
        approvalPolicy: settingsForm.approvalPolicy,
        cachedWebAccess: settingsForm.cachedWebAccess,
        theme: snapshot.settings.theme || "codex-dark",
        modelsDir: settingsForm.modelsDir
      });
      setStatusMessage("Settings saved.");
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to save settings.");
    }
  }

  async function handleProviderTest(providerId: string) {
    try {
      const result = await desktopApi.testProvider(providerId);
      await handleProviderTestResult(providerId, result);
    } catch (error) {
      setProviderTestMessage(error instanceof Error ? error.message : "Provider test failed.");
    }
  }

  async function handleProviderTestResult(providerId: string, result: ProviderTestResult) {
    setProviderModels((current) => ({
      ...current,
      [providerId]: result.models
    }));
    setProviderTestMessage(result.message);
//     setStatusMessage(result.message);

    const provider = snapshot.providers.find((entry) => entry.id === providerId);
    if (!provider) {
      return;
    }

    const nextModel = result.models[0] || provider.defaultModel || "";

    if (
      nextModel &&
      (provider.defaultModel === "" || provider.defaultModel === "local-model")
    ) {
      await desktopApi.saveProvider({
        id: provider.id,
        label: provider.label,
        endpoint: provider.endpoint,
        defaultModel: nextModel,
        kind: provider.kind,
        apiKeyRef: provider.apiKeyRef,
        headers: provider.headers,
        enabled: true
      });
    }

    if (
      provider.kind === "lm-studio" ||
      provider.kind === "ollama" ||
      selectedProviderId === providerId ||
      !selectedModel.trim()
    ) {
      setSelectedProviderId(providerId);
      if (nextModel) {
        setSelectedModel(nextModel);
      }
    }
  }

  async function handleResolveApproval(approval: ApprovalRequest, approved: boolean) {
    try {
      await desktopApi.resolveApproval({ approvalId: approval.id, approved });
      setStatusMessage("");
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to resolve approval.");
    }
  }

  async function handleDeleteProject(project: Project) {
    const confirmed = window.confirm(
      `Delete project "${project.name}" from CodeNoker? This removes its thread, runs, events, approvals, and artifacts from app state, but does not delete files in the workspace folder.`
    );

    if (!confirmed) {
      return;
    }

    try {
      await desktopApi.deleteProject(project.id);
      if (selectedProjectId === project.id) {
        setSelectedProjectId("");
        setSelectedThreadId("");
        setHasUnreadEvents(false);
      }
      setStatusMessage(`Deleted project ${project.name}.`);
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to delete project.");
    }
  }

  function handleUseProvider(provider: ProviderProfile, model?: string) {
    setSelectedProviderId(provider.id);
    setSelectedModel(model || provider.defaultModel || "");
    setStatusMessage(`Composer now targets ${provider.label}.`);
  }

  function handleProjectSelect(project: Project) {
    setSelectedProjectId(project.id);
    setSelectedThreadId(
      snapshot.threads
        .filter((thread) => thread.projectId === project.id)
        .slice()
        .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0]?.id || ""
    );
    setStatusMessage("");
  }

  function handleThreadSelect(thread: Thread) {
    setSelectedProjectId(thread.projectId);
    setSelectedThreadId(thread.id);
    setStatusMessage("");
  }

  function handleNewThreadShortcut() {
    if (selectedProject) {
      setSelectedProjectId(selectedProject.id);
    }
    setSelectedThreadId("");
    setThreadTitle("");
    setGoal("");
    setStatusMessage("Composer is ready to start a fresh thread.");
  }

  function applySuggestion(goalText: string) {
    setGoal(goalText);
  }

  function handleStageScroll(event: UIEvent<HTMLDivElement>) {
    const container = event.currentTarget;
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    const nearBottom = distanceFromBottom < 96;

    if (nearBottom !== isEventFeedNearBottom) {
      setIsEventFeedNearBottom(nearBottom);
    }

    if (nearBottom && hasUnreadEvents) {
      setHasUnreadEvents(false);
    }

    const canLoadMore = visibleTimelineEvents.length < timelineEvents.length;
    if (container.scrollTop < 120 && canLoadMore && preserveScrollOffsetRef.current === null) {
      preserveScrollOffsetRef.current = container.scrollHeight - container.scrollTop;
      setEventRenderCount((current) => Math.min(current + 60, timelineEvents.length));
    }
  }

  function jumpToLatestEvents() {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    setEventRenderCount((current) => Math.max(current, 60));
    container.scrollTo({
      top: container.scrollHeight,
      behavior: "smooth"
    });
    setHasUnreadEvents(false);
    setIsEventFeedNearBottom(true);
  }

  async function handleRefreshLicense() {
    setStatusMessage("Checking for updates...");
    try {
      const info = await desktopApi.refreshLicense();
      setLicenseInfo(info);
      if (info.activated || info.trial_valid) {
        setStatusMessage("License updated!");
      } else {
        setActivationError("No active license found for this machine.");
      }
    } catch (err) {
      setActivationError("Failed to sync with server.");
    }
  }

  const [showLicenseModal, setShowLicenseModal] = useState(false);

  const isAuthorized = licenseInfo?.activated || licenseInfo?.trial_valid;

  if (licenseInfo && !isAuthorized) {
    return (
      <div className="activation-screen">
        <div className="activation-card">
          <div className="brand-mark" style={{ width: 64, height: 64, margin: "0 auto 24px" }}>
            <CodexMarkIcon />
          </div>
          <h1>Trial Expired</h1>
          <p>Your 3-day trial of CodeNoker has ended. Please purchase a license to continue using the software.</p>

          <div className="activation-field">
            <label>Machine ID</label>
            <div className="machine-id-box">
              <code>{licenseInfo.machineId}</code>
            </div>
          </div>

          <button className="activation-button" onClick={() => desktopApi.openPurchase()}>
            Purchase License
          </button>

          <button className="ghost-button" style={{ width: "100%", marginTop: 12 }} onClick={handleRefreshLicense}>
            I already paid (Check again)
          </button>

          {activationError && <p className="activation-error">{activationError}</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      {showLicenseModal && licenseInfo && (
        <div className="modal-overlay" onClick={() => setShowLicenseModal(false)}>
          <div className="modal-content" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h2>License Management</h2>
              <button className="close-button" onClick={() => setShowLicenseModal(false)}>×</button>
            </div>
            <div className="modal-body">
              <div style={{ marginBottom: 24 }}>
                <div style={{ fontSize: 11, color: "var(--muted)", textTransform: "uppercase", fontWeight: 700, letterSpacing: "0.05em", marginBottom: 6 }}>Current Status</div>
                <div style={{
                  fontSize: 18,
                  color: licenseInfo.activated ? "var(--ok)" : "var(--warning)",
                  fontWeight: 800,
                  display: "flex",
                  alignItems: "center",
                  gap: 8
                }}>
                  {licenseInfo.activated ? "PRO EDITION" : "TRIAL VERSION"}
                  {!licenseInfo.activated && <span style={{ fontSize: 13, color: "var(--muted)", fontWeight: 400 }}>({licenseInfo.days_left} days left)</span>}
                </div>
              </div>

              <div style={{ marginBottom: 24 }}>
                <div style={{ fontSize: 11, color: "var(--muted)", textTransform: "uppercase", fontWeight: 700, letterSpacing: "0.05em", marginBottom: 6 }}>Machine Fingerprint</div>
                <div className="machine-id-box">
                  <code>{licenseInfo.machineId}</code>
                  <button
                    className="ghost-button"
                    style={{ padding: "4px 8px", fontSize: 11 }}
                    onClick={() => {
                      navigator.clipboard.writeText(licenseInfo.machineId);
                      setActivationError("ID Copied");
                      setTimeout(() => {
                          setActivationError("");
                        }, 1000);
                    }}
                  >
                    Copy
                  </button>
                </div>
              </div>

              <div style={{ display: "grid", gap: 12 }}>
                {!licenseInfo.activated && (
                  <button className="activation-button" style={{ margin: 0 }} onClick={() => desktopApi.openPurchase()}>
                    Upgrade to Pro
                  </button>
                )}

                <button className="ghost-button" style={{ width: "100%", padding: "12px" }} onClick={handleRefreshLicense}>
                  Check for Activation
                </button>
              </div>

              {/*statusMessage && <p style={{ fontSize: 13, color: "var(--ok)", marginTop: 16, textAlign: "center", fontWeight: 600 }}>{statusMessage}</p>*/}
              {activationError && <p style={{ fontSize: 13, color: "var(--danger)", marginTop: 16, textAlign: "center", fontWeight: 600 }}>{activationError}</p>}
            </div>
          </div>
        </div>
      )}
      <aside className="sidebar">
        <div className="brand-bar">
          <button className="brand-mark">
            <CodexMarkIcon />
          </button>
          <div className="brand-copy">
            <strong>CodeNoker</strong>
            {/*<span>{selectedProvider?.label || "Local Coding Agent"}</span>*/}
            <span>Local Coding Agent</span>
          </div>
        </div>

        <section className="sidebar-section">
          <div className="section-head">
            <span>Project ({snapshot.projects.length})</span>
            <button className="mini-icon-button" onClick={() => setActivePanel("workspace")} aria-label="New Project">
              <PlusIcon />
            </button>
          </div>
          <label className="sidebar-search">
            <SearchIcon />
            <input
              value={threadSearch}
              onChange={(event) => setThreadSearch(event.target.value)}
              placeholder="Search projects"
            />
          </label>

          <div className="thread-groups">
            {projectGroups.map(({ project, threads }) => (
              <div key={project.id} className="thread-group">
                <div className="project-row">
                  <button
                    className={`project-pill ${project.id === selectedProject?.id ? "project-pill-active" : ""}`}
                    onClick={() => handleProjectSelect(project)}
                  >
                    <span style={{ marginTop: 2 }}><FolderIcon /></span>
                    <span className="project-pill-content">
                      <strong>{project.name}</strong>
                      <span>{threads.length > 0 ? threads[0].title : "No threads"}</span>
                    </span>
                    <button
                      className="project-delete-button"
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleDeleteProject(project);
                      }}
                      disabled={snapshot.runs.filter(
                        (run) =>
                          run.projectId === project.id &&
                          ["queued", "running", "waiting_approval"].includes(run.status)
                      ).length > 0}
                      aria-label={`Delete ${project.name}`}
                      title={`Delete ${project.name}`}
                    >
                      <TrashIcon />
                    </button>
                  </button>
                </div>
                {/* {project.id === selectedProject?.id && threads.length > 0 ? (
                  <div className="thread-list">
                    {threads.map((thread) => (
                      <button
                        key={thread.id}
                        className={`thread-link ${thread.id === selectedThreadId ? "thread-link-active" : ""}`}
                        onClick={() => handleThreadSelect(thread)}
                      >
                        <span className="thread-link-title">{thread.title}</span>
                        <span className="thread-link-meta">{formatRelativeTime(thread.updatedAt)}</span>
                      </button>
                    ))}
                    <button className="thread-link" onClick={handleNewThreadShortcut}>
                      <span className="thread-link-title">New thread</span>
                      <span className="thread-link-meta">Ready</span>
                    </button>
                  </div>
                ) : null} */}
              </div>
            ))}
          </div>
        </section>

        <div className="sidebar-footer">
          <button className="footer-link" onClick={() => setActivePanel("llama")}>
            <ActivityIcon />
            <span>AI Server</span>
          </button>
          <div className="footer-status">
            <span>{formatBridgeLabel(bridgeMode)}</span>
            <span
              onClick={() => setShowLicenseModal(true)}
              style={{ cursor: "pointer", textDecoration: "underline" }}
              title="Manage License"
            >
              {licenseInfo?.activated ? "Licensed" : `Trial: ${licenseInfo?.days_left} days left`}
            </span>
          </div>
        </div>
      </aside>

      <section className="main-shell">
        <header className="main-toolbar">
          <div className="toolbar-context">
            <p className="toolbar-kicker">
              {selectedProject ? (
                selectedProject.name + " (" + selectedProject.workspacePath + ")"
              ) : "New Project"}</p>
            <span>{selectedThread?.title || "Let's build"}</span>
          </div>
          <div className="toolbar-actions">
            <ToolbarButton
              label="Open workspace"
              active={false}
              disabled={!selectedProject}
              badge={undefined}
              onClick={handleOpenProject}
            >
              <OpenFolderIcon />
            </ToolbarButton>
            <ToolbarButton
              label="Workspace"
              active={activePanel === "workspace"}
              badge={undefined}
              onClick={() => setActivePanel("workspace")}
            >
              <FolderIcon />
            </ToolbarButton>
            <ToolbarButton
              label="AI Server"
              active={activePanel === "llama"}
              badge={undefined}
              onClick={() => setActivePanel("llama")}
            >
              <ActivityIcon />
            </ToolbarButton>
            <ToolbarButton
              label="Approvals"
              active={activePanel === "approvals"}
              badge={approvals.length || undefined}
              onClick={() => setActivePanel("approvals")}
            >
              <ShieldIcon />
            </ToolbarButton>
            <ToolbarButton
              label="Workspace intelligence"
              active={activePanel === "filetree"}
              badge={selectedFileInsights.length || undefined}
              onClick={() => setActivePanel("filetree")}
            >
              <FileTreeIcon />
            </ToolbarButton>
            <ToolbarButton
              label="Artifacts"
              active={activePanel === "artifacts"}
              badge={artifacts.length || undefined}
              onClick={() => setActivePanel("artifacts")}
            >
              <StackIcon />
            </ToolbarButton>
          </div>
        </header>

        <div className="notice-stack">
          {/* {bridgeMode !== "live" ? (
            <NoticeCard
              tone={bridgeMode === "missing" ? "error" : "info"}
              title={bridgeMode === "missing" ? "Desktop bridge missing" : "Mock mode active"}
              body={
                bridgeMode === "missing"
                  ? "The preload bridge did not attach, so the UI cannot talk to the desktop runtime."
                  : "This is a browser fallback for renderer work only. Real workspace actions require the Electron bridge."
              }
            />
          ) : null}

          {statusMessage ? <NoticeCard tone="warning" title="Status" body={statusMessage} /> : null}

          {approvals.length > 0 ? (
            <button className="notice-card notice-card-action" onClick={() => setActivePanel("approvals")}>
              <div className="notice-card-main">
                <strong>Approval required</strong>
                <p>
                  {approvals.length} pending action{approvals.length === 1 ? "" : "s"} need your decision before
                  the run can continue.
                </p>
              </div>
              <ShieldIcon />
            </button>
          ) : null}

          {latestRun && latestRun.status === "done" ? (
            <RunSummaryCard run={latestRun} />
          ) : null} */}
        </div>

        <div
          className="stage-scroll"
          ref={containerRef}
          onScroll={handleStageScroll}
          style={{ display: "grid", alignItems: "end" }}
        >
          {!hasStageContent ? (
            <div className="empty-stage">
              <div className="hero-mark">
                <CodexMarkIcon />
              </div>
              <h2>Let's build</h2>
              <button className="hero-project" onClick={() => setActivePanel("workspace")}>
                <span>{activeProjectLabel}</span>
                <ChevronDownIcon />
              </button>
              <p>
                {activeWorkspacePath
                  ? activeWorkspacePath
                  : "Choose a workspace folder, select a model, and describe what you want to build."}
              </p>
              {!isLlamaServerActive && (
                <div style={{ marginTop: 24, display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
                  <p style={{ fontSize: 13, color: "#8b949e", maxWidth: 400, textAlign: "center" }}>
                    The local AI server is not running. Start it to enable autonomous building and workspace intelligence.
                  </p>
                  {/*<button
                    className="hero-project"
                    style={{ background: "#238636", color: "#fff", borderColor: "#2ea043" }}
                    onClick={handleRestartLlama}
                  >
                    <ActivityIcon />
                    <span>Start AI Server</span>
                  </button> */}
                </div>
              )}
            </div>
          ) : (
            <div className="conversation-stage" style={{ width: "100%" }}>
              {latestRun ? (
                <RunActivityHeader
                  run={latestRun}
                  trace={latestRunTrace}
                  summary={latestRunSummary}
                  artifactCount={artifacts.filter((artifact) => artifact.runId === latestRun.id).length}
                  eventCount={timelineEvents.filter((event) => event.runId === latestRun.id).length}
                  approvalCount={approvals.filter((approval) => approval.runId === latestRun.id).length}
                  onCancel={() => void handleCancelRun(latestRun)}
                  onRetry={() => void handleRetryRun(latestRun)}
                  retryDisabled={hasActiveRun}
                />
              ) : null}
              <div className="event-feed" ref={eventFeedRef}>
                {visibleTimelineEvents.map((event) => (
                  <RunEventCard key={event.id} event={event} run={runs.find((run) => run.id === event.runId)} />
                ))}
                {hasActiveRun ? (
                  // <article className="run-event-card run-event-loading">
                  //   <div className="run-event-rail">
                  //     <span className="run-event-icon run-event-icon-active">
                  //       <ClockIcon />
                  //     </span>
                  //   </div>
                  //   <div className="run-event-main">
                  //     <header className="run-event-header">
                  //       <div>
                  //         <span className="run-event-kicker">System</span>
                  //         <strong>Listening for the next event</strong>
                  //       </div>
                  //     </header>
                  //     <div className="typing-indicator">
                  //       <span />
                  //       <span />
                  //       <span />
                  //     </div>
                  //   </div>
                  // </article>
                  // <div className="typing-indicator">
                  //   <span />
                  //   <span />
                  //   <span />
                  // </div>
                  <div className="typing-indicator">
                    <span />
                    <span />
                    <span />
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </div>

        {timelineEvents.length > 0 && !isEventFeedNearBottom ? (
          <div className="new-messages-wrap">
            <button className="mini-icon-button" onClick={jumpToLatestEvents} aria-label="New Messages">
              <DownArrowIcon />
            </button>
          </div>
        ) : null}

        <div className="composer-dock">
          <div className="stage-scroll" style={{ maxHeight: 200, padding: 6 }}>
            <div className="drawer-list">
              {approvals.map((approval) => (
                <article key={approval.id} className="approval-card"
                  style={{ paddingLeft: 8, paddingTop: 4, paddingBottom: 4, paddingRight: 8 }}>
                  <div className="approval-card-head">
                    <strong>{approval.title}</strong>
                    <span className={`risk-pill risk-pill-${approval.risk}`}>{approval.risk}</span>
                  </div>
                  <p style={{ margin: 0 }}>{approval.description}</p>
                  <div className="approval-meta">
                    <span>{approval.tool}</span>
                    <span>{approval.scope}</span>
                  </div>
                  <div className="drawer-actions">
                    <button className="ghost-button" onClick={() => handleResolveApproval(approval, false)}
                      style={{ background: 0, border: 0, padding: 2, fontSize: 14 }}>
                      No
                    </button>
                    <button className="ghost-button" onClick={() => handleResolveApproval(approval, true)}
                      style={{ background: 0, border: 0, padding: 2, fontSize: 14 }}>
                      Yes
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </div>

          <section className={`composer-card ${goal.trim() ? "composer-card-active" : ""}`}>
            {attachments.length > 0 && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8, paddingTop: 4 }}>
                {attachments.map((att, i) => (
                  <div key={i} className="attachment-chip">
                    {att.kind === "image" && att.data.startsWith("data:") ? (
                      <img src={att.data} alt={att.name} style={{ width: 40, height: 40, objectFit: "cover", borderRadius: 4 }} />
                    ) : (
                      <span className="attachment-icon">
                        {att.kind === "archive" ? "📦" : att.kind === "document" ? "📄" : "📎"}
                      </span>
                    )}
                    <span className="attachment-name">{att.name}</span>
                    <button className="mini-icon-button" onClick={() => handleRemoveAttachment(i)} style={{ fontSize: 12, padding: 2 }}>✕</button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              onKeyDown={(event) => {
                if (!hasActiveRun && event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault(); // prevent newline
                  handleRunState(); // your submit function
                }
              }}
              placeholder={
                selectedProject
                  ? "Ask CodeNoker anything, describe a feature, or request a review..."
                  : "Choose a workspace and describe what you want to build..."
              }
              style={{ resize: "none" }}
            />

            <div className="composer-toolbar">
              <div className="composer-controls" style={{ display: "none" }}>

                <label className="composer-select">
                  <SparklesIcon />
                  <select
                    value={selectedProviderId}
                    onChange={(event) => {
                      const providerId = event.target.value;
                      setSelectedProviderId(providerId);
                      const provider = snapshot.providers.find((entry) => entry.id === providerId);
                      setSelectedModel(provider?.defaultModel || "");
                    }}
                  >
                    {snapshot.providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="composer-select">
                  <StackIcon />
                  <select
                    className="composer-select"
                    value={selectedModel}
                    onChange={(event) => {
                      const model = event.target.value;
                      setSelectedModel(model);
                    }}
                  >
                    {discoveredModels.length ? (
                      <div className="model-chip-row">
                        {/* {discoveredModels.slice(0, 8).map((model) => (
                          <option key={model} value={model}>
                            {model}
                          </option>
                        ))} */}
                        {discoveredModels.map((model) => (
                          <option key={model} value={model}>
                            {model}
                          </option>
                        ))}
                      </div>
                    ) : (
                      <option key="default" value="default">
                        Default
                      </option>
                    )}
                  </select>
                </label>

                <input
                  value={selectedModel}
                  placeholder="Model id"
                  hidden
                  readOnly
                />
              </div>

              <div className="composer-actions">
                <button type="button" className="mini-icon-button attachment-btn" onClick={() => fileInputRef.current?.click()} title="Attach files (images, documents, data files)" aria-label="Attach files">
                  <AttachIcon />
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="image/*,.pdf,.doc,.docx,.csv,.json,.xml,.yaml,.yml,.txt,.md,.zip,.tar,.gz,.rar,.7z"
                  style={{ display: "none" }}
                  onChange={handleFileSelect}
                />
                &nbsp;
                <button
                  className="mini-icon-button"
                  // onClick={handleCreateRun}
                  onClick={handleRunState}
                  disabled={!hasActiveRun && !canStartRun}
                  aria-label={hasActiveRun ? "Stop" : "Send"}
                  // title={hasActiveRun ? "A run is already in progress" : "Send"}
                  title={hasActiveRun ? "Stop" : "Send"}
                >
                  {hasActiveRun ? <StopIcon /> :<SendIcon />}
                </button>
              </div>
            </div>

            <div className="composer-meta">
              <span>
                {selectedProvider ? `${selectedProvider.label} / ${effectiveModel || "choose model"}` : "Choose a provider"}
              </span>
              <span>
                {hasActiveRun
                  ? "Run in progress"
                  : approvals.length > 0
                    ? `${approvals.length} pending approval${approvals.length === 1 ? "" : "s"}`
                    : "Default permissions"}
              </span>
            </div>
          </section>
        </div>
      </section>

      <div
        className={`drawer-layer ${activePanel ? "drawer-layer-visible" : ""}`}
        onClick={() => setActivePanel(null)}
      >
        <aside
          className={`drawer-sheet ${activePanel ? "drawer-sheet-open" : ""}`}
          onClick={(event) => event.stopPropagation()}
        >
          <header className="drawer-header">
            <div>
              <p className="drawer-kicker">CodeNoker</p>
              <h2>{getDrawerTitle(activePanel)}</h2>
            </div>
            <button className="mini-icon-button" onClick={() => setActivePanel(null)} aria-label="Close panel">
              <CloseIcon />
            </button>
          </header>

          <div className="drawer-body">
            {activePanel === "workspace" ? (
              <section className="drawer-section">
                <div className="drawer-card">
                  <div className="drawer-card-head">
                    <strong>Selected workspace</strong>
                    {selectedProject ? (
                      <button className="text-button" onClick={handleOpenProject}>
                        Open folder
                      </button>
                    ) : null}
                  </div>
                  <p>{selectedProject?.name || "No project selected yet"}</p>
                  <span>{selectedProject?.workspacePath || workspacePath || "Choose a folder to begin."}</span>
                </div>

                <div className="drawer-grid">
                  <label className="drawer-field">
                    <span>Project name</span>
                    <input
                      value={projectName}
                      onChange={(event) => setProjectName(event.target.value)}
                      placeholder="Workspace label"
                    />
                  </label>
                  <label className="drawer-field drawer-field-wide">
                    <span>Workspace path</span>
                    <input
                      value={workspacePath}
                      onChange={(event) => setWorkspacePath(event.target.value)}
                      placeholder="Path:\\to\\workspace"
                    />
                  </label>
                </div>

                <div className="drawer-actions">
                  <button className="ghost-button" onClick={handleBrowseWorkspace}>
                    Browse folder
                  </button>
                  <button onClick={handleCreateProject}>Add project</button>
                </div>

              </section>
            ) : null}

            {activePanel === "llama" ? (
              <section className="drawer-section">
                {/*<header className="drawer-header">
                  <div className="drawer-header-title">
                    <ActivityIcon />
                    <h3>Local AI Server Progress</h3>
                  </div>
                  <button className="mini-icon-button" onClick={() => setActivePanel(null)}>
                    <CloseIcon />
                  </button>
                </header>*/}

                <div className="drawer-section-head">
                  <span>Model Management</span>
                </div>

                <div className="drawer-grid" style={{ marginBottom: "16px" }}>
                   <div className="drawer-field drawer-field-wide">
                    <span>Models Folder</span>
                    <div style={{ display: "flex", gap: "8px" }}>
                      <input
                        style={{ flex: 1 }}
                        value={settingsForm.modelsDir}
                        readOnly
                        placeholder="Default app-data/models"
                      />
                      <button className="ghost-button" onClick={handlePickModelsDir}>Select Folder</button>
                    </div>
                  </div>
                </div>

                {/* <div className="drawer-grid" style={{ marginBottom: "16px" }}>
                   <div className="drawer-field drawer-field-wide">
                    <span>Download Model from URL</span>
                    <div style={{ display: "flex", gap: "8px" }}>
                      <input
                        style={{ flex: 1 }}
                        value={modelUrl}
                        onChange={(e) => setModelUrl(e.target.value)}
                        placeholder="https://huggingface.co/.../model.gguf"
                      />
                      <button onClick={handleDownloadModel}>Download</button>
                    </div>
                  </div>
                </div> */}

                {/* Object.values(activeDownloads).length > 0 && (
                  <div className="drawer-list" style={{ marginBottom: "16px" }}>
                    {Object.values(activeDownloads).map(dl => {
                      const prog = downloadProgress[dl.id] || { downloadedBytes: dl.downloadedBytes, totalBytes: dl.totalBytes, speed: 0 };
                      const percent = prog.totalBytes > 0 ? (prog.downloadedBytes / prog.totalBytes) * 100 : 0;
                      return (
                        <div key={dl.id} className="artifact-card" style={{ padding: "12px" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "8px" }}>
                            <strong>{dl.fileName}</strong>
                            <span>{prog.status || dl.status}</span>
                          </div>
                          <div style={{ height: "4px", background: "#30363d", borderRadius: "2px", overflow: "hidden", marginBottom: "8px" }}>
                            <div style={{ height: "100%", background: "#238636", width: `${percent}%`, transition: "width 0.3s" }} />
                          </div>
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "11px", color: "#8b949e" }}>
                            <span>{(prog.downloadedBytes / 1024 / 1024).toFixed(1)} MB / {(prog.totalBytes / 1024 / 1024).toFixed(1)} MB</span>
                            <span>{(prog.speed / 1024 / 1024).toFixed(2)} MB/s</span>
                          </div>
                          <div className="drawer-actions" style={{ marginTop: "8px" }}>
                            {dl.status === "downloading" ? (
                              <button className="ghost-button" onClick={() => desktopApi.pauseDownload(dl.id)}>Pause</button>
                            ) : dl.status === "paused" ? (
                              <button className="ghost-button" onClick={() => desktopApi.resumeDownload(dl.id)}>Resume</button>
                            ) : null}
                            <button className="ghost-button" onClick={() => desktopApi.cancelDownload(dl.id)}>Cancel</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) */}

                <div className="drawer-grid" style={{ marginBottom: "16px" }}>
                  <label className="drawer-field drawer-field-wide">
                    <span>Main Model (--model)</span>
                    <select
                      onChange={(e) => handleSelectLocalModel(e.target.value)}
                      value={llamaArgs[llamaArgs.indexOf("--model") + 1] || ""}
                      style={{ width: "100%", background: "#161b22", color: "#e6edf3", border: "1px solid #30363d", borderRadius: "6px", padding: "8px" }}
                    >
                      <option value="">Select a model...</option>
                      {localModels.map(m => (
                        <option key={m.path} value={m.path}>{m.name}</option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="drawer-grid" style={{ marginBottom: "16px" }}>
                  <label className="drawer-field drawer-field-wide">
                    <span>Multimodal Projector (--mmproj)</span>
                    <select
                      onChange={(e) => handleSelectMmprojModel(e.target.value)}
                      value={llamaArgs[llamaArgs.indexOf("--mmproj") + 1] || ""}
                      style={{ width: "100%", background: "#161b22", color: "#e6edf3", border: "1px solid #30363d", borderRadius: "6px", padding: "8px" }}
                    >
                      <option value="">Select mmproj...</option>
                      {localModels.map(m => (
                        <option key={m.path} value={m.path}>{m.name}</option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="drawer-section-head">
                  <span>Server Configuration</span>
                </div>

                <div className="drawer-grid" style={{ marginBottom: "16px" }}>
                  <label className="drawer-field drawer-field-wide">
                    <span>Server Command Arguments</span>
                    <div style={{ background: "#0d1117", padding: "12px", borderRadius: "8px", border: "1px solid #30363d" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                        <thead>
                          <tr style={{ textAlign: "left", color: "#8b949e", borderBottom: "1px solid #30363d" }}>
                            <th style={{ padding: "8px", fontWeight: 500 }}>Option</th>
                            <th style={{ padding: "8px", fontWeight: 500 }}>Value</th>
                            <th style={{ padding: "8px", width: "40px" }}></th>
                          </tr>
                        </thead>
                        <tbody>
                          {llamaArgPairs.map((pair) => (
                            <tr key={pair.index} style={{ borderBottom: "1px solid #21262d" }}>
                              <td style={{ padding: "4px" }}>
                                <input
                                  value={pair.flag}
                                  onChange={(e) => {
                                    const newArgs = [...llamaArgs];
                                    newArgs[pair.index] = e.target.value;
                                    setLlamaArgs(newArgs);
                                  }}
                                  placeholder="--flag"
                                  style={{ background: "#161b22", color: "#e6edf3", border: "1px solid #30363d", borderRadius: "4px", padding: "4px 8px", width: "100%" }}
                                />
                              </td>
                              <td style={{ padding: "4px" }}>
                                <input
                                  value={pair.value}
                                  onChange={(e) => {
                                    const newArgs = [...llamaArgs];
                                    newArgs[pair.index + 1] = e.target.value;
                                    setLlamaArgs(newArgs);
                                  }}
                                  placeholder="value"
                                  style={{ background: "#161b22", color: "#e6edf3", border: "1px solid #30363d", borderRadius: "4px", padding: "4px 8px", width: "100%" }}
                                />
                              </td>
                              <td style={{ padding: "4px", textAlign: "center" }}>
                                <button
                                  className="mini-icon-button"
                                  onClick={() => handleRemoveArgPair(pair.index)}
                                  title="Remove argument"
                                  style={{ color: "#f85149" }}
                                >
                                  <TrashIcon />
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <div style={{ width: "100%", display: "flex", gap: "8px", marginTop: "12px", alignItems: "center" }}>
                        <button
                          className="ghost-button"
                          onClick={() => setLlamaArgs([...llamaArgs, "", ""])}
                          style={{ fontSize: "12px" }}
                        >
                          + Add Argument Pair
                        </button>
                        <div style={{ flex: 1 }} />
                        {!isLlamaServerActive ? (
                          <button onClick={handleRestartLlama} className="ghost-button" style={{ background: "#238636", color: "#fff", borderColor: "#2ea043" }}>
                            Start Server
                          </button>
                        ) : (
                          <button onClick={handleStopLlama} className="ghost-button" style={{ background: "#da3633", color: "#fff", borderColor: "#f85149" }}>
                            Unload Model
                          </button>
                        )}
                      </div>
                    </div>
                  </label>
                </div>

                <div
                  className="llama-terminal"
                  ref={llamaTerminalRef}
                  style={{
                    background: "#000",
                    color: "#0f0",
                    padding: "16px",
                    fontFamily: "monospace",
                    fontSize: "12px",
                    height: "400px",
                    overflowY: "auto",
                    whiteSpace: "pre-wrap",
                    borderRadius: "8px",
                    border: "1px solid #333"
                  }}
                >
                  {llamaLogs.map((log, i) => (
                    <div key={i}>{log}</div>
                  ))}
                  {llamaLogs.length === 0 && <div style={{ color: "#666" }}>Waiting for llama server logs...</div>}
                </div>
              </section>
            ) : null}

            {activePanel === "providers" ? (
              <section className="drawer-section">
                <div className="drawer-grid">
                  <label className="drawer-field">
                    <span>Provider label</span>
                    <input
                      value={providerForm.label}
                      onChange={(event) =>
                        setProviderForm((current) => ({ ...current, label: event.target.value }))
                      }
                      placeholder="My local model"
                    />
                  </label>
                  <label className="drawer-field">
                    <span>Kind</span>
                    <select
                      value={providerForm.kind}
                      onChange={(event) =>
                        setProviderForm((current) => ({
                          ...current,
                          kind: event.target.value as ProviderProfile["kind"]
                        }))
                      }
                    >
                      {providerKinds.map((kind) => (
                        <option key={kind.value} value={kind.value}>
                          {kind.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="drawer-field drawer-field-wide">
                    <span>Endpoint</span>
                    <input
                      value={providerForm.endpoint}
                      onChange={(event) =>
                        setProviderForm((current) => ({ ...current, endpoint: event.target.value }))
                      }
                      placeholder="http://localhost:1234/v1"
                    />
                  </label>
                  <label className="drawer-field">
                    <span>Default model</span>
                    <input
                      value={providerForm.defaultModel}
                      onChange={(event) =>
                        setProviderForm((current) => ({ ...current, defaultModel: event.target.value }))
                      }
                      placeholder="Optional"
                    />
                  </label>
                  <label className="drawer-field">
                    <span>API key env var</span>
                    <input
                      value={providerForm.apiKeyRef}
                      onChange={(event) =>
                        setProviderForm((current) => ({ ...current, apiKeyRef: event.target.value }))
                      }
                      placeholder="OPENAI_API_KEY"
                    />
                  </label>
                </div>

                <div className="drawer-actions">
                  <button onClick={handleSaveProvider}>Save provider</button>
                </div>
                <input type="hidden" value={providerForm.id} />

                {providerTestMessage ? <p className="panel-note">{providerTestMessage}</p> : null}

                <div className="drawer-section-head">
                  <span>Default settings</span>
                  <span>Persistent</span>
                </div>

                <div className="drawer-grid">
                  <label className="drawer-field drawer-field-wide">
                    <span>Python path</span>
                    <input
                      value={settingsForm.pythonPath}
                      onChange={(event) =>
                        setSettingsForm((current) => ({ ...current, pythonPath: event.target.value }))
                      }
                      placeholder="python"
                    />
                  </label>
                  <label className="drawer-field">
                    <span>Editor</span>
                    <select
                      value={settingsForm.preferredEditor}
                      onChange={(event) =>
                        setSettingsForm((current) => ({
                          ...current,
                          preferredEditor: event.target.value as Project["preferredEditor"]
                        }))
                      }
                    >
                      <option value="vscode">VS Code</option>
                      <option value="cursor">Cursor</option>
                      <option value="windsurf">Windsurf</option>
                      <option value="other">Other</option>
                    </select>
                  </label>
                  <label className="drawer-field">
                    <span>Approvals</span>
                    <select
                      value={settingsForm.approvalPolicy}
                      onChange={(event) =>
                        setSettingsForm((current) => ({
                          ...current,
                          approvalPolicy: event.target.value as NonNullable<Snapshot["settings"]["approvalPolicy"]>
                        }))
                      }
                    >
                      <option value="manual">Manual</option>
                      <option value="trusted-workspace">Autonomous (trusted workspace)</option>
                    </select>
                  </label>
                  <label className="drawer-field">
                    <span>Cached web</span>
                    <select
                      value={settingsForm.cachedWebAccess}
                      onChange={(event) =>
                        setSettingsForm((current) => ({
                          ...current,
                          cachedWebAccess: event.target.value as Snapshot["settings"]["cachedWebAccess"]
                        }))
                      }
                    >
                      <option value="disabled">Disabled</option>
                      <option value="manual">Manual</option>
                      <option value="enabled">Enabled</option>
                    </select>
                  </label>
                </div>

                <div className="drawer-actions">
                  <button className="ghost-button" onClick={handleSaveSettings}>
                    Save default settings
                  </button>
                </div>

                <div className="drawer-section-head">
                  <span>Available providers ({snapshot.providers.length})</span>
                </div>

                <div className="drawer-list">
                  {snapshot.providers.map((provider) => (
                    <article
                      key={provider.id}
                      className={`provider-card ${provider.id === selectedProviderId ? "provider-card-active" : ""}`}
                    >
                      <div className="provider-card-head">
                        <div>
                          <strong>{provider.label}</strong>
                          <span> - {provider.defaultModel || "No default model yet"}</span>
                        </div>
                        <span className="provider-kind">{humanizeProviderKind(provider.kind)}</span>
                      </div>
                      <p>{provider.endpoint}</p>
                      <div className="drawer-actions">
                        <button className="ghost-button" onClick={() => handleUseProvider(provider)}>
                          Use
                        </button>
                        <button className="ghost-button" onClick={() => handleProviderTest(provider.id)}>
                          Test
                        </button>
                        <button className="ghost-button" onClick={() => {
                          setProviderForm(({
                            id: provider.id,
                            label: provider.label,
                            endpoint: provider.endpoint,
                            defaultModel: provider.defaultModel,
                            kind: provider.kind,
                            apiKeyRef: provider.apiKeyRef || ""
                          }));
                          document.querySelector(".drawer-body")?.scrollTo({
                            top: 0,
                            behavior: "smooth",
                          });
                        }}>
                          Edit
                        </button>
                        <button className="ghost-button" onClick={() => handleDeleteProvider(provider.id)}>
                          Delete
                        </button>
                      </div>
                      {providerModels[provider.id]?.length ? (
                        <div className="composer-model-row">
                          {providerModels[provider.id].slice(0, 8).map((model) => (
                            <button
                              key={`${provider.id}-${model}`}
                              className={`model-chip ${selectedProviderId === provider.id && effectiveModel === model ? "model-chip-active" : ""}`}
                              onClick={() => handleUseProvider(provider, model)}
                            >
                              {model}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </article>
                  ))}
                </div>
              </section>
            ) : null}

            {activePanel === "approvals" ? (
              <section className="drawer-section">
                <div className="drawer-section-head">
                  <span>Pending approvals</span>
                  <span>{approvals.length}</span>
                </div>
                <div className="drawer-list">
                  {approvals.length === 0 ? (
                    <div className="drawer-empty">
                      No approvals are waiting right now. Write and shell actions will appear here during runs.
                    </div>
                  ) : null}
                  {approvals.map((approval) => (
                    <article key={approval.id} className="approval-card">
                      <div className="approval-card-head">
                        <strong>{approval.title}</strong>
                        <span className={`risk-pill risk-pill-${approval.risk}`}>{approval.risk}</span>
                      </div>
                      <p>{approval.description}</p>
                      <div className="approval-meta">
                        <span>{approval.tool}</span>
                        <span>{approval.scope}</span>
                      </div>
                      <div className="drawer-actions">
                        <button className="ghost-button" onClick={() => handleResolveApproval(approval, false)}>
                          Reject
                        </button>
                        <button onClick={() => handleResolveApproval(approval, true)}>Approve</button>
                      </div>
                    </article>
                  ))}
                </div>
              </section>
            ) : null}

            {activePanel === "filetree" ? (
              <WorkspaceIntelligencePanel
                context={selectedProjectContext}
                fileInsights={selectedFileInsights}
                contextUpdates={selectedContextUpdates}
                executionTraces={selectedExecutionTraces}
                runSummaries={selectedRunSummaries}
                historicalKnowledge={selectedHistoricalKnowledge}
                rollbackSnapshots={selectedRollbackSnapshots}
                latestChangedFiles={latestContextUpdate?.changedFiles || []}
              />
            ) : null}

            {activePanel === "artifacts" ? (
              <section className="drawer-section">
                <div className="drawer-section-head">
                  <span>Artifacts</span>
                  <span>{artifacts.length}</span>
                </div>
                <label className="drawer-search">
                  <SearchIcon />
                  <input
                    value={artifactSearch}
                    onChange={(event) => setArtifactSearch(event.target.value)}
                    placeholder="Search artifacts"
                  />
                </label>
                <div className="drawer-list">
                  {artifacts.length === 0 ? (
                    <div className="drawer-empty">
                      Generated plans, notes, diffs, and logs will show up here for the selected thread.
                    </div>
                  ) : null}
                  {artifacts.map((artifact) => (
                    <ArtifactCard key={artifact.id} artifact={artifact} />
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        </aside>
      </div>
    </div>
  );
}

function ToolbarButton({
  active,
  badge,
  children,
  disabled,
  label,
  onClick
}: {
  active: boolean;
  badge?: number;
  children: ReactNode;
  disabled?: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      className={`toolbar-button ${active ? "toolbar-button-active" : ""}`}
      onClick={onClick}
      title={label}
      aria-label={label}
      disabled={disabled}
    >
      {children}
      {badge ? <span className="toolbar-badge">{badge}</span> : null}
    </button>
  );
}

function NoticeCard({
  body,
  title,
  tone
}: {
  body: string;
  title: string;
  tone: "info" | "warning" | "error";
}) {
  return (
    <article className={`notice-card notice-card-${tone}`}>
      <strong>{title}</strong>
      <p>{body}</p>
    </article>
  );
}

function RunSummaryCard({ run }: { run: Run }) {
  return (
    <article className="run-summary-card">
      <header>
        <span className={`status-chip status-chip-${run.status}`}>{run.status}</span>
        <time>{formatClock(run.updatedAt)}</time>
      </header>
      <strong>{humanizeMode(run.mode)}</strong>
      <p>{run.goal}</p>
      <footer>
        <span>{humanizeStage(run.stage)}</span>
        <span>{run.model || "No model"}</span>
      </footer>
    </article>
  );
}

function ArtifactCard({ artifact }: { artifact: Artifact }) {
  return (
    <article className="artifact-card">
      <header>
        <div>
          <strong>{artifact.label}</strong>
          <span>{artifact.kind}</span>
        </div>
        <time>{formatClock(artifact.createdAt)}</time>
      </header>
      <pre>{artifact.content}</pre>
    </article>
  );
}

function RunActivityHeader({
  approvalCount,
  artifactCount,
  eventCount,
  onCancel,
  onRetry,
  retryDisabled,
  run,
  summary,
  trace
}: {
  approvalCount: number;
  artifactCount: number;
  eventCount: number;
  onCancel: () => void;
  onRetry: () => void;
  retryDisabled: boolean;
  run: Run;
  summary?: RunSummaryRecord;
  trace?: ExecutionTrace;
}) {
  const progress = getRunProgressPercent(run);
  const changedFileCount = trace?.changedFiles.length || 0;
  const commandCount = trace?.commands.length || 0;

  return (
    <article className="run-activity-header">
      <header className="run-activity-titlebar">
        <div>
          <span className={`status-chip status-chip-${run.status}`}>{/*run.status*/}
          <div className="run-activity-metrics">
            <span>{humanizeStage(run.stage)}</span>
            <span>{eventCount} events</span>
            <span>{changedFileCount} files</span>
            <span>{commandCount} commands</span>
            <span>{artifactCount} artifacts</span>
            {approvalCount ? <span>{approvalCount} approvals</span> : null}
          </div>
          </span>
          <h2>{run.goal}</h2>
        </div>
        {run.status === "queued" || run.status === "running" || run.status === "waiting_approval" ? (
          <button className="ghost-button" onClick={onCancel}>
            Stop
          </button>
        ) : run.status === "done" || run.status === "error" || run.status === "cancelled" ? (
          <button className="ghost-button" onClick={onRetry} disabled={retryDisabled}>
            Retry
          </button>
        ) : null}
      </header>

      <div className="run-progress-track" aria-hidden="true">
        <span style={{ width: `${progress}%` }} />
      </div>

      {/* <div className="run-activity-metrics">
        <span>{humanizeStage(run.stage)}</span>
        <span>{eventCount} events</span>
        <span>{changedFileCount} files</span>
        <span>{commandCount} commands</span>
        <span>{artifactCount} artifacts</span>
        {approvalCount ? <span>{approvalCount} approvals</span> : null}
      </div> */}

      {/* {summary ? (
        <p className="run-activity-summary">{summary.overview}</p>
      ) : null} */}
    </article>
  );
}

function RunEventCard({ event, run }: { event: RunEvent; run?: Run }) {
  const parsed = parseRunEventMessage(event.message);
  const hasDiff = eventHasDiff(event.message);
  const tone = getEventTone(event);
  const headline = parsed.headline || (event.kind === "goal" ? run?.goal : humanizeEventKind(event.kind)) || "Run event";
  const visibleDetails = parsed.details.slice(0, 5);
  const hiddenDetails = parsed.details.slice(5);

  return (
    <article className={`run-event-card run-event-card-${event.source} run-event-${tone} run-event-source-${event.source} run-event-kind-${event.kind}`}>
      {/* <div className="run-event-rail"> */}
        {/* <span className={`run-event-icon run-event-icon-${tone}`}>{renderEventIcon(event, tone)}</span> */}
      {/* </div> */}
      <div className={`run-event-main`}>
        <header className="run-event-header">
          <div>
            {/* <span className="run-event-kicker">
              {humanizeSource(event.source)} / {humanizeEventKind(event.kind)}
            </span> */}
            <strong>{headline}</strong>
          </div>
          <time>{formatClock(event.timestamp)}</time>
        </header>

        {visibleDetails.length ? (
          <ul className="run-event-details-list">
            {visibleDetails.map((detail, index) => (
              <li key={`${event.id}-${index}`}>{detail}</li>
            ))}
            {hiddenDetails.map((detail, index) => (
              <li key={`${event.id}-hidden-${index}`}>{detail}</li>
            ))}
          </ul>
        ) : null}

        {/* {hiddenDetails.length ? (
          <details className="run-event-more">
            <summary>{hiddenDetails.length} more</summary>
            <ul className="run-event-details-list">
              {hiddenDetails.map((detail, index) => (
                <li key={`${event.id}-hidden-${index}`}>{detail}</li>
              ))}
            </ul>
          </details>
        ) : null} */}

        {hasDiff ? (
          <div className="run-event-code">
            <DiffMessageRenderer message={event.message} />
          </div>
        ) : null}

        {/* {event.kind === "stream" ? (
          <div className="run-event-stream-pulse" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
        ) : null} */}
      </div>
    </article>
  );
}

function WorkspaceIntelligencePanel({
  context,
  contextUpdates,
  executionTraces,
  fileInsights,
  historicalKnowledge,
  latestChangedFiles,
  rollbackSnapshots,
  runSummaries
}: {
  context?: ProjectContext;
  contextUpdates: Snapshot["contextUpdates"];
  executionTraces: ExecutionTrace[];
  fileInsights: FileInsight[];
  historicalKnowledge: Snapshot["historicalKnowledge"];
  latestChangedFiles: string[];
  rollbackSnapshots: Snapshot["rollbackSnapshots"];
  runSummaries: RunSummaryRecord[];
}) {
  const entryFiles = fileInsights.filter((insight) => insight.isEntryPoint).length;
  const coreFiles = fileInsights.filter((insight) => insight.isCoreModule).length;
  const latestTrace = executionTraces[0];
  const changedFiles = Array.from(new Set([...latestChangedFiles, ...(latestTrace?.changedFiles || [])]));

  return (
    <section className="drawer-section">
      <div className="drawer-section-head">
        <span>Project map</span>
        <span>{fileInsights.length} files</span>
      </div>

      {context ? (
        <article className="intelligence-card">
          <header className="intelligence-card-head">
            <strong>{context.summary}</strong>
            <time>{formatRelativeTime(context.updatedAt)}</time>
          </header>
          <p>{context.purpose}</p>
          {context.techStack.length ? (
            <div className="intelligence-chip-row">
              {context.techStack.map((item) => (
                <span key={item}>{item}</span>
              ))}
            </div>
          ) : null}
        </article>
      ) : (
        <div className="drawer-empty">Project intelligence will appear after the first run indexes the workspace.</div>
      )}

      <div className="intelligence-stat-grid">
        <MiniStat label="Entry" value={entryFiles} />
        <MiniStat label="Core" value={coreFiles} />
        <MiniStat label="Updates" value={contextUpdates.length} />
        <MiniStat label="Traces" value={executionTraces.length} />
      </div>

      {fileInsights.length ? (
        <article className="intelligence-card">
          <header className="intelligence-card-head">
            <strong>Files</strong>
            <span>{changedFiles.length} changed</span>
          </header>
          <WorkspaceFileTree files={fileInsights.map((insight) => insight.path)} changedFiles={changedFiles} />
        </article>
      ) : null}

      {executionTraces.length ? (
        <>
          <div className="drawer-section-head">
            <span>Execution traces</span>
            <span>{executionTraces.length}</span>
          </div>
          <div className="drawer-list">
            {executionTraces.map((trace) => (
              <ExecutionTraceCard key={trace.id} trace={trace} />
            ))}
          </div>
        </>
      ) : null}

      {runSummaries.length ? (
        <>
          <div className="drawer-section-head">
            <span>Run summaries</span>
            <span>{runSummaries.length}</span>
          </div>
          <div className="drawer-list">
            {runSummaries.map((summary) => (
              <RunMemoryCard key={summary.id} summary={summary} />
            ))}
          </div>
        </>
      ) : null}

      {historicalKnowledge.length ? (
        <>
          <div className="drawer-section-head">
            <span>Learned patterns</span>
            <span>{historicalKnowledge.length}</span>
          </div>
          <div className="drawer-list">
            {historicalKnowledge.map((entry) => (
              <article key={entry.id} className="intelligence-card">
                <header className="intelligence-card-head">
                  <strong>{entry.goal}</strong>
                  <time>{formatRelativeTime(entry.updatedAt)}</time>
                </header>
                <p>{entry.summary}</p>
                <CompactList items={entry.solutionPatterns} limit={3} />
              </article>
            ))}
          </div>
        </>
      ) : null}

      {rollbackSnapshots.length ? (
        <>
          <div className="drawer-section-head">
            <span>Rollback snapshots</span>
            <span>{rollbackSnapshots.length}</span>
          </div>
          <div className="drawer-list">
            {rollbackSnapshots.map((snapshot) => (
              <article key={snapshot.id} className="intelligence-card">
                <header className="intelligence-card-head">
                  <strong>{snapshot.files.length} files captured</strong>
                  <time>{formatRelativeTime(snapshot.updatedAt)}</time>
                </header>
                <CompactList items={snapshot.files.map((file) => file.path)} limit={4} />
              </article>
            ))}
          </div>
        </>
      ) : null}
    </section>
  );
}

function MiniStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="mini-stat">
      <strong>{value}</strong>
      <span>{label}</span>
    </div>
  );
}

interface WorkspaceTreeNode {
  name: string;
  path: string;
  children: Map<string, WorkspaceTreeNode>;
  isFile: boolean;
}

function WorkspaceFileTree({ files, changedFiles }: { files: string[]; changedFiles: string[] }) {
  const tree = useMemo(() => buildWorkspaceTree(files), [files]);
  const changed = useMemo(
    () => new Set(changedFiles.map((file) => normalizeWorkspaceTreePath(file))),
    [changedFiles]
  );
  const [expanded, setExpanded] = useState<Set<string>>(new Set(["", "apps", "src", "packages"]));

  const toggle = (path: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const isChanged = (path: string) => {
    const normalizedPath = normalizeWorkspaceTreePath(path);
    return changed.has(normalizedPath) || [...changed].some((entry) => entry.startsWith(`${normalizedPath}/`));
  };

  const renderNode = (node: WorkspaceTreeNode, depth: number): ReactNode[] => {
    return [...node.children.values()]
      .sort((left, right) => Number(left.isFile) - Number(right.isFile) || left.name.localeCompare(right.name))
      .flatMap((child) => {
        if (child.isFile) {
          return [(
            <div
              key={child.path}
              className={`workspace-tree-row ${isChanged(child.path) ? "workspace-tree-row-changed" : ""}`}
              style={{ paddingLeft: depth * 14 }}
            >
              <span>{isChanged(child.path) ? "*" : "-"}</span>
              <span>{child.name}</span>
            </div>
          )];
        }

        const isOpen = expanded.has(child.path);
        return [(
          <div key={child.path}>
            <button
              type="button"
              className="workspace-tree-folder"
              style={{ paddingLeft: depth * 14 }}
              onClick={() => toggle(child.path)}
            >
              <span>{isOpen ? "v" : ">"}</span>
              <span>{child.name}/</span>
            </button>
            {isOpen ? renderNode(child, depth + 1) : null}
          </div>
        )];
      });
  };

  return <div className="workspace-tree">{renderNode(tree, 0)}</div>;
}

function ExecutionTraceCard({ trace }: { trace: ExecutionTrace }) {
  const latestCommand = trace.commands[trace.commands.length - 1];

  return (
    <article className="intelligence-card">
      <header className="intelligence-card-head">
        <strong>{trace.task}</strong>
        <time>{formatRelativeTime(trace.updatedAt)}</time>
      </header>
      <div className="intelligence-chip-row">
        <span>{trace.changedFiles.length} files</span>
        <span>{trace.commands.length} commands</span>
        <span>{trace.artifacts.length} artifacts</span>
      </div>
      {latestCommand ? (
        <p>
          {latestCommand.success ? "Passed" : "Failed"}: {latestCommand.command}
        </p>
      ) : null}
      <CompactList items={trace.changedFiles} limit={4} />
    </article>
  );
}

function RunMemoryCard({ summary }: { summary: RunSummaryRecord }) {
  return (
    <article className="intelligence-card">
      <header className="intelligence-card-head">
        <strong>{summary.overview}</strong>
        <time>{formatRelativeTime(summary.updatedAt)}</time>
      </header>
      <CompactList items={[...summary.whatBuilt, ...summary.remainingWork]} limit={4} />
    </article>
  );
}

function CompactList({ items, limit }: { items: string[]; limit: number }) {
  const visible = items.filter(Boolean).slice(0, limit);
  const hidden = Math.max(0, items.filter(Boolean).length - visible.length);

  if (visible.length === 0) {
    return null;
  }

  return (
    <div className="compact-list">
      {visible.map((item) => (
        <span key={item}>{item}</span>
      ))}
      {hidden ? <span>+{hidden} more</span> : null}
    </div>
  );
}

function renderSuggestionIcon(icon: "build" | "write" | "plan") {
  if (icon === "build") {
    return <BuildIcon />;
  }

  if (icon === "write") {
    return <DocumentIcon />;
  }

  return <EditIcon />;
}

function getDrawerTitle(activePanel: PanelKey): string {
  if (activePanel === "workspace") {
    return "Workspace";
  }

  if (activePanel === "providers") {
    return "Providers and settings";
  }

  if (activePanel === "approvals") {
    return "Approvals";
  }

  if (activePanel === "artifacts") {
    return "Artifacts";
  }

  if (activePanel === "filetree") {
    return "Workspace intelligence";
  }

  if (activePanel === "llama") {
      return "Local AI Server";
  }

  return "Panel";
}

function formatBridgeLabel(mode: typeof bridgeMode): string {
  if (mode === "live") {
    return "Live bridge";
  }

  if (mode === "mock") {
    return "Mock bridge";
  }

  return "Bridge missing";
}

function getProjectActivityTime(projectId: string, snapshot: Snapshot): number {
  const project = snapshot.projects.find((entry) => entry.id === projectId);
  const threadTimes = snapshot.threads
    .filter((thread) => thread.projectId === projectId)
    .map((thread) => Date.parse(thread.updatedAt));

  return Math.max(Date.parse(project?.updatedAt || "0"), ...threadTimes, 0);
}

function humanizeMode(mode: Run["mode"]): string {
  if (mode === "ask") {
    return "Ask";
  }

  if (mode === "code") {
    return "Code";
  }

  return "Review";
}

function humanizeStage(stage: Run["stage"]): string {
  return stage.replace(/_/g, " ");
}

function humanizeSource(source: RunEvent["source"]): string {
  if (source === "pm") {
    return "PM";
  }

  if (source === "qa") {
    return "QA";
  }

  return source.charAt(0).toUpperCase() + source.slice(1);
}

function humanizeEventKind(kind: RunEvent["kind"]): string {
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

function sortFileInsights(left: FileInsight, right: FileInsight): number {
  const leftScore = getFileInsightScore(left);
  const rightScore = getFileInsightScore(right);
  return rightScore - leftScore || left.path.localeCompare(right.path);
}

function getFileInsightScore(insight: FileInsight): number {
  let score = 0;
  if (insight.isEntryPoint) score += 100;
  if (insight.isCoreModule) score += 80;
  if (insight.role === "config") score += 60;
  if (insight.role === "docs") score += 30;
  if (insight.role === "test") score += 20;
  return score;
}

function buildWorkspaceTree(files: string[]): WorkspaceTreeNode {
  const root: WorkspaceTreeNode = { name: "", path: "", children: new Map(), isFile: false };

  for (const file of files) {
    const normalizedPath = normalizeWorkspaceTreePath(file);
    if (!normalizedPath) continue;

    const parts = normalizedPath.split("/").filter(Boolean);
    let current = root;

    parts.forEach((part, index) => {
      const childPath = parts.slice(0, index + 1).join("/");
      const isFile = index === parts.length - 1;
      let child = current.children.get(part);

      if (!child) {
        child = {
          name: part,
          path: childPath,
          children: new Map(),
          isFile
        };
        current.children.set(part, child);
      }

      if (isFile) {
        child.isFile = true;
      }

      current = child;
    });
  }

  return root;
}

function normalizeWorkspaceTreePath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.?\//, "").trim();
}

function getRunProgressPercent(run: Run): number {
  const stageOrder: Run["stage"][] = [
    "intake",
    "spec",
    "architecture",
    "planning",
    "execution",
    "review",
    "qa",
    "done"
  ];

  if (run.status === "done") {
    return 100;
  }

  if (run.status === "error" || run.status === "cancelled") {
    return Math.max(12, ((stageOrder.indexOf(run.stage) + 1) / stageOrder.length) * 100);
  }

  const index = Math.max(0, stageOrder.indexOf(run.stage));
  return Math.max(8, Math.round(((index + 0.45) / stageOrder.length) * 100));
}

function parseRunEventMessage(message: string): { headline: string; details: string[] } {
  const lines = message
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return { headline: "", details: [] };
  }

  return {
    headline: lines[0],
    details: lines.slice(1).map((line) => line.replace(/^[-*]\s+/, ""))
  };
}

function eventHasDiff(message: string): boolean {
  return /^diff --git|^\+\+\+ (b\/)|^File:/m.test(message);
}

function getEventTone(event: RunEvent): "active" | "success" | "warning" | "danger" | "decision" | "stream" | "neutral" {
  const message = event.message.toLowerCase();

  if (event.kind === "stream") {
    return "stream";
  }

  if (/failed|error|blocked|rejected|unavailable|stopped|cancelled/.test(message)) {
    return "danger";
  }

  if (/completed|passed|done|wrote|prepared|captured|granted|ready/.test(message)) {
    return "success";
  }

  if (/waiting|approval|required/.test(message) || event.kind === "approval") {
    return "warning";
  }

  if (event.kind === "decision") {
    return "decision";
  }

  if (/running|starting|working|drafting|inspecting|reviewing|planning|generating/.test(message)) {
    return "active";
  }

  return "neutral";
}

function renderEventIcon(
  event: RunEvent,
  tone: "active" | "success" | "warning" | "danger" | "decision" | "stream" | "neutral"
) {
  if (tone === "success") {
    return <CheckIcon />;
  }

  if (tone === "danger") {
    return <AlertIcon />;
  }

  if (tone === "warning") {
    return <ShieldIcon />;
  }

  if (tone === "decision") {
    return <SparklesIcon />;
  }

  if (tone === "stream") {
    return <ClockIcon />;
  }

  if (event.kind === "goal") {
    return <SendIcon />;
  }

  return <ActivityIcon />;
}

function upsertRunEvent(events: RunEvent[], event: RunEvent): RunEvent[] {
  if (event.kind === "stream" && !event.message.trim()) {
    return events.filter((entry) => entry.id !== event.id);
  }

  const index = events.findIndex((entry) => entry.id === event.id);

  if (index === -1) {
    return [...events, event];
  }

  const nextEvents = [...events];
  nextEvents[index] = event;
  return nextEvents;
}

function humanizeProviderKind(kind: ProviderProfile["kind"]): string {
  return providerKinds.find((entry) => entry.value === kind)?.label || kind;
}

function formatClock(timestamp: string): string {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit"
  });
}

function formatRelativeTime(timestamp: string): string {
  const delta = Date.now() - Date.parse(timestamp);
  const minutes = Math.floor(delta / 60000);
  if (minutes < 1) {
    return "now";
  }

  if (minutes < 60) {
    return `${minutes}m`;
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }

  const days = Math.floor(hours / 24);
  if (days < 7) {
    return `${days}d`;
  }

  return `${Math.floor(days / 7)}w`;
}

function inferProjectNameFromPath(workspacePath: string): string {
  const normalized = workspacePath.replace(/[\\/]+$/, "");
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] || "Workspace";
}

function inferThreadTitleFromGoal(goal: string): string {
  const normalized = goal.trim().replace(/\s+/g, " ");
  if (normalized.length <= 48) {
    return normalized || "Project thread";
  }

  return `${normalized.slice(0, 45)}...`;
}

function IconBase({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      {children}
    </svg>
  );
}

function CodexMarkIcon() {
  return (
//     <IconBase>
//       <path
//         d="M12 3.25a4.2 4.2 0 0 1 3.34 1.63 4.22 4.22 0 0 1 5.31 5.3A4.2 4.2 0 0 1 19 16.84 4.22 4.22 0 0 1 12 20.75a4.21 4.21 0 0 1-7-3.9 4.22 4.22 0 0 1-1.66-6.67 4.22 4.22 0 0 1 5.31-5.3A4.2 4.2 0 0 1 12 3.25Z"
//         fill="none"
//         stroke="currentColor"
//         strokeWidth="1.6"
//         strokeLinejoin="round"
//       />
//       <path d="M8.8 12h6.4M12 8.8v6.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
//     </IconBase>
        <IconBase>
          {/* Outer circle */}
          <circle
            cx="12"
            cy="12"
            r="10.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="0.8"
          />

          {/* Main wheel rings */}
          <circle
            cx="12"
            cy="12"
            r="7.1"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <circle
            cx="12"
            cy="12"
            r="5.1"
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
          />

          {/* 8 spokes */}
          <path
            d="
              M12 4.9V19.1
              M4.9 12H19.1
              M7 7L17 17
              M17 7L7 17
            "
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="butt"
          />
        </IconBase>
  );
}

function PlusIcon() {
  return (
    <IconBase>
      <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </IconBase>
  );
}

function FolderIcon() {
  return (
    <IconBase>
      <path
        d="M3.75 7.25a2 2 0 0 1 2-2h4.02l1.57 1.9h6.91a2 2 0 0 1 2 2v7.1a2.5 2.5 0 0 1-2.5 2.5H6.25a2.5 2.5 0 0 1-2.5-2.5v-9Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function OpenFolderIcon() {
  return (
    <IconBase>
      <path
        d="M4 8.5A2.5 2.5 0 0 1 6.5 6h3.14l1.58 1.85H18A2.5 2.5 0 0 1 20.5 10.35v6.15A2.5 2.5 0 0 1 18 19H6.5A2.5 2.5 0 0 1 4 16.5v-8Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path d="M13.5 5.5h5m0 0v5m0-5-6 6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </IconBase>
  );
}

function SparklesIcon() {
  return (
    <IconBase>
      <path
        d="M12 4.25 13.88 9l4.87 1.88-4.87 1.87L12 17.5l-1.88-4.75-4.87-1.87L10.12 9 12 4.25Z"
        fill="currentColor"
      />
    </IconBase>
  );
}

function ShieldIcon() {
  return (
    <IconBase>
      <path
        d="M12 3.75 18.5 6v5.67c0 3.99-2.6 6.98-6.5 8.58-3.9-1.6-6.5-4.59-6.5-8.58V6L12 3.75Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function StackIcon() {
  return (
    <IconBase>
      <path
        d="m12 4 8 4.25L12 12.5 4 8.25 12 4Zm8 7L12 15.25 4 11M20 13.75 12 18l-8-4.25"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function FileTreeIcon() {
  return (
    <IconBase>
      <path
        d="M6.5 5.5h4.25l1.5 2H18a2 2 0 0 1 2 2v1.25M6.5 5.5A2.5 2.5 0 0 0 4 8v8.5A2.5 2.5 0 0 0 6.5 19H18a2 2 0 0 0 2-2v-6.25M8 12h3m-3 3h6m-3-3v3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function ActivityIcon() {
  return (
    <IconBase>
      <path
        d="M4 12h3l2-5 4 10 2-5h5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function ClockIcon() {
  return (
    <IconBase>
      <path
        d="M12 5a7 7 0 1 1 0 14 7 7 0 0 1 0-14Zm0 3.25V12l2.5 1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function CheckIcon() {
  return (
    <IconBase>
      <path
        d="m5.5 12.5 4 4 9-9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function AlertIcon() {
  return (
    <IconBase>
      <path
        d="M12 4.5 20 18H4L12 4.5Zm0 4.75v4.2m0 2.75h.01"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function SettingsIcon() {
  return (
    <IconBase>
      <path
        d="M12 8.35a3.65 3.65 0 1 1 0 7.3 3.65 3.65 0 0 1 0-7.3Zm7.25 3.65-.95-.44a6.74 6.74 0 0 0-.47-1.14l.37-.97-1.41-1.41-.97.37c-.37-.18-.75-.34-1.14-.47l-.44-.95h-2l-.44.95c-.39.13-.77.29-1.14.47l-.97-.37-1.41 1.41.37.97c-.18.37-.34.75-.47 1.14l-.95.44v2l.95.44c.13.39.29.77.47 1.14l-.37.97 1.41 1.41.97-.37c.37.18.75.34 1.14.47l.44.95h2l.44-.95c.39-.13.77-.29 1.14-.47l.97.37 1.41-1.41-.37-.97c.18-.37.34-.75.47-1.14l.95-.44v-2Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function ChevronDownIcon() {
  return (
    <IconBase>
      <path d="m6.75 9.75 5.25 5.25 5.25-5.25" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </IconBase>
  );
}

function EditIcon() {
  return (
    <IconBase>
      <path
        d="M5 19h3.4l8.97-8.97a1.8 1.8 0 0 0 0-2.55l-.85-.85a1.8 1.8 0 0 0-2.55 0L5 15.6V19Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path d="m12.75 7.4 3.85 3.85" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </IconBase>
  );
}

function SendIcon() {
  return (
    <IconBase>
      {/* <path d="m6 12 12-6-3.5 6L18 18 6 12Z" fill="currentColor" /> */}
      <path
        d="m6 12 12-6-3.5 6L18 18 6 12Z"
        fill="currentColor"
        transform="scale(-1,1) translate(-24,0)"
      />
    </IconBase>
  );
}

function StopIcon() {
  return (
    <IconBase>
      {/* <path
        d="M8 8a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V8Z"
        fill="currentColor"
      /> */}
      <path
        d="M6 6a1.5 1.5 0 0 1 1.5-1.5h9A1.5 1.5 0 0 1 18 6v12a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 18V6Z"
        fill="currentColor"
      />
    </IconBase>
  );
}

function AttachIcon() {
  return (
    <IconBase>
      <path
        d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function DownArrowIcon() {
  return (
    <IconBase>
      <path
        d="M12 6v12m0 0-5-5m5 5 5-5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function CloseIcon() {
  return (
    <IconBase>
      <path d="M6 6 18 18M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </IconBase>
  );
}

function BuildIcon() {
  return (
    <IconBase>
      <path
        d="M8.5 10.5a3.5 3.5 0 1 1 5.55 2.82l4.18 4.18-1.4 1.4-4.18-4.18A3.5 3.5 0 0 1 8.5 10.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path d="m5 19 3.4-3.4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </IconBase>
  );
}

function DocumentIcon() {
  return (
    <IconBase>
      <path
        d="M7.5 4.75h6.3l3.7 3.72v10.78A1.75 1.75 0 0 1 15.75 21h-8.5A1.75 1.75 0 0 1 5.5 19.25V6.5c0-.97.78-1.75 1.75-1.75Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path d="M13.8 4.9v3.7h3.7M8.75 12h6.5M8.75 15.25h4.25" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </IconBase>
  );
}

function SearchIcon() {
  return (
    <IconBase>
      <path
        d="M10.8 17.1a6.3 6.3 0 1 1 0-12.6 6.3 6.3 0 0 1 0 12.6Zm4.45-1.85 4 4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </IconBase>
  );
}

function TrashIcon() {
  return (
    <IconBase>
      <path
        d="M8 7.5V6.4c0-.77.63-1.4 1.4-1.4h5.2c.77 0 1.4.63 1.4 1.4v1.1M5.5 7.5h13M8.25 7.5l.7 10.15c.06.84.75 1.48 1.6 1.48h2.9c.85 0 1.54-.64 1.6-1.48l.7-10.15M10 10.4v5.2M14 10.4v5.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </IconBase>
  );
}

function DiffMessageRenderer({ message }: { message: string }) {
  const [activeTab, setActiveTab] = useState<"diff" | "files" | "summary">("diff");

  const parsedFiles = useMemo(() => {
    const files: Array<{ path: string; content: string }> = [];
    const fileRegex = /File: ([^\n]+)\n([\s\S]*?)(?=\nFile: |$)/g;
    let match;
    while ((match = fileRegex.exec(message)) !== null) {
      const path = match[1];
      const content = match[2];
      const lines = content.split("\n");
      let inCodeBlock = false;
      let codeContent = "";
      for (const line of lines) {
        if (line.startsWith("```")) {
          inCodeBlock = !inCodeBlock;
          continue;
        }
        if (!inCodeBlock) continue;
        codeContent += line + "\n";
      }
      if (codeContent.trim()) {
        files.push({ path, content: codeContent.trim() });
      }
    }
    return files;
  }, [message]);

  const diffText = useMemo(() => {
    return message.match(/^diff --git[\s\S]*$/m)?.[0] || null;
  }, [message]);

  const changedFiles = useMemo(() => {
    const files: string[] = [];
    const fileRegex = /File: ([^\n]+)/g;
    let match;
    while ((match = fileRegex.exec(message)) !== null) {
      files.push(match[1]);
    }
    return files;
  }, [message]);

  return (
    <div style={{ border: "1px solid #30363d", borderRadius: 8, overflow: "hidden" }}>
      <div style={{ display: "flex", borderBottom: "1px solid #30363d" }}>
        {(["diff", "files", "summary"] as const).map((tab) => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            style={{
              background: activeTab === tab ? "#161b22" : "transparent",
              border: "none",
              borderRight: "1px solid #30363d",
              padding: "6px 16px",
              color: activeTab === tab ? "#e9eee5" : "#8b949e",
              cursor: "pointer",
              fontFamily: "inherit",
              fontSize: 12,
              fontWeight: activeTab === tab ? 600 : 400
            }}
          >
            {tab === "diff" ? "Diff" : tab === "files" ? "Files" : "Summary"}
            {tab === "files" && parsedFiles.length > 0 && (
              <span style={{ marginLeft: 6, color: "#484f58" }}>({parsedFiles.length})</span>
            )}
          </button>
        ))}
      </div>
      <div style={{ padding: 12, maxHeight: 600, overflow: "auto" }}>
        {activeTab === "diff" && (
          diffText ? (
            <DiffRenderer diff={diffText} maxLines={300} />
          ) : parsedFiles.length > 0 ? (
            <div>
              <div style={{ color: "#484f58", fontSize: 12, marginBottom: 8 }}>
                {parsedFiles.length} file{parsedFiles.length !== 1 ? "s" : ""} changed
              </div>
              {parsedFiles.map((file, i) => (
                <div key={i} style={{ marginBottom: 16 }}>
                  <div style={{ color: "#58a6ff", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                    {file.path}
                  </div>
                  <DiffRenderer diff={`--- a/empty\n+++ b/${file.path}\n` + file.content.split("\n").map((l) => `+${l}`).join("\n")} maxLines={200} />
                </div>
              ))}
            </div>
          ) : (
            <pre style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 13, lineHeight: 1.6 }}>{message}</pre>
          )
        )}
        {activeTab === "files" && (
          parsedFiles.length > 0 ? (
            <WorkspaceFileTree files={parsedFiles.map((f) => f.path)} changedFiles={parsedFiles.map((f) => f.path)} />
          ) : (
            <div style={{ color: "#484f58" }}>No files in this message.</div>
          )
        )}
        {activeTab === "summary" && (
          <div style={{ fontSize: 13, lineHeight: 1.6 }}>
            {changedFiles.length > 0 ? (
              <>
                <div style={{ marginBottom: 8 }}>
                  <strong>Files changed:</strong> {changedFiles.length}
                </div>
                <ul style={{ paddingLeft: 20, margin: 0 }}>
                  {changedFiles.map((f, i) => (
                    <li key={i} style={{ marginBottom: 2 }}>
                      <span style={{ color: "#58a6ff" }}>{f}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <pre style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{message}</pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
