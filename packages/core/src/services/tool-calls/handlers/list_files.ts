import type { ToolHandler } from "../definitions.js";

const handler: ToolHandler = async (args, context) => {
  const { directory, maxDepth } = (args as { directory?: string; maxDepth?: number }) || {};

  const targetDir = directory
    ? directory.replaceAll("\\", "/").replace(/^\.?\//, "")
    : "";

  const maxFiles = maxDepth ? 300 : 600;

  const allFiles = await context.workspace.listWorkspaceFiles(
    context.workspacePath,
    maxFiles
  );

  const filtered = targetDir
    ? allFiles.filter((f) => f.startsWith(targetDir + "/") || f === targetDir)
    : allFiles;

  const tree: string[] = [];

  function buildTree(files: string[], basePrefix: string): void {
    const seenDirs = new Set<string>();

    for (const file of files) {
      const relative = file.startsWith(targetDir) ? file.slice(targetDir.length) : file;
        const slashIdx = relative.indexOf("/");

      if (slashIdx === -1) {
        tree.push(`${basePrefix}${relative}`);
        continue;
      }

      const dirName = relative.slice(0, slashIdx);
      if (seenDirs.has(dirName)) continue;
      seenDirs.add(dirName);

      tree.push(`${basePrefix}${dirName}/`);
    }

    for (const dir of [...seenDirs].sort()) {
      const dirFiles = filtered.filter((f: string) => {
        const rel = f.startsWith(targetDir) ? f.slice(targetDir.length) : f;
        const parts = rel.split("/");
        return parts[0] === dir && parts.length > 1;
      });
      buildTree(dirFiles, `${basePrefix}${dir}/`);
    }
  }

  buildTree(filtered, "");

  const maxDisplay = maxDepth ? Math.min(tree.length, 80) : Math.min(tree.length, 200);

  const lines = [
    `Files in workspace${targetDir ? ` (${targetDir})` : ""}: ${allFiles.length} total`,
    "",
    ...tree.slice(0, maxDisplay),
    tree.length > maxDisplay ? `... ${tree.length - maxDisplay} more files` : ""
  ];

  return { tool: "list_files", content: lines.join("\n") };
};

export default handler;
