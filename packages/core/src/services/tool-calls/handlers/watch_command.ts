import type { ToolHandler } from "../definitions.js";
import { spawn } from "node:child_process";

const activeWatches = new Map<string, {
  child: ReturnType<typeof spawn>;
  stdout: string;
  stderr: string;
  startTime: number;
  timeoutMs: number;
  timer: unknown;
  exitCode: number | null;
}>();

let watchIdCounter = 0;

const handler: ToolHandler = async (args, context) => {
  const { command, timeoutMs } = (args as { command: string; timeoutMs?: number }) || {};

  if (!command || typeof command !== "string") {
    return { tool: "watch_command", content: "Error: 'command' argument is required and must be a string.", isError: true };
  }

  const id = `watch_${++watchIdCounter}_${Date.now()}`;
  const timeout = timeoutMs || 300000;

  const prepared = prepareShellCommand(command);

  const child = spawn(prepared.shell, prepared.args, {
    cwd: context.workspacePath,
    windowsHide: true,
    env: { ...process.env }
  });

  const watch: {
    child: ReturnType<typeof spawn>;
    stdout: string;
    stderr: string;
    startTime: number;
    timeoutMs: number;
    timer: unknown;
    exitCode: number | null;
  } = {
    child,
    stdout: "",
    stderr: "",
    startTime: Date.now(),
    timeoutMs: timeout,
    timer: undefined as unknown,
    exitCode: null
  };

  watch.timer = setTimeout(() => {
    child.kill();
    watch.stderr += "\n[Process terminated after timeout.]";
  }, timeout);

  child.stdout.on("data", (chunk) => {
    watch.stdout += chunk.toString();
  });

  child.stderr.on("data", (chunk) => {
    watch.stderr += chunk.toString();
  });

  child.on("close", (code) => {
    watch.exitCode = code as number | null;
    if (watch.timer) clearTimeout(watch.timer as number);
    activeWatches.delete(id);
  });

  activeWatches.set(id, watch);

  return {
    tool: "watch_command",
    content: [
      `Started: ${command}`,
      `Watch ID: ${id}`,
      `Working directory: ${context.workspacePath}`,
      `Timeout: ${timeout}ms`,
      "",
      "(watch started. Use get_watch_status to check output, stop_watch to terminate.)"
    ].join("\n")
  };
};

function prepareShellCommand(command: string): { shell: string; args: string[] } {
  if (process.platform !== "win32") {
    return { shell: "/bin/sh", args: ["-lc", command] };
  }

  const trimmed = command.trim();
  const mkdirTarget = trimmed.match(/^mkdir(?:\s+-p)?\s+(.+)$/i)?.[1];
  if (mkdirTarget) {
    return asPowerShell(`New-Item -ItemType Directory -Path '${mkdirTarget.replaceAll("'", "''")}' -Force | Out-Null`);
  }

  return { shell: "cmd.exe", args: ["/d", "/s", "/c", command] };
}

function asPowerShell(cmd: string): { shell: string; args: string[] } {
  return {
    shell: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", cmd]
  };
}

export async function getWatch(id: string): Promise<{ output: string; finished: boolean; exitCode: number | null } | null> {
  const watch = activeWatches.get(id);
  if (!watch) return null;

  return {
    output: watch.stdout + watch.stderr,
    finished: watch.exitCode !== null && watch.exitCode !== undefined,
    exitCode: watch.exitCode ?? null
  };
}

export function stopWatch(id: string): { stopped: boolean; output: string; exitCode: number | null } {
  const watch = activeWatches.get(id);
  if (!watch) {
    return { stopped: false, output: `Watch ID not found: ${id}`, exitCode: null };
  }

  try {
    watch.child.kill();
    if (watch.timer) clearTimeout(watch.timer as number);
  } catch {
    // ignore
  }

  activeWatches.delete(id);

  return {
    stopped: true,
    output: watch.stdout + watch.stderr,
    exitCode: watch.child.exitCode
  };
}

export { activeWatches };

export default handler;
