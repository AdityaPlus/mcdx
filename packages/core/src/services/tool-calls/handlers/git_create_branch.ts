import type { ToolHandler } from "../definitions.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFilePromised = promisify(execFile);

function isValidBranchName(name: string): boolean {
  const validPattern = /^(?!-)[^\/\s\.~^\?:\[\*][^\/\s\.~^\?:\[\*\/]*$/;
  return validPattern.test(name) && !name.includes("..") && name.length <= 255;
}

const handler: ToolHandler = async (args, context) => {
  const { branchName, startPoint, force } = (args as {
    branchName: string;
    startPoint?: string;
    force?: boolean;
  }) || {};

  if (!branchName) {
    return { tool: "git_create_branch", content: "Error: 'branchName' argument is required.", isError: true };
  }

  if (!isValidBranchName(branchName)) {
    return {
      tool: "git_create_branch",
      content: `Error: Invalid branch name: '${branchName}'. Branch names must not contain spaces, tildes, carets, colons, square brackets, or question marks, and must not start with a dash.`,
      isError: true
    };
  }

  try {
    const checkoutArgs: string[] = ["checkout", "-b", branchName];

    if (startPoint) {
      checkoutArgs.push(startPoint);
    }

    await execFilePromised("git", checkoutArgs, {
      cwd: context.workspacePath,
      maxBuffer: 1024 * 1024
    });

    const output = [`Created and switched to branch: ${branchName}`];

    if (startPoint) {
      output.push(`Based on: ${startPoint}`);
    }

    return { tool: "git_create_branch", content: output.join("\n") };
  } catch (error) {
    const message2 = error instanceof Error ? error.message : "Unknown git error";
    return { tool: "git_create_branch", content: `Git branch error: ${message2}`, isError: true };
  }
};

export default handler;
