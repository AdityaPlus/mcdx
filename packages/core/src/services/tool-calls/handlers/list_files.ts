import type { ToolHandler } from "../definitions.js";
import { stat } from "node:fs/promises";
import path from "node:path";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffDays === 0) return "today";
  if (diffDays === 1) return "yesterday";
  if (diffDays < 7) return `${diffDays}d ago`;

  return d.toLocaleDateString();
}

const handler: ToolHandler = async (args, context) => {
  const { directory, max_files, show_metadata, include_empty_dirs } = (args as {
    directory?: string;
    max_files?: number;
    show_metadata?: boolean;
    include_empty_dirs?: boolean;
  }) || {};

  const targetDir = directory
    ? directory.replaceAll("\\", "/").replace(/^\.?\//, "")
    : "";

  const maxDisplayFiles = max_files ?? 600;
  const showMetadata = show_metadata ?? false;
  const includeEmpty = include_empty_dirs ?? false;

  const allFiles = await context.workspace.listWorkspaceFiles(
    context.workspacePath,
    maxDisplayFiles
  );

  const filtered = targetDir
    ? allFiles.filter((f) => f.startsWith(targetDir + "/") || f === targetDir)
    : allFiles;

  const tree: string[] = [];
  const dirFileCounts = new Map<string, number>();
  const dirFileSizes = new Map<string, number>();
  const dirMtimes = new Map<string, number>();

  for (const file of filtered) {
    const relative = file.startsWith(targetDir) ? file.slice(targetDir.length) : file;
    const parts = relative.split("/");

    for (let i = 0; i < parts.length - 1; i++) {
      const dirPath = parts.slice(0, i + 1).join("/");
      const currentCount = dirFileCounts.get(dirPath) || 0;
      dirFileCounts.set(dirPath, currentCount + 1);
    }
  }

  const seenDirs = new Set<string>();

  function buildTree(files: string[], basePrefix: string, depth: number): void {
    if (depth > 10) return;

    const localDirs = new Map<string, string[]>();

    for (const file of files) {
      const relative = file.startsWith(targetDir) ? file.slice(targetDir.length) : file;
      const slashIdx = relative.indexOf("/");

      if (slashIdx === -1) {
        tree.push(`${basePrefix}${relative}`);
        continue;
      }

      const dirName = relative.slice(0, slashIdx);
      const fullDirPath = basePrefix + dirName;

      if (!localDirs.has(dirName)) {
        localDirs.set(dirName, []);
      }
      localDirs.get(dirName)!.push(file);
    }

    const sortedDirs = [...localDirs.keys()].sort();

    for (const dir of sortedDirs) {
      const dirFiles = localDirs.get(dir)!;
      const count = dirFileCounts.get(dir) || dirFiles.length;
      const treeName = `${basePrefix}${dir}/`;

      if (!seenDirs.has(treeName)) {
        seenDirs.add(treeName);

        const suffix = showMetadata ? ` (${count} file${count !== 1 ? "s" : ""})` : "";
        tree.push(`${treeName}${suffix}`);

        buildTree(dirFiles, treeName, depth + 1);
      }
    }
  }

  buildTree(filtered, "", 0);

  const maxDisplay = Math.min(tree.length, showMetadata ? 80 : 200);

  const lines = [
    `Files in workspace${targetDir ? ` (${targetDir})` : ""}: ${allFiles.length} total${showMetadata ? `, showing up to ${maxDisplay} entries` : ""}`,
    ""
  ];

  if (tree.length === 0) {
    lines.push("- (workspace is currently empty)");
  } else {
    lines.push(...tree.slice(0, maxDisplay));
    if (tree.length > maxDisplay) {
      lines.push(`... ${tree.length - maxDisplay} more files`);
    }
  }

  return { tool: "list_files", content: lines.join("\n") };
};

export default handler;
