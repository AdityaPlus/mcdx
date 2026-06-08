import type { ToolHandler } from "../definitions.js";
import type { CommandRunner } from "../../command-runner.js";

const handler: ToolHandler = async (args, context) => {
  const { command, timeoutMs } = (args as { command: string; timeoutMs?: number }) || {};

  if (!command || typeof command !== "string") {
    return { tool: "execute_command", content: "Error: 'command' argument is required and must be a string.", isError: true };
  }

  const timeout = timeoutMs || 600000;

  const result = await context.commandRunner.run(command, context.workspacePath, timeout, context.abortSignal);

  const output = [
    `Command: ${command}`,
    `Working directory: ${context.workspacePath}`,
    `Exit code: ${result.code ?? "process error"}`,
    `Duration: ${result.durationMs}ms`,
    "",
    result.combined || "(no output)"
  ];

  return {
    tool: "execute_command",
    content: output.join("\n"),
    isError: !result.success
  };
};

export default handler;
