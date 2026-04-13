import type { ProviderKind, ProviderProfile, ProviderTestResult } from "@mcodex/shared";

interface ContentPart {
  type?: string;
  text?: string;
}

interface ChatCompletionChoice {
  message?: {
    content?: string | ContentPart[];
  };
  text?: string;
}

interface ChatCompletionResponse {
  choices?: ChatCompletionChoice[];
}

interface RequestOptions {
  responseFormat?: "json_object";
  temperature?: number;
}

export class ProviderRegistry {
  async testConnection(provider: ProviderProfile): Promise<ProviderTestResult> {
    try {
      const url = new URL("models", ensureTrailingSlash(provider.endpoint));
      const response = await fetch(url, {
        headers: this.buildHeaders(provider)
      });

      if (!response.ok) {
        return {
          ok: false,
          message: `HTTP ${response.status} while listing models.`,
          models: []
        };
      }

      const payload = await response.json().catch(() => null);
      const models = extractModelIds(payload);

      return {
        ok: true,
        message: models.length
          ? `Provider responded successfully. Found ${models.length} model(s).`
          : "Provider responded successfully.",
        models
      };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Unknown provider error.",
        models: []
      };
    }
  }

  async generateJson<T>(
    provider: ProviderProfile,
    model: string,
    systemPrompt: string,
    userPrompt: string
  ): Promise<T> {
    const attempts: Array<{ prompt: string; responseFormat?: "json_object" }> = [
      { prompt: systemPrompt, responseFormat: "json_object" },
      { prompt: `${systemPrompt}\nReturn valid JSON only. Do not include markdown fences.` },
      {
        prompt:
          `${systemPrompt}\n` +
          "Return only a JSON object with double-quoted keys. Do not add commentary before or after the JSON."
      }
    ];

    const failures: string[] = [];

    for (const attempt of attempts) {
      try {
        const content = await this.requestChatContent(provider, model, attempt.prompt, userPrompt, {
          responseFormat: attempt.responseFormat,
          temperature: 0.2
        });
        return parseJsonPayload<T>(content);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : "Unknown JSON generation error.");
      }
    }

    throw new Error(
      failures[failures.length - 1] ?? "Provider returned unusable JSON content."
    );
  }

  async generateText(
    provider: ProviderProfile,
    model: string,
    systemPrompt: string,
    userPrompt: string
  ): Promise<string> {
    const attempts = [
      systemPrompt,
      `${systemPrompt}\nReturn only the requested plain text. Do not include markdown fences or commentary.`
    ];

    const failures: string[] = [];

    for (const prompt of attempts) {
      try {
        const content = await this.requestChatContent(provider, model, prompt, userPrompt, {
          temperature: 0.2
        });
        const normalized = stripCodeFences(content).trimEnd();
        if (normalized) {
          return normalized;
        }
      } catch (error) {
        failures.push(error instanceof Error ? error.message : "Unknown text generation error.");
      }
    }

    throw new Error(failures[failures.length - 1] ?? "Provider returned empty text content.");
  }

  inferCapabilities(kind: ProviderKind): ProviderProfile["capabilities"] {
    switch (kind) {
      case "openai-cloud":
      case "openai-compatible":
        return { streaming: true, toolCalls: true, jsonMode: true, vision: true };
      case "anthropic":
      case "gemini":
        return { streaming: true, toolCalls: true, jsonMode: true, vision: true };
      case "ollama":
      case "lm-studio":
        return { streaming: true, toolCalls: false, jsonMode: true, vision: false };
      default:
        return { streaming: true, toolCalls: false, jsonMode: true, vision: false };
    }
  }

  private async requestChatContent(
    provider: ProviderProfile,
    model: string,
    systemPrompt: string,
    userPrompt: string,
    options: RequestOptions
  ): Promise<string> {
    const url = new URL("chat/completions", ensureTrailingSlash(provider.endpoint));
    const body: Record<string, unknown> = {
      model,
      temperature: options.temperature ?? 0.2,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
      ]
    };

    if (options.responseFormat) {
      body.response_format = { type: options.responseFormat };
    }

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...this.buildHeaders(provider)
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      throw new Error(await buildResponseError(response));
    }

    const data = (await response.json()) as ChatCompletionResponse;
    const content = extractChoiceContent(data);

    if (!content.trim()) {
      throw new Error("Provider returned an empty response.");
    }

    return content;
  }

  private buildHeaders(provider: ProviderProfile): HeadersInit {
    const headers = new Headers(provider.headers ?? {});

    if (provider.apiKeyRef && !headers.has("Authorization")) {
      const apiKey = process.env[provider.apiKeyRef];
      if (apiKey) {
        headers.set("Authorization", `Bearer ${apiKey}`);
      }
    }

    return headers;
  }
}

function ensureTrailingSlash(endpoint: string): string {
  return endpoint.endsWith("/") ? endpoint : `${endpoint}/`;
}

async function buildResponseError(response: Response): Promise<string> {
  let details = "";

  try {
    details = await response.text();
  } catch {
    details = "";
  }

  const suffix = details ? `: ${details.slice(0, 240)}` : ".";
  return `Provider returned HTTP ${response.status}${suffix}`;
}

function extractChoiceContent(data: ChatCompletionResponse): string {
  const choice = data.choices?.[0];

  if (!choice) {
    return "";
  }

  if (typeof choice.message?.content === "string") {
    return choice.message.content;
  }

  if (Array.isArray(choice.message?.content)) {
    return choice.message.content
      .map((part) => (typeof part === "string" ? part : part.text ?? ""))
      .join("");
  }

  if (typeof choice.text === "string") {
    return choice.text;
  }

  return "";
}

function extractModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }

  const data = Reflect.get(payload, "data");
  if (!Array.isArray(data)) {
    return [];
  }

  const modelIds = data
    .map((entry) => {
      if (!entry || typeof entry !== "object") {
        return "";
      }

      const id = Reflect.get(entry, "id");
      return typeof id === "string" ? id : "";
    })
    .filter(Boolean);

  return Array.from(new Set(modelIds)).sort((left, right) => left.localeCompare(right));
}

function stripCodeFences(content: string): string {
  const fenced = content.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
  return fenced ? fenced[1] : content;
}

function parseJsonPayload<T>(content: string): T {
  try {
    return JSON.parse(content) as T;
  } catch {
    const codeBlock = content.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
    if (codeBlock) {
      return JSON.parse(codeBlock) as T;
    }

    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");

    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(content.slice(start, end + 1)) as T;
    }

    throw new Error("Provider returned non-JSON content.");
  }
}
