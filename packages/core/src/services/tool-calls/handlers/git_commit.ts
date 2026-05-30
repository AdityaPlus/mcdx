import type { ToolHandler } from "../definitions.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFilePromised = promisify(execFile);

const handler: ToolHandler = async (args, context) => {
  const { message, files, amend, no_verify, draft, signoff } = (args as {
    message: string;
    files?: string[];
    amend?: boolean;
    no_verify?: boolean;
    draft?: boolean;
    signoff?: boolean;
  }) || {};

  if (!message) {
    return { tool: "git_commit", content: "Error: 'message' argument is required.", isError: true };
  }

  try {
    let gitAddArgs: string[];

    if (files && files.length > 0) {
      gitAddArgs = ["add", ...files];
    } else {
      gitAddArgs = ["add", "."];
    }

    await execFilePromised("git", gitAddArgs, { cwd: context.workspacePath, maxBuffer: 1024 * 1024 });

    const commitArgs = ["commit", "-m", message];

    if (amend) {
      commitArgs.push("--amend");
    }

    if (no_verify) {
      commitArgs.push("--no-verify");
    }

    if (draft) {
      commitArgs.push("--draft");
    }

    if (signoff) {
      commitArgs.push("-s");
    }

    const { stdout, stderr } = await execFilePromised("git", commitArgs, {
      cwd: context.workspacePath,
      maxBuffer: 1024 * 1024
    });

    const output = [
      `Committed: ${message}`,
      stdout.trim() || "(no additional output)"
    ];

    if (stderr.trim()) {
      output.push("", "Warnings:", stderr.trim());
    }

    return { tool: "git_commit", content: output.join("\n") };
  } catch (error) {
    const message2 = error instanceof Error ? error.message : "Unknown git error";
    return { tool: "git_commit", content: `Git commit error: ${message2}`, isError: true };
  }
};

export default handler;
