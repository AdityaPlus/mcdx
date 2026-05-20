import type { ToolHandler } from "../definitions.js";
import { BrowserService } from "../../browser/service.js";

let _browserService: BrowserService | null = null;

export function setBrowserScreenshotService(service: BrowserService): void {
  _browserService = service;
}

const screenshotHandler: ToolHandler = async (_args, context) => {
  if (_browserService) {
    const result = await _browserService.screenshot();
    if (!result.success) {
      return { tool: "browser_screenshot", content: result.error || "Screenshot failed.", isError: true };
    }
    const data = result.data as { url: string; title: string; description: string; contentLength: number } | undefined;
    return {
      tool: "browser_screenshot",
      content: data
        ? [
          `Page: ${data.title} (${data.url})`,
          `Description: ${data.description}`,
          `Content length: ${data.contentLength} characters`
        ].join("\n")
        : "Screenshot captured. Page metadata available via browser_get_page."
    };
  }

  return {
    tool: "browser_screenshot",
    content: "Screenshot requires a page loaded via browser_navigate first.\n\nUse browser_navigate to load a page, then take a screenshot."
  };
};

export default screenshotHandler;
