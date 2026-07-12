import { mkdir } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Project, WorkspaceLease } from "@codenoker/shared";
import { createId } from "../utils/id.js";
import { nowIso } from "../utils/time.js";

const GIT_TIMEOUT = 30_000; // 30 seconds

export class WorktreeManager {
  constructor(private readonly dataDir: string) {}

  async prepareLease(project: Project, runId: string): Promise<WorkspaceLease> {
    const isGitRepo = await this.isGitWorkspace(project.workspacePath);

    if (!isGitRepo) {
      return {
        id: createId("lease"),
        projectId: project.id,
        runId,
        baseBranch: "direct",
        worktreePath: project.workspacePath,
        branchName: "direct-workspace",
        mode: "direct",
        status: "ready",
        createdAt: nowIso()
      };
    }

    const leaseId = createId("lease");
    const branchName = `codex/${runId.slice(-8)}`;
    const worktreeRoot = path.join(this.dataDir, "worktrees");
    const worktreePath = path.join(worktreeRoot, `${project.name}-${runId.slice(-8)}`);

    await mkdir(worktreeRoot, { recursive: true });

    try {
      await execGit(project.workspacePath, [
        "worktree",
        "add",
        worktreePath,
        "-b",
        branchName,
        project.defaultBranch
      ], GIT_TIMEOUT);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown git error";
      throw new Error(`Failed to create worktree: ${message}`);
    }

    return {
      id: leaseId,
      projectId: project.id,
      runId,
      baseBranch: project.defaultBranch,
      worktreePath,
      branchName,
      mode: "worktree",
      status: "ready",
      createdAt: nowIso()
    };
  }

  async releaseLease(project: Project, lease: WorkspaceLease): Promise<void> {
    if (lease.mode === "worktree") {
      try {
        await execGit(project.workspacePath, ["worktree", "remove", lease.worktreePath, "--force"], GIT_TIMEOUT);
      } catch {
        // Worktree may have already been cleaned up; silently ignore
      }
    }
  }

  async isGitWorkspace(workspacePath: string): Promise<boolean> {
    try {
      await execGit(workspacePath, ["rev-parse", "--is-inside-work-tree"], GIT_TIMEOUT);
      return true;
    } catch {
      return false;
    }
  }

  async collectDiff(workspacePath: string): Promise<string> {
    const isGitRepo = await this.isGitWorkspace(workspacePath);

    if (!isGitRepo) {
      return "Workspace is not a git repository, so git diff is unavailable.";
    }

    let status = "";
    let diffStat = "";
    let diff = "";

    try {
      status = await execGit(workspacePath, ["status", "--short", "--porcelain"], GIT_TIMEOUT);
    } catch {
      status = "(unable to get status)";
    }

    try {
      diffStat = await execGit(workspacePath, ["diff", "--stat", "--porcelain"], GIT_TIMEOUT);
    } catch {
      diffStat = "(unable to get diff stat)";
    }

    try {
      diff = await execGit(workspacePath, ["diff", "--unified=3", "--no-color"], GIT_TIMEOUT);
    } catch {
      diff = "(unable to get diff)";
    }

    return [
      "Status:",
      status || "(no status changes)",
      "",
      "Diff Stat:",
      diffStat || "(no diff stat)",
      "",
      "Diff:",
      diff || "(no diff output)"
    ].join("\n");
  }

  async listChangedFiles(
    workspacePath: string
  ): Promise<{ changed: string[]; deleted: string[]; status: string }> {
    const isGitRepo = await this.isGitWorkspace(workspacePath);

    if (!isGitRepo) {
      return {
        changed: [],
        deleted: [],
        status: ""
      };
    }

    let porcelainOutput: string;
    try {
      porcelainOutput = await execGit(workspacePath, ["status", "--porcelain", "-z"], GIT_TIMEOUT);
    } catch {
      return { changed: [], deleted: [], status: "" };
    }

    const changed: string[] = [];
    const deleted: string[] = [];

    const lines = porcelainOutput.split("\0").filter((line) => line.length > 0);

    for (const rawLine of lines) {
      if (rawLine.length < 3) continue;

      const code = rawLine.slice(0, 2);
      let filePath: string;

      if (rawLine[2] === " " || rawLine[2] === "\t") {
        filePath = rawLine.slice(3).replace(/\0/g, "");
      } else {
        filePath = rawLine.slice(3).replace(/\0/g, "");
      }

      filePath = filePath.replaceAll("\\", "/").trim();

      if (!filePath) continue;

      if (code.includes("D")) {
        deleted.push(filePath);
        continue;
      }

      if (code.includes("R")) {
        const renameTarget = filePath.split("\0")[0];
        if (renameTarget) {
          changed.push(renameTarget);
        }
        continue;
      }

      if (filePath) {
        changed.push(filePath);
      }
    }

    return {
      changed: Array.from(new Set(changed)).sort((left, right) => left.localeCompare(right)),
      deleted: Array.from(new Set(deleted)).sort((left, right) => left.localeCompare(right)),
      status: porcelainOutput
    };
  }
}

async function execGit(cwd: string, args: string[], timeoutMs: number = GIT_TIMEOUT): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      windowsHide: true,
      signal: controller.signal
    });

    let stdout = "";
    let stderr = "";

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`git command timed out after ${timeoutMs}ms: git ${args.join(" ")}`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (!controller.signal.aborted) {
        reject(err);
      }
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(stderr.trim() || `git exited with code ${code}`));
      }
    });
  });
}
