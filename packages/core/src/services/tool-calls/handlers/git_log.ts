import type { ToolHandler } from "../definitions.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFilePromised = promisify(execFile);

const handler: ToolHandler = async (args, context) => {
  const { maxCount, path: targetPath, offset, format } = (args as {
    maxCount?: number;
    path?: string;
    offset?: number;
    format?: string;
  }) || {};

  const count = maxCount || 20;
  const skipOffset = offset || 0;
  const pathArg = targetPath ? ["--", targetPath] : [];

  const defaultFormat = "%h|%s|%an|%ar";

  try {
    const { stdout } = await execFilePromised("git", [
      "log",
      `-${count}`,
      `--skip=${skipOffset}`,
      `--pretty=format:${format || defaultFormat}`,
      "--name-only",
      "--diff-filter=ACMR",
      ...pathArg
    ], {
      cwd: context.workspacePath,
      maxBuffer: 1024 * 1024 * 10
    });

    if (!stdout.trim()) {
      return { tool: "git_log", content: "(no commits)" };
    }

    const lines = stdout.trim().split("\n");
    const result: string[] = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      if (!line || !line.startsWith("|")) {
        result.push(line);
        i++;
        continue;
      }

      const parts = line.slice(1).split("|");
      if (parts.length >= 4) {
        const [hash, subject, author, date] = parts;
        result.push(`${hash} ${subject} (${author}, ${date})`);
      } else {
        result.push(line);
      }
      i++;

      const fileLines: string[] = [];
      while (i < lines.length && lines[i] && !lines[i].startsWith("|")) {
        fileLines.push(`  - ${lines[i]}`);
        i++;
      }
      result.push(...fileLines);
      result.push("");
    }

    return {
      tool: "git_log",
      content: result.join("\n").trim()
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown git error";
    return { tool: "git_log", content: `Git log error: ${message}`, isError: true };
  }
};

export default handler;
