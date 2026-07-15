import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  "vendor",
  "target",
  "__pycache__"
]);

const PRIORITY_FILES = [
  "README.md",
  "package.json",
  "tsconfig.json",
  "vite.config.ts",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "Dockerfile"
];

export interface WorkspaceFileMetadata {
  path: string;
  size: number;
  mtimeMs: number;
  contentHash: string;
}

export class WorkspaceService {
  async summarizeWorkspace(workspacePath: string): Promise<string> {
    const files = await this.listFiles(workspacePath, 240);
    const selectedFiles = await this.selectFilesForContext(workspacePath, files);

    const parts = [
      `Workspace: ${workspacePath}`,
      "",
      "File tree:",
      files.length === 0 ? "- (workspace is currently empty)" : "",
      ...files.slice(0, 160).map((file) => `- ${file}`),
      files.length > 160 ? `- ... ${files.length - 160} more files omitted` : ""
    ].filter(Boolean);

    for (const file of selectedFiles) {
      const content = await this.readWorkspaceFileIfExists(workspacePath, file);
      parts.push(
        "",
        `File: ${file}`,
        content === null ? "[Unable to read text content]" : ["```", content.slice(0, 6000), "```"].join("\n")
      );
    }

    return parts.join("\n");
  }

  async summarizeSelectedFiles(
    workspacePath: string,
    files: string[],
    options?: {
      title?: string;
      includeTree?: boolean;
      treeLimit?: number;
      contentLimit?: number;
    }
  ): Promise<string> {
    const normalizedFiles = Array.from(
      new Set(files.map((file) => normalizeRelativePath(file)).filter(Boolean))
    );
    // const contentLimit = options?.contentLimit ?? 6000;
    const includeTree = options?.includeTree ?? true;
    const treeLimit = options?.treeLimit ?? 160;
    const allFiles = includeTree ? await this.listFiles(workspacePath, Math.max(treeLimit, normalizedFiles.length)) : [];
    const parts = [
      options?.title || `Workspace: ${workspacePath}`,
      "",
      includeTree ? "Relevant file tree:" : "",
      includeTree && allFiles.length === 0 ? "- (workspace is currently empty)" : "",
      ...(includeTree ? allFiles.slice(0, treeLimit).map((file) => `- ${file}`) : []),
      includeTree && allFiles.length > treeLimit ? `- ... ${allFiles.length - treeLimit} more files omitted` : ""
    ].filter(Boolean);

    // for (const file of normalizedFiles) {
    //   const content = await this.readWorkspaceFileIfExists(workspacePath, file);
    //   parts.push(
    //     "",
    //     `File: ${file}`,
    //     content === null ? "[Unable to read text content]" : ["```", content.slice(0, contentLimit), "```"].join("\n")
    //   );
    // }

    return parts.join("\n");
  }

  async listWorkspaceFiles(workspacePath: string, maxFiles = 600): Promise<string[]> {
    return this.listFiles(workspacePath, maxFiles);
  }

  async getWorkspaceFileMetadata(
    workspacePath: string,
    relativePath: string
  ): Promise<WorkspaceFileMetadata | null> {
    const filePath = this.resolveWorkspacePath(workspacePath, relativePath);

    try {
      const [fileStat, content] = await Promise.all([stat(filePath), readFile(filePath)]);
      return {
        path: normalizeRelativePath(relativePath),
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        contentHash: createHash("sha256").update(content).digest("hex")
      };
    } catch {
      return null;
    }
  }

  async detectQualityCommands(workspacePath: string): Promise<Array<{ command: string; reason: string }>> {
    const commands: Array<{ command: string; reason: string }> = [];
    const packageJson = await this.readWorkspaceFileIfExists(workspacePath, "package.json");

    if (packageJson) {
      try {
        const parsed = JSON.parse(packageJson) as { scripts?: Record<string, string> };
        const scripts = parsed.scripts || {};

        if (scripts.typecheck) {
          commands.push({ command: "npm run typecheck", reason: "Validate TypeScript types." });
        }

        if (scripts.lint) {
          commands.push({ command: "npm run lint", reason: "Run configured lint checks." });
        }

        if (scripts.test && !/no test specified|placeholder/i.test(scripts.test)) {
          commands.push({ command: "npm test", reason: "Run the configured test suite." });
        }

        if (scripts.build) {
          commands.push({ command: "npm run build", reason: "Verify the project builds successfully." });
        }
      } catch {
        // Ignore malformed package metadata; the agent can still rely on manual validation commands.
      }
    }

    const files = commands.length === 0 ? await this.listWorkspaceFiles(workspacePath, 120) : [];
    const hasPythonProject = files.some((file) => ["pyproject.toml", "requirements.txt", "pytest.ini"].includes(file));
    const hasPythonTests = files.some((file) => file.startsWith("tests/") && file.endsWith(".py"));

    if (hasPythonProject && hasPythonTests) {
      commands.push({ command: "python -m pytest", reason: "Run the Python test suite." });
    }

    return commands.slice(0, 3);
  }

  async readWorkspaceFileIfExists(workspacePath: string, relativePath: string): Promise<string | null> {
    const filePath = this.resolveWorkspacePath(workspacePath, relativePath);

    try {
      return await readFile(filePath, "utf8");
    } catch {
      return null;
    }
  }

  async writeWorkspaceFile(workspacePath: string, relativePath: string, content: string): Promise<string> {
    const filePath = this.resolveWorkspacePath(workspacePath, relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.codenoker-${Date.now()}.tmp`;
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, filePath);
    return filePath;
  }

  async buildWritePreview(
    workspacePath: string,
    files: Array<{ path: string; reason: string; content: string }>
  ): Promise<string> {
    const sections: string[] = [];

    for (const file of files) {
      const existing = await this.readWorkspaceFileIfExists(workspacePath, file.path);
      sections.push(
        renderFileDiff({
          path: file.path,
          reason: file.reason,
          before: existing,
          after: file.content
        })
      );
    }

    return sections.join("\n\n");
  }

  resolveWorkspacePath(workspacePath: string, relativePath: string): string {
    const normalized = relativePath.replaceAll("/", path.sep);
    const targetPath = path.resolve(workspacePath, normalized);
    const rootPath = path.resolve(workspacePath);
    const relativeToRoot = path.relative(rootPath, targetPath);

    if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
      throw new Error(`Path escapes workspace root: ${relativePath}`);
    }

    return targetPath;
  }

  validateRelativePath(workspacePath: string, relativePath: string): string {
    const normalized = normalizeRelativePath(relativePath);
    if (!normalized || normalized === "." || normalized.startsWith("../") || path.isAbsolute(normalized)) {
      throw new Error(`Invalid workspace-relative path: ${relativePath}`);
    }

    this.resolveWorkspacePath(workspacePath, normalized);
    return normalized;
  }

  private async listFiles(workspacePath: string, maxFiles: number): Promise<string[]> {
    const result: string[] = [];

    async function walk(currentPath: string, relativeBase: string): Promise<void> {
      if (result.length >= maxFiles) {
        return;
      }

      const entries = await readdir(currentPath, { withFileTypes: true });

      for (const entry of entries) {
        if (result.length >= maxFiles) {
          return;
        }

        const relativePath = relativeBase ? path.join(relativeBase, entry.name) : entry.name;
        const fullPath = path.join(currentPath, entry.name);

        if (entry.isDirectory()) {
          if (!IGNORED_DIRS.has(entry.name)) {
            await walk(fullPath, relativePath);
          }
          continue;
        }

        result.push(relativePath.replaceAll(path.sep, "/"));
      }
    }

    await walk(workspacePath, "");
    return result.sort((left, right) => left.localeCompare(right));
  }

  private async selectFilesForContext(workspacePath: string, files: string[]): Promise<string[]> {
    const candidates = new Set<string>();

    for (const priority of PRIORITY_FILES) {
      const match = files.find((file) => file.endsWith(priority));
      if (match) {
        candidates.add(match);
      }
    }

    for (const file of files) {
      if (candidates.size >= 8) {
        break;
      }

      if (/\.(ts|tsx|js|jsx|py|go|rs|java|kt|rb|php|cs|swift|json|html|css|md)$/.test(file)) {
        try {
          const fileStat = await stat(path.join(workspacePath, file));
          if (fileStat.size <= 24_000) {
            candidates.add(file);
          }
        } catch {
          continue;
        }
      }
    }

    return Array.from(candidates).slice(0, 8);
  }
}

function renderFileDiff({
  after,
  before,
  path: relativePath,
  reason
}: {
  after: string;
  before: string | null;
  path: string;
  reason: string;
}): string {
  const beforeLines = before === null ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const afterLines = after.replace(/\r\n/g, "\n").split("\n");
  const header = [
    `File: ${relativePath}`,
    `Reason: ${reason || "AI-generated change"}`,
    before === null ? "Status: new file" : "Status: update file",
    before === null ? "--- /dev/null" : `--- a/${relativePath}`,
    `+++ b/${relativePath}`,
    "@@"
  ];

  if (before === null) {
    return [...header, ...afterLines.map((line) => `+${line}`)].join("\n");
  }

  const maxLines = Math.max(beforeLines.length, afterLines.length);
  const diffLines: string[] = [];

  for (let index = 0; index < maxLines; index += 1) {
    const beforeLine = beforeLines[index];
    const afterLine = afterLines[index];

    if (beforeLine === afterLine) {
      if (diffLines.length < 8 || index > maxLines - 8) {
        diffLines.push(` ${beforeLine ?? ""}`);
      } else if (diffLines[diffLines.length - 1] !== " ...") {
        diffLines.push(" ...");
      }
      continue;
    }

    if (beforeLine !== undefined) {
      diffLines.push(`-${beforeLine}`);
    }

    if (afterLine !== undefined) {
      diffLines.push(`+${afterLine}`);
    }
  }

  return [...header, ...diffLines.slice(0, 500)].join("\n");
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath.replaceAll("\\", "/").replace(/^\.?\//, "").replace(/\/+/g, "/").trim();
}
