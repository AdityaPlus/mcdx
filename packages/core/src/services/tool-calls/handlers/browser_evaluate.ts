import type { ToolHandler } from "../definitions.js";
import { BrowserService } from "../../browser/service.js";

let _browserService: BrowserService | null = null;

export function setBrowserService(service: BrowserService): void {
  _browserService = service;
}

const handler: ToolHandler = async (args, context) => {
  const { expression } = (args as { expression: string }) || {};

  if (!expression) {
    return { tool: "browser_evaluate", content: "Error: 'expression' argument is required.", isError: true };
  }

  if (_browserService) {
    const result = await _browserService.evaluate(expression);
    if (!result.success) {
      return { tool: "browser_evaluate", content: result.error || "Evaluation failed.", isError: true };
    }
    return {
      tool: "browser_evaluate",
      content: JSON.stringify(result.data, null, 2) || "Evaluation completed with no output."
    };
  }

  // Fallback: cannot evaluate in headless mode without a page
  return {
    tool: "browser_evaluate",
    content: `Browser evaluate requires a page loaded via browser_navigate first.\nExpression: ${expression}\n\nCurrent page is not loaded. Use browser_navigate to load a page, then evaluate JavaScript on it.`
  };
};

export default handler;
export { handler as evaluateHandler };
