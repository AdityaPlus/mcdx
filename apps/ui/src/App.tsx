import { startTransition, useDeferredValue, useEffect, useState, useRef, useMemo } from "react";
import type { ReactNode, UIEvent } from "react";
import type {
  ApprovalRequest,
  Artifact,
  Project,
  ProviderProfile,
  ProviderTestResult,
  Run,
  RunEvent,
  Snapshot,
  Thread
} from "@mcodex/shared";
import { bridgeMode, desktopApi } from "./bridge";
import "./styles.css";

type RunMode = "ask" | "code" | "review";
type PanelKey = "workspace" | "providers" | "approvals" | "artifacts" | null;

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
  mode: RunMode;
  icon: "build" | "write" | "plan";
}> = [
    {
      title: "Build an advanced calculator app",
      body: "Create a polished desktop-ready calculator with keyboard shortcuts and tests.",
      goal: "Build an advanced calculator app with a polished interface, keyboard shortcuts, history, and tests.",
      mode: "code",
      icon: "build"
    },
    {
      title: "Summarize this workspace",
      body: "Read the repo, explain the architecture, and produce a clean implementation brief.",
      goal: "Analyze this workspace and write a concise implementation brief with architecture, hotspots, and next steps.",
      mode: "ask",
      icon: "write"
    },
    {
      title: "Create a build plan",
      body: "Break a feature into milestones, files, risks, and validation steps before coding.",
      goal: "Create a practical implementation plan for the next major feature in this workspace.",
      mode: "review",
      icon: "plan"
    }
  ];

export default function App() {
  const [snapshot, setSnapshot] = useState<Snapshot>(emptySnapshot);
  // const [events, setEvents] = useState<RunEvent[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState("");
  const [projectName, setProjectName] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [threadTitle, setThreadTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [runMode, setRunMode] = useState<RunMode>("code");
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [providerForm, setProviderForm] = useState({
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
    cachedWebAccess: "manual" as Snapshot["settings"]["cachedWebAccess"]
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
  const deferredThreadSearch = useDeferredValue(threadSearch).trim().toLowerCase();
  const deferredArtifactSearch = useDeferredValue(artifactSearch).trim().toLowerCase();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const preserveScrollOffsetRef = useRef<number | null>(null);
  const previousTimelineLengthRef = useRef(0);

  useEffect(() => {
    void desktopApi
      .getSnapshot()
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
            approvalPolicy: nextSnapshot.settings.approvalPolicy || "manual",
            cachedWebAccess: nextSnapshot.settings.cachedWebAccess
          });
        });
      })
      .catch((error) => {
        setStatusMessage(error instanceof Error ? error.message : "Failed to load snapshot.");
      });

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
          approvalPolicy: nextSnapshot.settings.approvalPolicy || "manual",
          cachedWebAccess: nextSnapshot.settings.cachedWebAccess
        });
      });
    });

    // const unsubscribeEvent = desktopApi.onEvent((event) => {
    //   startTransition(() => {
    //     // console.log("Updating event: ", event);
    //     setEvents((current) => [event, ...current,].slice(0, 120));
    //   });
    // });

    const unsubscribeEvent = desktopApi.onEvent((event) => {
      startTransition(() => {
        setSnapshot((prev) => ({
          ...prev,
          events: [...prev.events, event],
        }));
      });
    });

    return () => {
      unsubscribeSnapshot();
      unsubscribeEvent();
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

  // const runIdSet = new Set(runs.map((run) => run.id));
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
  // const timelineEvents = events
  //   .filter((event) => (runIdSet.size > 0 ? runIdSet.has(event.runId) : true))
  //   .slice()
  //   .sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp));

  // const timelineEvents = useMemo(() => {
  //   return events
  //     .filter((e) => runIdSet.size === 0 || runIdSet.has(e.runId))
  //     .slice()
  //     .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  // }, [events, runIdSet]);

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

  const selectedProvider =
    snapshot.providers.find((provider) => provider.id === selectedProviderId) || snapshot.providers[0];
  const discoveredModels = providerModels[selectedProviderId] || [];
  const effectiveModel = selectedModel.trim() || selectedProvider?.defaultModel || "";
  const activeProjectLabel =
    selectedProject?.name || projectName.trim() || inferProjectNameFromPath(workspacePath) || "workspace";
  const activeWorkspacePath = selectedProject?.workspacePath || workspacePath.trim();
  const latestRun = runs[0];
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

  // useEffect(() => {
  //   if (!selectedProjectId || !selectedThreadId) return;
  //   // const runs = snapshot.runs
  //   runs.filter((run) => run.threadId === selectedThreadId)
  //     .slice().sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));

  //   const eventsToSet: RunEvent[] = runs.flatMap((run) => {
  //     const runEvents = snapshot.events.filter((event) => event.runId === run.id);
  //     //   .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  //     return runEvents;//.slice(-120);
  //   }
  //   );

  //   const sortedEvents = eventsToSet
  //     .slice()
  //     .sort(
  //       (a, b) =>
  //         new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  //     )
  //     .slice(0, 120);

  //   console.log("Setting events: ", sortedEvents);
  //   setEvents(sortedEvents);
  // }, [selectedProjectId, selectedThreadId]);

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


      await desktopApi.createRun({
        threadId: thread.id,
        goal,
        mode: runMode,
        providerId: selectedProviderId || undefined,
        model: effectiveModel
      });

      setGoal("");
      setThreadTitle("");
      setStatusMessage(
        settingsForm.approvalPolicy === "trusted-workspace"
          ? "Run created. The app will execute autonomously and stream progress here."
          : "Run created. Watch the stage stream and approve file or command actions when they appear."
      );
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to create run.");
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

    // const inferredTitle = threadTitle.trim() || inferThreadTitleFromGoal(goal);
    const inferredTitle = inferThreadTitleFromGoal(goal);
    const thread = await desktopApi.createThread({
      projectId,
      title: inferredTitle
    });

    setSelectedThreadId(thread.id);
    return thread;
  }

  async function handleSaveProvider() {
    if (!providerForm.label || !providerForm.endpoint) {
      setStatusMessage("Provider label and endpoint are required.");
      return;
    }

    try {
      const provider = await desktopApi.saveProvider({
        label: providerForm.label,
        endpoint: providerForm.endpoint,
        defaultModel: providerForm.defaultModel,
        kind: providerForm.kind,
        apiKeyRef: providerForm.apiKeyRef || undefined,
        enabled: true
      });
      setProviderForm({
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
        theme: snapshot.settings.theme || "codex-dark"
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
    setStatusMessage(result.message);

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

  async function handleRetryRun(runId: string) {
    try {
      await desktopApi.retryRun(runId);
      setStatusMessage("Retry started from the same prompt.");
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : "Failed to retry run.");
    }
  }

  async function handleDeleteProject(project: Project) {
    const confirmed = window.confirm(
      `Delete project "${project.name}" from mCodex? This removes its thread, runs, events, approvals, and artifacts from app state, but does not delete files in the workspace folder.`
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

  function applySuggestion(goalText: string, nextMode: RunMode) {
    setGoal(goalText);
    setRunMode(nextMode);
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

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-bar">
          <button className="brand-mark" /*onClick={handleNewThreadShortcut} aria-label="Start a new task"*/>
            <CodexMarkIcon />
          </button>
          <div className="brand-copy">
            <strong>mCodex</strong>
            <span>{selectedProvider?.label || "Choose provider"}</span>
          </div>
        </div>

        {/* <nav className="sidebar-nav">
          <button className="nav-link nav-link-primary" onClick={handleNewThreadShortcut}>
            <PlusIcon />
            <span>New task</span>
          </button>
          <button
            className={`nav-link ${activePanel === "workspace" ? "nav-link-active" : ""}`}
            onClick={() => setActivePanel("workspace")}
          >
            <FolderIcon />
            <span>Workspace</span>
          </button>
          <button
            className={`nav-link ${activePanel === "providers" ? "nav-link-active" : ""}`}
            onClick={() => setActivePanel("providers")}
          >
            <SparklesIcon />
            <span>Providers</span>
          </button>
        </nav> */}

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
                      aria-label={`Delete ${project.name}`}
                      title={`Delete ${project.name}`}
                    >
                      <TrashIcon />
                    </button>
                  </button>
                  {/* <button
                    className="project-delete-button"
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleDeleteProject(project);
                    }}
                    aria-label={`Delete ${project.name}`}
                    title={`Delete ${project.name}`}
                  >
                    <TrashIcon />
                  </button> */}
                </div>
              </div>
            ))}
          </div>
        </section>

        <div className="sidebar-footer">
          <button className="footer-link" onClick={() => setActivePanel("providers")}>
            <SettingsIcon />
            <span>Settings</span>
          </button>
          <div className="footer-status">
            <span>{formatBridgeLabel(bridgeMode)}</span>
            <span>{snapshot.settings.pythonPath ? "Python ready" : "Python not detected"}</span>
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
              label="Approvals"
              active={activePanel === "approvals"}
              badge={approvals.length || undefined}
              onClick={() => setActivePanel("approvals")}
            >
              <ShieldIcon />
            </ToolbarButton>
            <ToolbarButton
              label="Providers"
              active={activePanel === "providers"}
              badge={undefined}
              onClick={() => setActivePanel("providers")}
            >
              <SparklesIcon />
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
          ) : null} */}

          {/* {statusMessage ? <NoticeCard tone="warning" title="Status" body={statusMessage} /> : null} */}

          {/* {approvals.length > 0 ? (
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
            </div>
          ) : (
            <div className="conversation-stage" style={{ width: "100%" }}>
              {/* {latestRun ? (
                <article className="run-spotlight">
                  <div className="run-spotlight-head">
                    <div>
                      <span className={`status-chip status-chip-${latestRun.status}`}>{latestRun.status}</span>
                      <strong>{latestRun.goal}</strong>
                    </div>
                    <span className="run-time">{formatClock(latestRun.updatedAt)}</span>
                  </div>
                  <div className="run-spotlight-meta">
                    <span>{humanizeMode(latestRun.mode)}</span>
                    <span>{humanizeStage(latestRun.stage)}</span>
                    <span>{latestRun.model || "No model selected"}</span>
                    {latestRun.status === "error" || latestRun.status === "cancelled" ? (
                      <button className="text-button" onClick={() => handleRetryRun(latestRun.id)}>
                        Retry
                      </button>
                    ) : null}
                  </div>
                </article>
              ) : null} */}

              {/* {timelineEvents.length === 0 && runs.length === 0 ? (
                <div className="stage-empty-hint">
                  No run activity yet. Use the composer below to start building in this thread.
                </div>
              ) : null} */}

              <div className="event-feed">
                {visibleTimelineEvents.length < timelineEvents.length ? (
                  <div className="event-load-indicator">
                    Scroll up to load older messages
                  </div>
                ) : null}
                {visibleTimelineEvents.map((event) => (
                  <article key={event.id} className={`event-card event-card-${event.source}`}>
                    {/*<header>
                      <div className="event-card-source">
                        <span className="event-dot" />
                        <strong>{humanizeSource(event.source)}</strong>
                        <span>{humanizeEventKind(event.kind)}</span>
                      </div>
                      <time>{formatClock(event.timestamp)}</time>
                    </header>*/}
                    {/* <p>{event.message}</p> */}
                    {event.message}
                  </article>
                ))}
              </div>

              {/* {runs.length > 0 ? (
                <div className="run-history">
                  <div className="section-head section-head-inline">
                    <span>Recent runs</span>
                    <span>{runs.length}</span>
                  </div>
                  <div className="run-history-grid">
                    {runs.slice(0, 6).map((run) => (
                      <RunSummaryCard key={run.id} run={run} />
                    ))}
                  </div>
                </div>
              ) : null} */}
            </div>
          )}
        </div>

        {/* {hasUnreadEvents ? ( */}
        {timelineEvents.length > 0 && !isEventFeedNearBottom ? (
          <div className="new-messages-wrap">
            {/* <button className="new-messages-button" onClick={jumpToLatestEvents}>
            <DownArrowIcon />
          </button> */}
            <button className="mini-icon-button" onClick={jumpToLatestEvents} aria-label="New Messages">
              <DownArrowIcon />
            </button>
          </div>
        ) : null}

        <div className="composer-dock">
          {/* {!hasStageContent ? (
            <div className="suggestion-grid">
              {suggestionCards.map((card) => (
                <button
                  key={card.title}
                  className="suggestion-card"
                  onClick={() => applySuggestion(card.goal, card.mode)}
                >
                  <span className="suggestion-icon">{renderSuggestionIcon(card.icon)}</span>
                  <strong>{card.title}</strong>
                  <p>{card.body}</p>
                </button>
              ))}
            </div>
          ) : null} */}

          {/* {selectedProject ? (
            <div className="project-action-strip">
              <button onClick={() => applySuggestion("Install dependencies if needed, then run the project test suite and fix any failures.", "code")}>
                Run tests
              </button>
              <button onClick={() => applySuggestion("Build the project for production, capture any errors, and fix build failures.", "code")}>
                Build
              </button>
              <button onClick={() => applySuggestion("Inspect this workspace and summarize the architecture, available scripts, and recommended next steps.", "ask")}>
                Inspect
              </button>
              <button onClick={() => applySuggestion("Review the latest workspace changes for bugs, regressions, missing tests, and risky commands.", "review")}>
                Review
              </button>
            </div>
          ) : null} */}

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
            <textarea
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              placeholder={
                selectedProject
                  ? "Ask mCodex anything, describe a feature, or request a review..."
                  : "Choose a workspace and describe what you want to build..."
              }
              style={{ resize: "none" }}
            />

            {/* {discoveredModels.length > 0 ? (
              <div className="composer-model-row">
                {discoveredModels.slice(0, 8).map((model) => (
                  <button
                    key={model}
                    className={`model-chip ${effectiveModel === model ? "model-chip-active" : ""}`}
                    onClick={() => setSelectedModel(model)}
                  >
                    {model}
                  </button>
                ))}
              </div>
            ) : null} */}

            <div className="composer-toolbar">
              <div className="composer-controls">
                {/* <button className="composer-pill" onClick={() => setActivePanel("workspace")}>
                  <FolderIcon />
                  <span>{selectedProject ? selectedProject.name : "Select workspace"}</span>
                </button> */}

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
                    value={selectedModel}
                    onChange={(event) => {
                      const model = event.target.value;
                      setSelectedModel(model);
                    }}
                  >
                    {discoveredModels.length ? (
                      <div className="model-chip-row">
                        {discoveredModels.slice(0, 8).map((model) => (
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

                <label className="composer-select composer-select-mode">
                  <EditIcon />
                  <select value={runMode} onChange={(event) => setRunMode(event.target.value as RunMode)}>
                    <option value="ask">Ask</option>
                    <option value="code">Code</option>
                    <option value="review">Review</option>
                  </select>
                </label>

                {/* <label className="composer-input"> */}
                {/* <StackIcon /> */}
                <input
                  value={selectedModel}
                  // onChange={(event) => setSelectedModel(event.target.value)}
                  placeholder="Model id"
                  hidden
                />
                {/* </label> */}
              </div>

              <div className="composer-actions">
                {/* <button className="mini-icon-button" onClick={handleBrowseWorkspace} aria-label="Browse workspace">
                  <PlusIcon />
                </button> */}
                <button
                  className="composer-pill"
                  onClick={handleCreateRun}
                  disabled={!canStartRun || hasActiveRun}
                  aria-label="Send"
                  title={hasActiveRun ? "A run is already in progress" : "Send"}
                >
                  <SendIcon />
                </button>
              </div>
            </div>

            <div className="composer-meta">
              <span>
                {selectedProvider ? `${selectedProvider.label} · ${effectiveModel || "choose model"}` : "Choose a provider"}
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
              <p className="drawer-kicker">mCodex</p>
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

                {/* <div className="drawer-grid">
                  <label className="drawer-field drawer-field-wide">
                    <span>Project thread title</span>
                    <input
                      value={threadTitle}
                      onChange={(event) => setThreadTitle(event.target.value)}
                      placeholder="Project implementation thread"
                    />
                  </label>
                </div>

                <div className="drawer-actions">
                  <button onClick={handleCreateThread} disabled={!selectedProject}>
                    Save thread title
                  </button>
                </div> */}

                {/* <div className="drawer-section-head">
                  <span>Projects</span>
                  <span>{snapshot.projects.length}</span>
                </div>

                <div className="drawer-list">
                  {snapshot.projects.length === 0 ? (
                    <div className="drawer-empty">
                      No projects yet. Browse to a folder and add the first workspace here.
                    </div>
                  ) : null}
                  {snapshot.projects.map((project) => (
                    <button
                      key={project.id}
                      className={`drawer-list-item ${project.id === selectedProject?.id ? "drawer-list-item-active" : ""}`}
                      onClick={() => handleProjectSelect(project)}
                    >
                      <strong>{project.name}</strong>
                      <span>{project.workspacePath}</span>
                    </button>
                  ))}
                </div> */}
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
                      placeholder="C:\\Users\\Aditya\\AppData\\Local\\Programs\\Python\\Python311\\python.exe"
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
                  <span>Available providers</span>
                  <span>{snapshot.providers.length}</span>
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
                          <span>{provider.defaultModel || "No default model yet"}</span>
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

function humanizeMode(mode: RunMode): string {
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
    <IconBase>
      <path
        d="M12 3.25a4.2 4.2 0 0 1 3.34 1.63 4.22 4.22 0 0 1 5.31 5.3A4.2 4.2 0 0 1 19 16.84 4.22 4.22 0 0 1 12 20.75a4.21 4.21 0 0 1-7-3.9 4.22 4.22 0 0 1-1.66-6.67 4.22 4.22 0 0 1 5.31-5.3A4.2 4.2 0 0 1 12 3.25Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path d="M8.8 12h6.4M12 8.8v6.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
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
