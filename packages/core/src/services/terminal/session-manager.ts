import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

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

export type TerminalEventHandler = (session: TerminalSession, event: { type: "output" | "stdout" | "stderr" | "exit" | "error"; data: string }) => void;

const SHELL_MAP: Record<string, { shell: string; args: string[] }> = {
  default: process.platform === "win32"
    ? { shell: "cmd.exe", args: ["/d", "/s", "/c"] }
    : { shell: "/bin/sh", args: ["-c"] },
  powershell: { shell: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"] },
  bash: { shell: "/bin/bash", args: ["-c"] }
};

export class TerminalSessionManager {
  private readonly sessions: Map<string, {
    session: TerminalSession;
    child: ReturnType<typeof spawn> | null;
    stdoutHandler: ((data: Buffer) => void) | null;
    stderrHandler: ((data: Buffer) => void) | null;
    closeHandler: ((code: number | null) => void) | null;
    errorHandler: ((error: Error) => void) | null;
  }> = new Map();

  private eventHandler: TerminalEventHandler | null = null;

  on(event: TerminalEventHandler): () => void {
    this.eventHandler = event;
    return () => {
      if (this.eventHandler === event) {
        this.eventHandler = null;
      }
    };
  }

  start(params: {
    command: string;
    cwd: string;
    shell?: "default" | "powershell" | "bash";
    timeoutMs?: number;
  }): TerminalSession {
    const { command, cwd, shell: shellName = "default", timeoutMs = 300000 } = params;

    const id = this._generateId();
    const shellConfig = SHELL_MAP[shellName] || SHELL_MAP.default;

    const session: TerminalSession = {
      id,
      command,
      cwd,
      pid: null,
      isRunning: true,
      stdout: "",
      stderr: "",
      startedAt: Date.now(),
      exitedAt: null,
      exitCode: null
    };

    const child = spawn(shellConfig.shell, [...shellConfig.args, command], {
      cwd,
      windowsHide: true,
      env: { ...process.env }
    });

    session.pid = child.pid ?? null;

    const timer = setTimeout(() => {
      this.stop(id);
    }, timeoutMs);

    const stdoutHandler = (data: Buffer) => {
      const text = data.toString();
      session.stdout += text;
      if (session.isRunning) {
        session.stdout = session.stdout.slice(-100000);
      }
      this._emit(session, { type: "output", data: text });
      this._emit(session, { type: "stdout", data: text });
    };

    const stderrHandler = (data: Buffer) => {
      const text = data.toString();
      session.stderr += text;
      if (session.isRunning) {
        session.stderr = session.stderr.slice(-100000);
      }
      this._emit(session, { type: "output", data: text });
      this._emit(session, { type: "stderr", data: text });
    };

    const closeHandler = (code: number | null) => {
      session.isRunning = false;
      session.exitedAt = Date.now();
      session.exitCode = code;
      clearTimeout(timer);
      this._emit(session, { type: "exit", data: `Exit code: ${code}` });
      this.sessions.delete(id);
    };

    const errorHandler = (error: Error) => {
      session.isRunning = false;
      session.exitedAt = Date.now();
      session.exitCode = -1;
      clearTimeout(timer);
      this._emit(session, { type: "error", data: error.message });
      this.sessions.delete(id);
    };

    child.stdout?.on("data", stdoutHandler);
    child.stderr?.on("data", stderrHandler);
    child.on("close", closeHandler);
    child.on("error", errorHandler);

    this.sessions.set(id, {
      session,
      child,
      stdoutHandler,
      stderrHandler,
      closeHandler,
      errorHandler
    });

    return session;
  }

  write(sessionId: string, input: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry || !entry.child || !entry.child.stdin) {
      return false;
    }
    return entry.child.stdin.write(input);
  }

  stop(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry || !entry.child) return false;

    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/F", "/PID", String(entry.child.pid)], { windowsHide: true });
      } else {
        entry.child.kill("SIGTERM");
      }
    } catch {
      // already exited
    }

    entry.child.stdin?.end();
    return true;
  }

  getSession(sessionId: string): TerminalSession | undefined {
    return this.sessions.get(sessionId)?.session;
  }

  listSessions(): TerminalSession[] {
    return Array.from(this.sessions.values()).map((e) => e.session);
  }

  getOutput(sessionId: string): { stdout: string; stderr: string } | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    return { stdout: entry.session.stdout, stderr: entry.session.stderr };
  }

 private _emit(session: TerminalSession, event: { type: "output" | "stdout" | "stderr" | "exit" | "error"; data: string }): void {
    if (this.eventHandler) {
      this.eventHandler(session, event);
    }
  }

  private _generateId(): string {
    const raw = `term_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return createHash("sha256").update(raw).digest("hex").slice(0, 24);
  }
}
