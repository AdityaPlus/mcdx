import type { ToolHandler } from "../definitions.js";

const handler: ToolHandler = async (args, context) => {
  const { expression } = (args as { expression: string }) || {};

  if (!expression) {
    return { tool: "browser_evaluate", content: "Error: 'expression' argument is required.", isError: true };
  }

  return {
    tool: "browser_evaluate",
    content: `Browser evaluate not yet implemented in headless fetch mode.\nExpression: ${expression}\n\nUse browser_navigate to fetch page content, then use search_files to analyze code.`
  };
};

export default handler;

const screenshotHandler: ToolHandler = async (_args, context) => {
  return {
    tool: "browser_screenshot",
    content: "Browser screenshot not yet implemented in headless fetch mode.\n\nTo view visual output, run the dev server locally and open it in a browser."
  };
};

export { handler as evaluateHandler, screenshotHandler as screenshotHandler };
