import type { ToolHandler } from "../definitions.js";
import { getWatch, stopWatch } from "./watch_command.js";

const getWatchHandler: ToolHandler = async (args, context) => {
  const { watchId } = (args as { watchId: string }) || {};

  if (!watchId) {
    return { tool: "get_watch_status", content: "Error: 'watchId' argument is required.", isError: true };
  }

  const watch = await getWatch(watchId);

  if (!watch) {
    return { tool: "get_watch_status", content: `Watch not found: ${watchId}. It may have finished or been stopped.`, isError: true };
  }

  return {
    tool: "get_watch_status",
    content: [
      `Watch ID: ${watchId}`,
      `Exit code: ${watch.exitCode !== null ? watch.exitCode : "(still running)"}`,
      watch.exitCode !== null ? "Finished" : "Still running",
      "",
      watch.output || "(no output yet)"
    ].join("\n")
  };
};

const stopWatchHandler: ToolHandler = async (args, context) => {
  const { watchId } = (args as { watchId: string }) || {};

  if (!watchId) {
    return { tool: "stop_watch", content: "Error: 'watchId' argument is required.", isError: true };
  }

  const result = stopWatch(watchId);

  if (!result.stopped) {
    return { tool: "stop_watch", content: result.output, isError: true };
  }

  return {
    tool: "stop_watch",
    content: [
      `Stopped: ${watchId}`,
      `Exit code: ${result.exitCode}`,
      "",
      result.output || "(no output)"
    ].join("\n")
  };
};

export { getWatchHandler, stopWatchHandler };
