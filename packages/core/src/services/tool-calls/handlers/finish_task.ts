import type { ToolHandler } from "../definitions.js";
import { readFile } from "node:fs/promises";

const handler: ToolHandler = async (args, context) => {
  const { success, final_summary } = (args as {
    success: boolean;
    final_summary: string;
  }) || {};

  if (success === undefined || !final_summary) {
    return { 
      tool: "finish_task", 
      content: "Error: 'success' (boolean) and 'final_summary' (string) are required arguments.", 
      isError: true 
    };
  }

  // Return a message so it can be appended to the chat log if necessary, 
  // though your main loop will likely catch this and exit immediately.
  return {
    tool: "finish_task",
    content: `Task finished with success=${success}. Summary: ${final_summary}`
  };
};

export default handler;