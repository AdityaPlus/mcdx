export interface BrowserPage {
  url: string;
  title: string;
  content: string;
  html: string;
  loadedAt: number;
}

export interface BrowserResult {
  success: boolean;
  page?: BrowserPage;
  error?: string;
  data?: unknown;
}

export class BrowserService {
  private currentPage: BrowserPage | null = null;

  async navigate(url: string): Promise<BrowserResult> {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30000)
      });

      const contentType = response.headers.get("content-type") || "";
      if (!contentType.includes("text/html") && !contentType.includes("application/json")) {
        return { success: false, error: `URL returned ${contentType}. Only HTML and JSON are supported.` };
      }

      const html = await response.text();
      const title = this._extractTitle(html) || "(no title)";

      this.currentPage = {
        url,
        title,
        content: html.slice(0, 50000),
        html,
        loadedAt: Date.now()
      };

      return { success: true, page: this.currentPage };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown browser error";
      return { success: false, error: `Navigation failed: ${message}` };
    }
  }

  async evaluate(expression: string): Promise<BrowserResult> {
    if (!this.currentPage) {
      return { success: false, error: "No page loaded. Use navigate() first." };
    }

    try {
      const result = this._evaluateInContext(expression, this.currentPage);
      return { success: true, data: result };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Evaluation failed";
      return { success: false, error: message };
    }
  }

  async screenshot(): Promise<BrowserResult> {
    if (!this.currentPage) {
      return { success: false, error: "No page loaded." };
    }

    return {
      success: true,
      data: {
        url: this.currentPage.url,
        title: this.currentPage.title,
        description: this._describePage(this.currentPage),
        contentLength: this.currentPage.content.length
      }
    };
  }

  getPage(): BrowserPage | null {
    return this.currentPage;
  }

  clear(): void {
    this.currentPage = null;
  }

  private _extractTitle(html: string): string | null {
    const match = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    return match?.[1]?.trim() || null;
  }

  private _describePage(page: BrowserPage): string {
    const headings = page.html.match(/<h[1-6][^>]*>([^<]+)<\/h[1-6]>/gi) || [];
    const links = (page.html.match(/<a[^>]*href="([^"]+)"/gi) || []).length;
    const images = (page.html.match(/<img[^>]/gi) || []).length;

    return `${page.title} - ${headings.length} headings, ${links} links, ${images} images`;
  }

  private _evaluateInContext(expression: string, page: BrowserPage): unknown {
    const simplifiedHtml = this._stripHtml(page.html);
    const links = page.html.match(/<a[^>]*href="([^"]+)"/gi)?.map((a) => a.replace(/href="([^"]+)"/, "$1")) || [];
    const titles = page.html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || "";
    const headings = page.html.match(/<h[1-6][^>]*>([^<]+)<\/h[1-6]>/gi)?.map((h) => h.replace(/<\/?h[1-6][^>]*>/g, "")) || [];

    const context = {
      url: page.url,
      title: titles,
      links,
      headings,
      content: simplifiedHtml.slice(0, 10000),
      linkCount: links.length,
      headingCount: headings.length
    };

    try {
      const fn = new Function("context", `return (${expression})`);
      return fn(context);
    } catch {
      throw new Error(`JavaScript evaluation failed: ${expression}`);
    }
  }

  private _stripHtml(html: string): string {
    return html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&[a-z]+;/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
}
