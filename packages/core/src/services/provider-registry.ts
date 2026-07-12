import { AsyncLocalStorage } from "node:async_hooks";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { IncomingHttpHeaders } from "node:http";
import type { ProviderKind, ProviderProfile, ProviderTestResult } from "@codenoker/shared";

const DEFAULT_CHAT_IDLE_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS = 30 * 1000;
const CHAT_IDLE_TIMEOUT_ENV = "CODENOKER_PROVIDER_CHAT_IDLE_TIMEOUT_MS";
const DISCOVERY_IDLE_TIMEOUT_ENV = "CODENOKER_PROVIDER_DISCOVERY_IDLE_TIMEOUT_MS";

interface ContentPart {
  type?: string;
  text?: string;
}

interface ChatCompletionChoice {
  delta?: {
    content?: string | ContentPart[];
  };
  message?: {
    content?: string | ContentPart[];
  };
  text?: string;
}

interface ChatRequestOptions {
  responseFormat?: "json_object";
  temperature?: number;
}

interface ProviderHttpResponse {
  status: number;
  statusText: string;
  headers: IncomingHttpHeaders;
  body: string;
}

interface ProviderHttpChunkContext {
  status: number;
  statusText: string;
  headers: IncomingHttpHeaders;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: string;
    function: {
      name: string;
      arguments: string;
    };
  }>;
}

export interface ToolCallResult {
  tool_call_id: string;
  tool: string;
  content: string;
  isError: boolean;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: string;
}

export class ToolCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolCallError";
  }
}

export interface ProviderStreamEvent {
  type: "start" | "chunk" | "end";
  provider: ProviderProfile;
  model: string;
  activity: ProviderActivity;
  contentLength?: number;
}

export interface ProviderActivity {
  title: string;
  detail: string;
}

export type ProviderStreamHandler = (event: ProviderStreamEvent) => void;

export class ProviderRegistry {
  private readonly streamHandlers = new AsyncLocalStorage<ProviderStreamHandler>();

  async withStreamHandler<T>(
    handler: ProviderStreamHandler,
    task: () => Promise<T>
  ): Promise<T> {
    return this.streamHandlers.run(handler, task);
  }

  async testConnection(provider: ProviderProfile): Promise<ProviderTestResult> {
    try {
      const url = new URL("models", ensureTrailingSlash(provider.endpoint));
      const headers = this.buildHeaders(provider);
      headers.set("Accept", "application/json");
      const response = await requestProvider(url, {
        method: "GET",
        headers,
        timeoutMs: getConfiguredTimeoutMs(DISCOVERY_IDLE_TIMEOUT_ENV, DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS)
      });

      if (!isSuccessfulStatus(response.status)) {
        return {
          ok: false,
          message: `HTTP ${response.status} while listing models.`,
          models: []
        };
      }

      const payload = parseProviderJson(response.body);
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

  async generateJsonWithVision<T>(
    provider: ProviderProfile,
    model: string,
    systemPrompt: string,
    messages: Array<{ role: "user" | "assistant"; parts: Array<{ type: "text" | "image"; data?: string; text?: string }> }>
  ): Promise<T> {
    const attempts: Array<{ systemPrompt: string; messages: typeof messages }> = [
      { systemPrompt, messages },
      { systemPrompt: `${systemPrompt}\nReturn valid JSON only. Do not include markdown fences.`, messages }
    ];

    const failures: string[] = [];

    for (const attempt of attempts) {
      try {
        const content = await this.requestChatContentWithVision(provider, model, attempt.systemPrompt, attempt.messages, {
          responseFormat: "json_object" as const,
          temperature: 0.2
        });
        return parseJsonPayload<T>(content);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : "Unknown JSON generation error.");
      }
    }

    throw new Error(failures[failures.length - 1] ?? "Provider returned unusable JSON content.");
  }

  async generateTextWithVision(
    provider: ProviderProfile,
    model: string,
    systemPrompt: string,
    messages: Array<{ role: "user" | "assistant"; parts: Array<{ type: "text" | "image"; data?: string; text?: string }> }>
  ): Promise<string> {
    const attempts = [
      systemPrompt,
      `${systemPrompt}\nReturn only the requested plain text. Do not include markdown fences or commentary.`
    ];

    const failures: string[] = [];

    for (const attempt of attempts) {
      try {
        const content = await this.requestChatContentWithVision(provider, model, attempt, messages, {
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
    options: ChatRequestOptions
  ): Promise<string> {
    if (provider.capabilities.streaming) {
      try {
        return await this.requestChatContentOnce(provider, model, systemPrompt, userPrompt, options, true);
      } catch (error) {
        if (!isLikelyUnsupportedStreamingError(error)) {
          throw error;
        }
      }
    }
    return this.requestChatContentOnce(provider, model, systemPrompt, userPrompt, options, false);
  }

  private async requestChatContentOnce(
    provider: ProviderProfile,
    model: string,
    systemPrompt: string,
    userPrompt: string,
    options: ChatRequestOptions,
    stream: boolean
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

    if (stream) {
      body.stream = true;
    }

    const headers = this.buildHeaders(provider);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", stream ? "text/event-stream, application/json" : "application/json");

    const activity = describeProviderActivity(systemPrompt, userPrompt);
    const streamHandler = stream ? this.streamHandlers.getStore() : undefined;
    const streamParser = streamHandler
      ? createSseContentParser((content) => {
        streamHandler({ type: "chunk", provider, model, activity, contentLength: content.length });
      })
      : undefined;
    let shouldParseStream = false;
    let response: ProviderHttpResponse;

    streamHandler?.({ type: "start", provider, model, activity });

    try {
      response = await requestProvider(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        timeoutMs: getConfiguredTimeoutMs(CHAT_IDLE_TIMEOUT_ENV, DEFAULT_CHAT_IDLE_TIMEOUT_MS),
        onChunk: streamParser
          ? (chunk, context) => {
            if (!isSuccessfulStatus(context.status)) {
              return;
            }

            shouldParseStream ||= isEventStreamChunk(context.headers, chunk);
            if (shouldParseStream) {
              streamParser.push(chunk);
            }
          }
          : undefined
      });
    } finally {
      streamParser?.flush();
      streamHandler?.({ type: "end", provider, model, activity });
    }

    if (!isSuccessfulStatus(response.status)) {
      throw new ProviderHttpError(response.status, buildResponseError(response));
    }

    const content = isEventStreamResponse(response)
      ? extractStreamedChoiceContent(response.body)
      : extractChoiceContent(parseProviderJson(response.body));

    if (!content.trim()) {
      throw new Error("Provider returned an empty response.");
    }

    return content;
  }

  private buildHeaders(provider: ProviderProfile): Headers {
    const headers = new Headers(provider.headers ?? {});
    // console.log(JSON.stringify(headers));
    // console.log(provider.apiKeyRef);

    if (provider.apiKeyRef && !headers.has("Authorization")) {
      // const apiKey = process.env[provider.apiKeyRef];
      // if (apiKey) {
        headers.set("Authorization", `Bearer ${provider.apiKeyRef}`);
      // }
    }

    return headers;
  }

  private async requestChatContentWithVision(
    provider: ProviderProfile,
    model: string,
    systemPrompt: string,
    messages: Array<{ role: "user" | "assistant"; parts: Array<{ type: "text" | "image"; data?: string; text?: string }> }>,
    options: ChatRequestOptions
  ): Promise<string> {
    if (provider.capabilities.streaming) {
      try {
        return await this.requestWithVisionOnce(provider, model, systemPrompt, messages, options, true);
      } catch (error) {
        if (!isLikelyUnsupportedStreamingError(error)) {
          throw error;
        }
      }
    }
    return this.requestWithVisionOnce(provider, model, systemPrompt, messages, options, false);
  }

  private async requestWithVisionOnce(
    provider: ProviderProfile,
    model: string,
    systemPrompt: string,
    messages: Array<{ role: "user" | "assistant"; parts: Array<{ type: "text" | "image"; data?: string; text?: string }> }>,
    options: ChatRequestOptions,
    stream: boolean
  ): Promise<string> {
    const url = new URL("chat/completions", ensureTrailingSlash(provider.endpoint));
    const body: Record<string, unknown> = {
      model,
      temperature: options.temperature ?? 0.2,
      messages: [
        {
          role: "system",
          content: systemPrompt
        },
        {
          role: "user",
          content: messages.flatMap((m) => buildVisionContentParts(m.parts))
        }
      ]
    };

    if (options.responseFormat) {
      body.response_format = { type: options.responseFormat };
    }

    if (stream) {
      body.stream = true;
    }

    const headers = this.buildHeaders(provider);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", stream ? "text/event-stream, application/json" : "application/json");

    const allText = messages.map(m => m.parts.filter(p => p.type === "text").map(p => p.text).join("")).join("\n\n");
    const activity = describeProviderActivity(systemPrompt, allText);
    const streamHandler = stream ? this.streamHandlers.getStore() : undefined;
    const streamParser = streamHandler
      ? createSseContentParser((content) => {
        streamHandler({ type: "chunk", provider, model, activity, contentLength: content.length });
      })
      : undefined;
    let shouldParseStream = false;
    let response: ProviderHttpResponse;

    streamHandler?.({ type: "start", provider, model, activity });

    try {
      response = await requestProvider(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        timeoutMs: getConfiguredTimeoutMs(CHAT_IDLE_TIMEOUT_ENV, DEFAULT_CHAT_IDLE_TIMEOUT_MS),
        onChunk: streamParser
          ? (chunk, context) => {
            if (!isSuccessfulStatus(context.status)) {
              return;
            }
            shouldParseStream ||= isEventStreamChunk(context.headers, chunk);
            if (shouldParseStream) {
              streamParser.push(chunk);
            }
          }
          : undefined
      });
    } finally {
      streamParser?.flush();
      streamHandler?.({ type: "end", provider, model, activity });
    }

    if (!isSuccessfulStatus(response.status)) {
      throw new ProviderHttpError(response.status, buildResponseError(response));
    }

    const content = isEventStreamResponse(response)
      ? extractStreamedChoiceContent(response.body)
      : extractChoiceContent(parseProviderJson(response.body));

    if (!content.trim()) {
      throw new Error("Provider returned an empty response.");
    }

    return content;
  }

  async generateWithTools(
    provider: ProviderProfile,
    model: string,
    systemPrompt: string,
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    maxTurns: number,
    signal?: AbortSignal
  ): Promise<{
    content: string;
    toolCalls: ToolCallRequest[];
    needsToolResults: boolean;
  }> {
    let currentMessages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      ...messages.filter((m) => m.role !== "system")
    ];

    for (let turn = 0; turn < maxTurns; turn++) {
      throwIfAborted(signal);
      const content = await this.requestChatContentWithTools(provider, model, currentMessages, tools, signal);
      throwIfAborted(signal);

      const parsed = parseToolCallResponse(content);

      if (parsed.toolCalls.length > 0) {
        return {
          content: "",
          toolCalls: parsed.toolCalls,
          needsToolResults: true
        };
      }

      if (parsed.content) {
        return {
          content: parsed.content,
          toolCalls: [],
          needsToolResults: false
        };
      }

      currentMessages.push({
        role: "assistant",
        content: "[Empty response. Please respond with text or tool calls.]"
      });
    }

    throw new ToolCallError("Model exceeded max tool turns without producing a final response.");
  }

  async generateWithToolsStreaming(
    provider: ProviderProfile,
    model: string,
    systemPrompt: string,
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    maxTurns: number,
    onChunk: (text: string) => void,
    signal?: AbortSignal
  ): Promise<{
    content: string;
    toolCalls: ToolCallRequest[];
    needsToolResults: boolean;
  }> {
    let currentMessages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      ...messages.filter((m) => m.role !== "system")
    ];

    let accumulated = "";

    for (let turn = 0; turn < maxTurns; turn++) {
      throwIfAborted(signal);
      accumulated = await this.requestChatContentWithToolsStreaming(
        provider, model, currentMessages, tools, onChunk, signal
      );
      throwIfAborted(signal);
      // console.log("Accumulated: ", accumulated);
      const parsed = parseToolCallResponse(accumulated);
      // console.log("Parsed: ", parsed);

      if (parsed.toolCalls.length > 0) {
        return {
          content: "",
          toolCalls: parsed.toolCalls,
          needsToolResults: true
        };
      }

      if (parsed.content) {
        return {
          content: parsed.content,
          toolCalls: [],
          needsToolResults: false
        };
      }

      currentMessages.push({
        role: "assistant",
        content: "[Empty response. Please respond with text or tool calls.]"
      });
    }

    throw new ToolCallError("Model exceeded max tool turns without producing a final response.");
  }

  private async requestChatContentWithTools(
    provider: ProviderProfile,
    model: string,
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    signal?: AbortSignal
  ): Promise<string> {
    if (provider.capabilities.streaming) {
      try {
        return await this.requestWithToolsOnce(provider, model, messages, tools, true, signal);
      } catch (error) {
        if (!isLikelyUnsupportedStreamingError(error)) {
          throw error;
        }
      }
    }
    return this.requestWithToolsOnce(provider, model, messages, tools, false, signal);
  }

  private async requestWithToolsOnce(
    provider: ProviderProfile,
    model: string,
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    stream: boolean,
    signal?: AbortSignal
  ): Promise<string> {
    const url = new URL("chat/completions", ensureTrailingSlash(provider.endpoint));
    const body: Record<string, unknown> = {
      model,
      temperature: 0.2,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
        tool_call_id: m.tool_call_id,
        tool_calls: m.tool_calls
      })),
      tools: tools.map((t) => ({
        type: "function",
        function: t as { name: string; description: string; parameters: Record<string, unknown> }
      }))
    };

    if (stream) {
      body.stream = true;
    }

    const headers = this.buildHeaders(provider);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", stream ? "text/event-stream, application/json" : "application/json");

    const activity = { title: "Using tools", detail: "Executing tool calls via the provider API." };
    let response: ProviderHttpResponse;

    try {
      response = await requestProvider(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        timeoutMs: getConfiguredTimeoutMs(CHAT_IDLE_TIMEOUT_ENV, DEFAULT_CHAT_IDLE_TIMEOUT_MS),
        signal
      });
    } finally {
      // cleanup
    }

    if (!isSuccessfulStatus(response.status)) {
      throw new ProviderHttpError(response.status, buildResponseError(response));
    }

    if (!response.body.trim()) {
      throw new Error("Provider returned an empty response.");
    }

    return response.body;
  }

  private async requestChatContentWithToolsStreaming(
    provider: ProviderProfile,
    model: string,
    messages: ChatMessage[],
    tools: Array<Record<string, unknown>>,
    onChunk: (text: string) => void,
    signal?: AbortSignal
  ): Promise<string> {
    const url = new URL("chat/completions", ensureTrailingSlash(provider.endpoint));
    const body: Record<string, unknown> = {
      model,
      temperature: 0.2,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
        tool_call_id: m.tool_call_id,
        tool_calls: m.tool_calls
      })),
      tools: tools.map((t) => ({
        type: "function",
        function: t as { name: string; description: string; parameters: Record<string, unknown> }
      })),
      stream: true
    };

    const headers = this.buildHeaders(provider);
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "text/event-stream, application/json");

    const activity = { title: "Using tools", detail: "Executing tool calls via the provider API." };
    const streamHandler = this.streamHandlers.getStore();
    let shouldParseStream = false;
    const streamParser = createSseContentParser((content) => {
      onChunk(content);
      // streamHandler?.({ type: "chunk", provider, model, activity, contentLength: content.length });
    });

    // streamHandler?.({ type: "start", provider, model, activity });

    try {
      const response = await requestProvider(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        timeoutMs: getConfiguredTimeoutMs(CHAT_IDLE_TIMEOUT_ENV, DEFAULT_CHAT_IDLE_TIMEOUT_MS),
        signal,
        onChunk: (chunk, context) => {
          if (!isSuccessfulStatus(context.status)) {
            return;
          }

          shouldParseStream ||= isEventStreamChunk(context.headers, chunk);
          if (shouldParseStream) {
            streamParser.push(chunk);
          }
        }
      });

      onChunk("[[DONE]]");
      streamParser.flush();

      if (!isSuccessfulStatus(response.status)) {
        throw new ProviderHttpError(response.status, buildResponseError(response));
      }

      if (!response.body.trim()) {
        throw new Error("Provider returned an empty response.");
      }

      return response.body;
    } finally {
      onChunk("[[DONE]]");
      streamParser.flush();
      // streamHandler?.({ type: "end", provider, model, activity });
    }
  }
}

function parseToolCallResponse(content: string): { content: string; toolCalls: ToolCallRequest[] } {
  const trimmed = content.trim();

  const data = parseProviderJson(trimmed);
  const parsedCompletion = parseToolCallsFromChatPayload(data);
  if (parsedCompletion) {
    return parsedCompletion;
  }

  const ssePayloads = extractSseDataPayloads(trimmed).filter((payload) => payload !== "[DONE]");
  if (ssePayloads.length > 0) {
    const streamed = mergeStreamedToolPayloads(ssePayloads);
    if (streamed.toolCalls.length > 0) {
      return streamed;
    }

    const streamedXmlToolCalls = parseXmlToolCalls(streamed.content);
    if (streamedXmlToolCalls.length > 0) {
      return { content: "", toolCalls: streamedXmlToolCalls };
    }

    if (streamed.content) {
      return streamed;
    }
  }

  const xmlToolCalls = parseXmlToolCalls(trimmed);
  if (xmlToolCalls.length > 0) {
    return { content: "", toolCalls: xmlToolCalls };
  }

  return { content: trimmed, toolCalls: [] };
}

function parseXmlToolCalls(content: string): ToolCallRequest[] {
  const xmlMatches = Array.from(content.trim().matchAll(/<tool_call>\s*({[\s\S]*?})\s*<\/tool_call>/g));
  const toolCalls: ToolCallRequest[] = [];

  for (const match of xmlMatches) {
    try {
      const args = JSON.parse(match[1]);
      toolCalls.push({
        id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        name: args.name || args.function?.name || "unknown",
        arguments: typeof args.arguments === "string" ? args.arguments : JSON.stringify(args.arguments || args)
      });
    } catch {
      // skip malformed tool calls
    }
  }

  return toolCalls;
}

function parseToolCallsFromChatPayload(data: unknown): { content: string; toolCalls: ToolCallRequest[] } | null {
  if (!data || typeof data !== "object") {
    return null;
  }

  const choices = Reflect.get(data, "choices");
  if (!Array.isArray(choices) || choices.length === 0) {
    return null;
  }

  const contentParts: string[] = [];
  const toolCalls: ToolCallRequest[] = [];

  for (const choice of choices) {
    if (!choice || typeof choice !== "object") {
      continue;
    }

    const message = Reflect.get(choice, "message");
    if (message && typeof message === "object") {
      contentParts.push(extractContentValue(Reflect.get(message, "content") as string | ContentPart[] | undefined));
      toolCalls.push(...readCompleteToolCalls(message));
    }

    contentParts.push(extractContentValue(Reflect.get(choice, "content") as string | ContentPart[] | undefined));
    toolCalls.push(...readCompleteToolCalls(choice));
  }

  const content = contentParts.join("").trim();

  if (toolCalls.length === 0 && !content) {
    return null;
  }

  return { content: toolCalls.length > 0 ? "" : content, toolCalls };
}

function readCompleteToolCalls(container: object): ToolCallRequest[] {
  const value = Reflect.get(container, "tool_calls");
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry, index) => completeToolCallToRequest(entry, index))
    .filter((entry): entry is ToolCallRequest => Boolean(entry));
}

function completeToolCallToRequest(entry: unknown, index: number): ToolCallRequest | null {
  if (!entry || typeof entry !== "object") {
    return null;
  }

  const fn = Reflect.get(entry, "function");
  if (!fn || typeof fn !== "object") {
    return null;
  }

  const name = Reflect.get(fn, "name");
  if (typeof name !== "string" || !name.trim()) {
    return null;
  }

  const rawArgs = Reflect.get(fn, "arguments");
  const args = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {});
  const id = Reflect.get(entry, "id");

  return {
    id: typeof id === "string" && id.trim() ? id : `call_${Date.now()}_${index}`,
    name,
    arguments: args
  };
}

function mergeStreamedToolPayloads(payloads: string[]): { content: string; toolCalls: ToolCallRequest[] } {
  const contentParts: string[] = [];
  const toolCallParts = new Map<number, { id: string; name: string; arguments: string }>();

  for (const payload of payloads) {
    const data = parseProviderJson(payload);
    if (!data || typeof data !== "object") {
      continue;
    }

    const completion = parseToolCallsFromChatPayload(data);
    if (completion?.toolCalls.length) {
      return completion;
    }

    const choices = Reflect.get(data, "choices");
    if (!Array.isArray(choices)) {
      continue;
    }

    for (const choice of choices) {
      if (!choice || typeof choice !== "object") {
        continue;
      }

      const delta = Reflect.get(choice, "delta");
      if (!delta || typeof delta !== "object") {
        continue;
      }

      contentParts.push(extractContentValue(Reflect.get(delta, "content") as string | ContentPart[] | undefined));

      const deltaToolCalls = Reflect.get(delta, "tool_calls");
      if (!Array.isArray(deltaToolCalls)) {
        continue;
      }

      for (const entry of deltaToolCalls) {
        if (!entry || typeof entry !== "object") {
          continue;
        }

        const indexValue = Reflect.get(entry, "index");
        const index = typeof indexValue === "number" ? indexValue : toolCallParts.size;
        const current = toolCallParts.get(index) ?? { id: "", name: "", arguments: "" };
        const id = Reflect.get(entry, "id");
        if (typeof id === "string" && id) {
          current.id = id;
        }

        const fn = Reflect.get(entry, "function");
        if (fn && typeof fn === "object") {
          const name = Reflect.get(fn, "name");
          if (typeof name === "string") {
            current.name += name;
          }

          const args = Reflect.get(fn, "arguments");
          if (typeof args === "string") {
            current.arguments += args;
          }
        }

        toolCallParts.set(index, current);
      }
    }
  }

  const toolCalls = Array.from(toolCallParts.entries())
    .sort(([left], [right]) => left - right)
    .map(([index, entry]) => ({
      id: entry.id || `call_${Date.now()}_${index}`,
      name: entry.name,
      arguments: entry.arguments || "{}"
    }))
    .filter((entry) => entry.name);

  return {
    content: toolCalls.length > 0 ? "" : contentParts.join("").trim(),
    toolCalls
  };
}

function ensureTrailingSlash(endpoint: string): string {
  return endpoint.endsWith("/") ? endpoint : `${endpoint}/`;
}

function buildResponseError(response: ProviderHttpResponse): string {
  const details = response.body.trim();
  const statusText = response.statusText ? ` ${response.statusText}` : "";
  const suffix = details ? `: ${details.slice(0, 240)}` : ".";
  return `Provider returned HTTP ${response.status}${statusText}${suffix}`;
}

function extractChoiceContent(data: unknown): string {
  if (!data || typeof data !== "object") {
    return "";
  }

  const choices = Reflect.get(data, "choices");
  if (!Array.isArray(choices)) {
    return "";
  }

  const choice = choices[0] as ChatCompletionChoice | undefined;

  if (!choice) {
    return "";
  }

  const deltaContent = extractContentValue(choice.delta?.content);

  if (deltaContent) {
    return deltaContent;
  }

  const messageContent = extractContentValue(choice.message?.content);

  return messageContent || choice.text || "";
}

function extractContentValue(content: string | ContentPart[] | undefined): string {
  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part.text ?? ""))
      .join("");
  }

  return "";
}

function extractStreamedChoiceContent(body: string): string {
  return extractSseDataPayloads(body)
    .map((payload) => {
      if (payload === "[DONE]") {
        return "";
      }

      return extractChoiceContent(parseProviderJson(payload));
    })
    .join("");
}

function extractSseDataPayloads(body: string): string[] {
  return body
    .replace(/\r\n/g, "\n")
    .split(/\n\n+/)
    .flatMap((event) => {
      const dataLines = event
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trimStart());

      return dataLines.length ? [dataLines.join("\n").trim()] : [];
    });
}

function createSseContentParser(onContent: (content: string) => void): {
  push(chunk: string): void;
  flush(): void;
} {
  let buffer = "";

  const processEvent = (event: string) => {
    const payloads = extractSseDataPayloads(`${event}\n\n`);

    for (const payload of payloads) {
      if (payload === "[DONE]") {
        continue;
      }

      const content = extractChoiceContent(parseProviderJson(payload));
      if (content) {
        onContent(content);
      }
    }
  };

  return {
    push(chunk) {
      buffer += chunk.replace(/\r\n/g, "\n");

      let separatorIndex = buffer.indexOf("\n\n");
      while (separatorIndex !== -1) {
        const event = buffer.slice(0, separatorIndex);
        buffer = buffer.slice(separatorIndex + 2);
        processEvent(event);
        separatorIndex = buffer.indexOf("\n\n");
      }
    },
    flush() {
      const event = buffer.trim();
      buffer = "";
      if (event) {
        processEvent(event);
      }
    }
  };
}

function isEventStreamResponse(response: ProviderHttpResponse): boolean {
  const contentType = getHeaderValue(response.headers, "content-type").toLowerCase();
  return contentType.includes("text/event-stream") || response.body.trimStart().startsWith("data:");
}

function isEventStreamChunk(headers: IncomingHttpHeaders, chunk: string): boolean {
  const contentType = getHeaderValue(headers, "content-type").toLowerCase();
  return contentType.includes("text/event-stream") || chunk.trimStart().startsWith("data:");
}

function getHeaderValue(headers: IncomingHttpHeaders, name: string): string {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(", ") : value ?? "";
}

function parseProviderJson(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

function describeProviderActivity(systemPrompt: string, userPrompt: string): ProviderActivity {
  const normalizedPrompt = systemPrompt.toLowerCase();
  const payload = parseProviderJson(userPrompt);

  if (normalizedPrompt.includes("software engineering request orchestrator")) {
    return {
      title: "Understanding the request",
      detail: "Classifying intent and choosing the right agent pipeline."
    };
  }

  if (normalizedPrompt.includes("senior product manager")) {
    return {
      title: "Drafting the specification",
      detail: "Turning the request into goals, constraints, and acceptance criteria."
    };
  }

  if (normalizedPrompt.includes("senior software architect")) {
    return {
      title: "Designing the architecture",
      detail: "Mapping components, data flow, risks, and rollout steps."
    };
  }

  if (normalizedPrompt.includes("senior engineering planner")) {
    return {
      title: "Building the task plan",
      detail: "Breaking the implementation into milestones and validation steps."
    };
  }

  if (normalizedPrompt.includes("senior software engineering critic")) {
    return {
      title: "Reviewing risks and checkpoints",
      detail: "Checking approval points, test focus, and implementation cautions."
    };
  }

  if (normalizedPrompt.includes("execution-planning agent")) {
    return {
      title: "Planning execution",
      detail: "Choosing concrete workspace tasks and validation steps."
    };
  }

  if (normalizedPrompt.includes("design the next implementation move")) {
    return {
      title: "Selecting implementation actions",
      detail: "Choosing files, commands, and validation for the next work slice."
    };
  }

  if (normalizedPrompt.includes("generate exactly one file")) {
    const file = readNestedString(payload, ["file", "path"]);
    const reason = readNestedString(payload, ["file", "reason"]) || readNestedString(payload, ["file", "purpose"]);
    return {
      title: file ? `Drafting ${file}` : "Drafting a workspace file",
      detail: reason || "Generating the file content for the planned change."
    };
  }

  if (normalizedPrompt.includes("self-healing worker")) {
    return {
      title: "Preparing a repair",
      detail: "Diagnosing the failed step and planning a focused self-heal action."
    };
  }

  if (normalizedPrompt.includes("release-summary agent")) {
    return {
      title: "Summarizing the run",
      detail: "Collecting what changed, how to run it, and any remaining work."
    };
  }

  if (normalizedPrompt.includes("autonomous completion assessor")) {
    return {
      title: "Checking completion",
      detail: "Deciding whether another autonomous pass is needed."
    };
  }

  if (normalizedPrompt.includes("critic agent in a codex-style desktop app")) {
    return {
      title: "Reviewing the workspace",
      detail: "Reading project context and producing actionable findings."
    };
  }

  if (normalizedPrompt.includes("explainer agent")) {
    return {
      title: "Preparing the answer",
      detail: "Using project context to answer without changing files."
    };
  }

  if (normalizedPrompt.includes("project-intelligence agent")) {
    return {
      title: "Analyzing the project",
      detail: "Reading workspace context and preparing a project-specific report."
    };
  }

  if (normalizedPrompt.includes("qa reporting agent")) {
    return {
      title: "Preparing QA findings",
      detail: "Reviewing validation results and summarizing issues."
    };
  }

  return {
    title: "Consulting the model",
    detail: "Waiting for the provider to finish this reasoning step."
  };
}

function readNestedString(value: unknown, path: string[]): string {
  let current = value;

  for (const key of path) {
    if (!current || typeof current !== "object") {
      return "";
    }

    current = Reflect.get(current, key);
  }

  return typeof current === "string" ? current.trim() : "";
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

function buildVisionContentParts(
  parts: Array<{ type: "text" | "image"; data?: string; text?: string }>
): Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string; detail: "high" } }> {
  const contentParts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string; detail: "high" } }> = [];

  for (const part of parts) {
    if (part.type === "text") {
      const text = part.text || "";
      if (text) {
        contentParts.push({ type: "text", text });
      }
      continue;
    }

    if (!part.data) {
      continue;
    }

    contentParts.push({
      type: "image_url",
      image_url: {
        url: normalizeImageDataUrl(part.data),
        detail: "high"
      }
    });
  }

  return contentParts;
}

function normalizeImageDataUrl(data: string): string {
  const trimmed = data.trim();
  if (trimmed.startsWith("data:")) {
    return trimmed;
  }

  return `data:${mimeTypeFromData(trimmed)};base64,${trimmed}`;
}

function mimeTypeFromData(data: string): string {
  const matches = data.match(/^data:([a-zA-Z0-9]+\/[a-zA-Z0-9+.|-]+);base64,/);
  if (matches && matches[1]) return matches[1];
  if (data.startsWith("/9j/")) return "image/jpeg";
  if (data.startsWith("iVBORw0KGgo")) return "image/png";
  if (data.startsWith("R0lGOD")) return "image/gif";
  if (data.startsWith("UklGR")) return "image/webp";
  return "image/png";
}

function stripCodeFences(content: string): string {
  const trimmed = content.trim();
  const match = trimmed.match(/^```[^\n]*\n([\s\S]*?)\n?```\s*$/);
  if (match) return match[1];
  // Try matching with trailing commentary
  const match2 = trimmed.match(/^```[^\n]*\n([\s\S]*?)```/);
  if (match2) return match2[1].trim();
  return trimmed;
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

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function createAbortError(): Error {
  const error = new Error("Provider request aborted.");
  error.name = "AbortError";
  return error;
}

function requestProvider(
  url: URL,
  options: {
    method: "GET" | "POST";
    headers: Headers;
    body?: string;
    timeoutMs: number;
    onChunk?: (chunk: string, context: ProviderHttpChunkContext) => void;
    signal?: AbortSignal;
  }
): Promise<ProviderHttpResponse> {
  return new Promise((resolve, reject) => {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      reject(new Error(`Unsupported provider protocol: ${url.protocol}`));
      return;
    }

    if (options.signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const headers = headersToRecord(options.headers);

    if (options.body && !hasHeader(headers, "content-length")) {
      headers["content-length"] = Buffer.byteLength(options.body).toString();
    }

    let settled = false;
    const cleanup = () => {
      options.signal?.removeEventListener("abort", abortRequest);
    };
    const settleResolve = (response: ProviderHttpResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(response);
    };
    const settleReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    let request: ReturnType<typeof httpRequest>;
    const abortRequest = () => {
      request.destroy(createAbortError());
    };

    request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: options.method,
        headers,
        agent: false,
        family: 4 // Force IPv4 to avoid ECONNREFUSED/IPv6 issues on local machine
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
          options.onChunk?.(chunk, {
            status: response.statusCode ?? 0,
            statusText: response.statusMessage ?? "",
            headers: response.headers
          });
        });
        response.on("end", () => {
          settleResolve({
            status: response.statusCode ?? 0,
            statusText: response.statusMessage ?? "",
            headers: response.headers,
            body
          });
        });
        response.on("error", settleReject);
      }
    );

    request.setTimeout(options.timeoutMs, () => {
      request.destroy(
        new Error(
          `Provider request timed out after ${formatDuration(options.timeoutMs)} without network activity.`
        )
      );
    });
    request.on("error", settleReject);
    options.signal?.addEventListener("abort", abortRequest, { once: true });
    if (options.signal?.aborted) {
      abortRequest();
      return;
    }

    if (options.body) {
      request.write(options.body);
    }

    request.end();
  });
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const normalizedName = name.toLowerCase();
  return Object.keys(headers).some((headerName) => headerName.toLowerCase() === normalizedName);
}

function isSuccessfulStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

function getConfiguredTimeoutMs(envName: string, fallbackMs: number): number {
  const value = process.env[envName];
  const parsed = value ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);

  if (seconds >= 3600) {
    return `${Math.round(seconds / 3600)} hour(s)`;
  }

  if (seconds >= 60) {
    return `${Math.round(seconds / 60)} minute(s)`;
  }

  return `${seconds} second(s)`;
}

function isLikelyUnsupportedStreamingError(error: unknown): boolean {
  return error instanceof ProviderHttpError && [400, 404, 405, 415, 422].includes(error.status);
}

class ProviderHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// --- Retry with exponential backoff and provider failover (#7) ---
export class ProviderRetryableError extends Error {
  readonly attempt: number;
  readonly nextRetryMs: number;
  constructor(message: string, attempt: number, nextRetryMs: number) {
    super(message);
    this.name = "ProviderRetryableError";
    this.attempt = attempt;
    this.nextRetryMs = nextRetryMs;
  }
}

export function isRetryableError(error: unknown): boolean {
  if (error instanceof ProviderHttpError) {
    return [408, 429, 500, 502, 503, 504].includes(error.status);
  }
  if (error instanceof Error) {
    if (error.message.includes("timeout") || error.message.includes("ETIMEDOUT") || error.message.includes("ECONNRESET") || error.message.includes("ECONNREFUSED")) {
      return true;
    }
    if (error.message.includes("abort") || error.message.includes("canceled")) {
      return false;
    }
  }
  return false;
}

export function computeBackoffMs(attempt: number, baseMs = 1000): number {
  const exponential = baseMs * Math.pow(2, attempt);
  const jitter = Math.random() * Math.min(exponential, 1000);
  return Math.round(exponential + jitter);
}
