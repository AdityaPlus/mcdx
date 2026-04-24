import { mkdir } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Project, WorkspaceLease } from "@mcodex/shared";
import { createId } from "../utils/id.js";
import { nowIso } from "../utils/time.js";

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

    await execGit(project.workspacePath, [
      "worktree",
      "add",
      worktreePath,
      "-b",
      branchName,
      project.defaultBranch
    ]);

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
      await execGit(project.workspacePath, ["worktree", "remove", lease.worktreePath, "--force"]);
    }
  }

  async isGitWorkspace(workspacePath: string): Promise<boolean> {
    try {
      await execGit(workspacePath, ["rev-parse", "--is-inside-work-tree"]);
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

    const status = await execGit(workspacePath, ["status", "--short"]);
    const diffStat = await execGit(workspacePath, ["diff", "--stat"]);
    const diff = await execGit(workspacePath, ["diff"]);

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

    const status = await execGit(workspacePath, ["status", "--porcelain"]);
    const changed: string[] = [];
    const deleted: string[] = [];

    for (const rawLine of status.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
      const filePath = rawLine
        .slice(3)
        .trim()
        .split(" -> ")
        .at(-1)
        ?.replaceAll("\\", "/") || "";
      const code = rawLine.slice(0, 2);

      if (code.includes("D")) {
        deleted.push(filePath);
        continue;
      }

      if (filePath) {
        changed.push(filePath);
      }
    }

    return {
      changed: Array.from(new Set(changed)).sort((left, right) => left.localeCompare(right)),
      deleted: Array.from(new Set(deleted)).sort((left, right) => left.localeCompare(right)),
      status
    };
  }
}

async function execGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(stderr.trim() || `git exited with code ${code}`));
      }
    });
  });
}
