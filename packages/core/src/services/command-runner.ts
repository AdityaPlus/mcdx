import { spawn } from "node:child_process";

export interface CommandResult {
  success: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  combined: string;
  command: string;
  cwd: string;
  durationMs: number;
}

export class CommandRunner {
  async run(command: string, cwd: string, timeoutMs = 10 * 60 * 1000): Promise<CommandResult> {
    const startedAt = Date.now();

    return new Promise((resolve) => {
      const prepared = prepareShellCommand(command);
      const shell = prepared.shell;
      const shellArgs = prepared.args;

      let child;

      try {
        child = spawn(shell, shellArgs, {
          cwd,
          windowsHide: true
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to start process.";
        resolve({
          success: false,
          code: null,
          stdout: "",
          stderr: message,
          combined: message,
          command,
          cwd,
          durationMs: Date.now() - startedAt
        });
        return;
      }

      let stdout = "";
      let stderr = "";
      let didTimeout = false;

      const timer = setTimeout(() => {
        didTimeout = true;
        child.kill();
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });

      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });

      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({
          success: false,
          code: null,
          stdout,
          stderr: `${stderr}\n${error.message}`.trim(),
          combined: `${stdout}\n${stderr}\n${error.message}`.trim(),
          command,
          cwd,
          durationMs: Date.now() - startedAt
        });
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        const timeoutNote = didTimeout ? "\nProcess terminated after timeout." : "";
        const finalStderr = `${stderr}${timeoutNote}`.trim();
        resolve({
          success: code === 0 && !didTimeout,
          code,
          stdout: stdout.trim(),
          stderr: finalStderr,
          combined: `${stdout}\n${finalStderr}`.trim(),
          command,
          cwd,
          durationMs: Date.now() - startedAt
        });
      });
    });
  }
}

function prepareShellCommand(command: string): { shell: string; args: string[] } {
  if (process.platform !== "win32") {
    return {
      shell: "/bin/sh",
      args: ["-lc", command]
    };
  }

  const trimmed = command.trim();
  const mkdirTarget = matchSinglePathCommand(trimmed, /^mkdir(?:\s+-p)?\s+(.+)$/i);
  if (mkdirTarget) {
    return asPowerShell(`New-Item -ItemType Directory -Path ${quotePowerShell(mkdirTarget)} -Force | Out-Null`);
  }

  const touchTarget = matchSinglePathCommand(trimmed, /^touch\s+(.+)$/i);
  if (touchTarget) {
    return asPowerShell(
      [
        `$target = ${quotePowerShell(touchTarget)}`,
        "if (Test-Path -LiteralPath $target) {",
        "  (Get-Item -LiteralPath $target).LastWriteTime = Get-Date",
        "} else {",
        "  New-Item -ItemType File -Path $target -Force | Out-Null",
        "}"
      ].join("; ")
    );
  }

  const removeTarget = matchSinglePathCommand(trimmed, /^rm\s+-rf\s+(.+)$/i);
  if (removeTarget) {
    return asPowerShell(
      `if (Test-Path -LiteralPath ${quotePowerShell(removeTarget)}) { Remove-Item -LiteralPath ${quotePowerShell(removeTarget)} -Recurse -Force }`
    );
  }

  return {
    shell: "cmd.exe",
    args: ["/d", "/s", "/c", command]
  };
}

function asPowerShell(command: string): { shell: string; args: string[] } {
  return {
    shell: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command]
  };
}

function matchSinglePathCommand(command: string, pattern: RegExp): string | null {
  const match = command.match(pattern);
  if (!match) {
    return null;
  }

  return stripWrappingQuotes(match[1].trim());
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

function quotePowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
