import { createServer } from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CodexCore } from "@codenoker/core";

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/v1/models") {
    return sendJson(response, {
      data: [{ id: "smoke-coder" }]
    });
  }

  if (request.method === "POST" && request.url === "/v1/chat/completions") {
    const body = await readRequestJson(request);
    const messages = body.messages ?? [];
    const system = messages[0]?.content ?? "";
    const user = latestUserMessage(messages);

    return sendChatCompletion(response, buildModelResponse(system, user, messages), body.stream === true);
  }

  response.writeHead(404);
  response.end("not found");
});

const port = await listen(server);
const dataDir = await mkdtemp(path.join(tmpdir(), "codenoker-smoke-data-"));
const workspacePath = await mkdtemp(path.join(tmpdir(), "codenoker-smoke-workspace-"));

try {
  const core = await CodexCore.create(dataDir);
  const streamEvents = [];
  core.on("event", (event) => {
    if (event.kind === "stream") {
      streamEvents.push({ ...event });
    }
  });

  const provider = await core.saveProvider({
    label: "Smoke provider",
    kind: "openai-compatible",
    endpoint: `http://127.0.0.1:${port}/v1`,
    defaultModel: "smoke-coder",
    enabled: true
  });

  const providerTest = await core.testProvider(provider.id);
  assert(providerTest.ok, providerTest.message);
  assert(providerTest.models.includes("smoke-coder"), "Model discovery failed.");

  const project = await core.createProject({
    name: "Smoke Workspace",
    workspacePath
  });
  const firstThread = await core.createThread({
    projectId: project.id,
    title: "First title"
  });
  const secondThread = await core.createThread({
    projectId: project.id,
    title: "Second title"
  });

  assert(firstThread.id === secondThread.id, "Project created more than one thread.");
  assert(
    core.getSnapshot().threads.filter((thread) => thread.projectId === project.id).length === 1,
    "Snapshot contains duplicate project threads."
  );

  const run = await core.createRun({
    threadId: secondThread.id,
    goal: "Build advanced calculator app",
    mode: "code",
    providerId: provider.id,
    model: "smoke-coder"
  });

  await drainApprovals(core, run.id);

  const finalRun = await waitForRun(core, run.id, ["done", "error", "cancelled"]);
  assert(finalRun.status === "done", `Expected run to finish, got ${finalRun.status}.`);

  const appFile = await readFile(path.join(workspacePath, "src", "calculator.js"), "utf8");
  assert(appFile.includes("calculate"), "Generated calculator file is missing expected content.");

  const snapshot = core.getSnapshot();
  assert(
    snapshot.artifacts.some((artifact) => artifact.label === "Workspace Diff"),
    "Workspace diff artifact was not created."
  );
  assert(
    streamEvents.some((event) => event.message.trim().length > 0),
    "Provider stream events were not emitted."
  );
  assert(
    streamEvents.some((event) => event.kind === "stream" && event.message === ""),
    "Provider stream activity was not cleared after completion."
  );

  console.log("Smoke test passed.");
} finally {
  server.close();
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(workspacePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function buildModelResponse(system, user, messages = []) {
  if (system.includes("autonomous software engineering agent") || system.includes("coding agent")) {
    const hasToolResult = messages.some((message) => message.role === "tool");
    if (hasToolResult) {
      return toolCall("finish_task", {
        success: true,
        final_summary: "Created a dependency-free calculator scaffold."
      });
    }

    return [
      toolCall("write_file", {
        path: "src/calculator.js",
        content: "export function calculate(left, operator, right) {\n  if (operator === '+') return left + right;\n  if (operator === '-') return left - right;\n  if (operator === '*') return left * right;\n  if (operator === '/') return right === 0 ? Number.NaN : left / right;\n  throw new Error(`Unsupported operator: ${operator}`);\n}\n"
      }),
      toolCall("write_file", {
        path: "index.html",
        content: "<!doctype html>\n<html><head><title>Smoke Calculator</title></head><body><main id=\"app\">Calculator ready</main><script type=\"module\" src=\"./src/calculator.js\"></script></body></html>\n"
      }),
      toolCall("write_file", {
        path: "README.md",
        content: "# Smoke Calculator\n\nOpen `index.html` to use the generated calculator scaffold.\n"
      })
    ].join("\n");
  }

  if (system.includes("software engineering request orchestrator")) {
    return JSON.stringify({
      status: "ok",
      intent: "code_generation",
      confidence: 0.97,
      reasoning: "User wants a new calculator app implemented in the current workspace.",
      entities: {
        language: "JavaScript",
        framework: "",
        task: "build calculator app",
        project_context: "",
        constraints: ""
      },
      next_action: {
        agent: "coder_agent",
        prompt: "Build an advanced calculator app in the current project workspace. Create the files needed for a working first version and keep it dependency-free."
      },
      user_message: "I’m preparing a focused implementation plan and will build the requested calculator app directly in the selected project."
    });
  }

  if (system.includes("execution-planning agent")) {
    return JSON.stringify({
      tasks: ["Create calculator engine", "Add browser entry point", "Write usage documentation"],
      milestones: ["Dependency-free calculator scaffold ready"],
      validation: ["Open index.html and verify calculator logic is available"]
    });
  }

  if (system.includes("software specification")) {
    return JSON.stringify({
      summary: "Build an advanced calculator app.",
      goals: ["Create a runnable calculator", "Include clear usage docs"],
      constraints: ["Use a tiny dependency-free scaffold"],
      acceptanceCriteria: ["Files are written", "Calculator logic exists"]
    });
  }

  if (system.includes("implementation architecture")) {
    return JSON.stringify({
      components: ["Calculator engine", "Browser entry", "Documentation"],
      dataFlow: ["User input flows through calculator engine"],
      risks: ["Invalid expressions"],
      rollout: ["Write files", "Review output"]
    });
  }

  if (system.includes("ordered task plan")) {
    return JSON.stringify({
      tasks: ["Create calculator engine", "Create browser shell", "Write README"],
      milestones: ["Runnable scaffold"],
      validation: ["Smoke test generated files"]
    });
  }

  if (system.includes("execution checkpoints")) {
    return JSON.stringify({
      approvals: ["Review generated file diff"],
      testFocus: ["Calculator operations"],
      cautions: ["Avoid destructive commands"]
    });
  }

  if (system.includes("Design the next implementation move")) {
    return JSON.stringify({
      summary: "Create a dependency-free calculator app.",
      files: [
        {
          path: "src/calculator.js",
          reason: "Core calculator behavior",
          purpose: "Expose calculate helpers"
        },
        {
          path: "index.html",
          reason: "Browser entry point",
          purpose: "Render the app"
        },
        {
          path: "README.md",
          reason: "Usage documentation",
          purpose: "Explain how to run the app"
        }
      ],
      commands: [],
      validation: ["Open index.html and use the calculator"]
    });
  }

  if (system.includes("Generate exactly one file")) {
    const filePath = readRequestedFilePath(user);
    if (filePath === "src/calculator.js") {
      return "export function calculate(left, operator, right) {\n  if (operator === '+') return left + right;\n  if (operator === '-') return left - right;\n  if (operator === '*') return left * right;\n  if (operator === '/') return right === 0 ? Number.NaN : left / right;\n  throw new Error(`Unsupported operator: ${operator}`);\n}\n";
    }

    if (filePath === "index.html") {
      return "<!doctype html>\n<html><head><title>Smoke Calculator</title></head><body><main id=\"app\">Calculator ready</main><script type=\"module\" src=\"./src/calculator.js\"></script></body></html>\n";
    }

    return "# Smoke Calculator\n\nOpen `index.html` to use the generated calculator scaffold.\n";
  }

  return "{}";
}

function latestUserMessage(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      return messages[index].content ?? "";
    }
  }

  return "";
}

function toolCall(name, args) {
  return `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`;
}

function readRequestedFilePath(userPrompt) {
  try {
    const payload = JSON.parse(userPrompt);
    if (payload?.file?.path) {
      return payload.file.path;
    }
  } catch {
    // Plain-text prompts are expected after context compaction.
  }

  const fileSection = userPrompt.match(/^# File\s+([\s\S]*?)(?:\n# |\s*$)/m)?.[1] ?? "";
  return fileSection.match(/^path:\s*(.+)$/m)?.[1]?.trim() ?? "";
}

function sendJson(response, payload) {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

async function sendChatCompletion(response, content, stream) {
  if (!stream) {
    sendJson(response, {
      choices: [
        {
          message: {
            content
          }
        }
      ]
    });
    return;
  }

  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive"
  });

  const midpoint = Math.max(1, Math.ceil(content.length / 2));
  for (const part of [content.slice(0, midpoint), content.slice(midpoint)]) {
    if (!part) {
      continue;
    }

    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
    await delay(5);
  }

  response.end("data: [DONE]\n\n");
}

async function readRequestJson(request) {
  let raw = "";
  for await (const chunk of request) {
    raw += chunk;
  }
  return JSON.parse(raw);
}

async function listen(httpServer) {
  return new Promise((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => {
      resolve(httpServer.address().port);
    });
  });
}

async function drainApprovals(core, runId) {
  for (let index = 0; index < 120; index += 1) {
    const snapshot = core.getSnapshot();
    const run = snapshot.runs.find((entry) => entry.id === runId);
    const approval = snapshot.approvals.find(
      (entry) => entry.runId === runId && entry.status === "pending"
    );

    if (approval) {
      await core.resolveApproval({ approvalId: approval.id, approved: true });
      continue;
    }

    if (run && ["done", "error", "cancelled"].includes(run.status)) {
      return;
    }

    await delay(100);
  }

  throw new Error("Timed out while draining approvals.");
}

async function waitForRun(core, runId, statuses) {
  for (let index = 0; index < 120; index += 1) {
    const run = core.getSnapshot().runs.find((entry) => entry.id === runId);
    if (run && statuses.includes(run.status)) {
      return run;
    }

    await delay(100);
  }

  throw new Error("Timed out waiting for run completion.");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}
