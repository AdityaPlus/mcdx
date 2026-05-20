import type { ToolHandler, ToolExecutionContext } from "../definitions.js";
import { BrowserService } from "../../browser/service.js";

let _browserService: BrowserService | null = null;

export function setBrowserService(service: BrowserService): void {
  _browserService = service;
}

const handler: ToolHandler = async (args, context) => {
  const { url } = (args as { url: string }) || {};

  if (!url || typeof url !== "string") {
    return { tool: "browser_navigate", content: "Error: 'url' argument is required and must be a string.", isError: true };
  }

  if (_browserService) {
    const result = await _browserService.navigate(url);
    if (!result.success) {
      return { tool: "browser_navigate", content: result.error || "Navigation failed.", isError: true };
    }
    const page = result.page;
    return {
      tool: "browser_navigate",
      content: [
        `URL: ${page?.url || url}`,
        `Status: loaded`,
        `Title: ${page?.title || "(no title)"}`,
        `Content-Type: text/html`,
        `Loaded at: ${page?.loadedAt ? new Date(page.loadedAt).toISOString() : "unknown"}`,
        "",
        page?.content?.slice(0, 8000) || "(no content)"
      ].join("\n")
    };
  }

  // Fallback: direct fetch (headless mode)
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(30000)
    });

    const text = await response.text();
    const contentType = response.headers.get("content-type") || "";

    if (!contentType.includes("text/html") && !contentType.includes("application/json")) {
      return {
        tool: "browser_navigate",
        content: `URL ${url} returned ${contentType}, which is not a browsable format. Only HTML and JSON are supported.`,
        isError: true
      };
    }

    const title = extractTitle(text) || "(no title)";
    const truncated = text.length > 8000 ? text.slice(0, 8000) + "\n... (truncated)" : text;

    return {
      tool: "browser_navigate",
      content: [
        `URL: ${url}`,
        `Status: ${response.status} ${response.statusText}`,
        `Title: ${title}`,
        `Content-Type: ${contentType}`,
        "",
        truncated
      ].join("\n")
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown browser error";
    return { tool: "browser_navigate", content: `Failed to navigate to ${url}: ${message}`, isError: true };
  }
};

function extractTitle(html: string): string | null {
  const match = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return match?.[1]?.trim() || null;
}

export default handler;
