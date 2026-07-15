import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { HistoricalKnowledgeEntry, ThreadMemory, RunSummaryRecord } from "@codenoker/shared";

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into",
  "your", "will", "have", "should", "make", "build", "create",
  "update", "modify", "project", "files", "code", "function", "class",
  "import", "export", "const", "let", "var", "return", "if", "else",
  "not", "but", "can", "been", "have", "has", "had", "are", "was", "were"
]);

const DEV_SYNONYM_GROUPS: Record<string, string[]> = {
  "auth": ["authentication", "login", "signin", "signin", "sign-in", "password", "credentials", "token", "jwt", "oauth"],
  "deploy": ["deployment", "deploy", "push", "release", "publish", "rollout", "ship"],
  "route": ["routing", "router", "endpoint", "api", "handler", "middleware"],
  "component": ["components", "widget", "module", "component", "ui", "view"],
  "test": ["tests", "testing", "spec", "specs", "specification", "validation", "qa"],
  "config": ["configuration", "settings", "options", "env", "environment", "enviorment"],
  "database": ["db", "database", "sql", "nosql", "mongo", "postgres", "mysql", "sqlite", "redis"],
  "state": ["state", "store", "reducer", "context", "global", "local", "reactive"],
  "error": ["error", "exception", "crash", "fail", "bug", "issue", "error", "stack"],
  "style": ["style", "css", "theme", "design", "ui", "look", "appearance"],
  "format": ["format", "formatter", "pretty", "beautify", "lint", "prettier"],
  "build": ["build", "bundle", "compile", "webpack", "vite", "rollup", "tsc"],
  "server": ["server", "backend", "api", "rest", "graphql", "express", "fastify", "http"],
  "client": ["client", "frontend", "ui", "browser", "app", "react", "vue", "svelte"],
  "docker": ["docker", "container", "compose", "image", "kubernetes", "k8s", "helm"],
};

const DEV_SYNONYM_MAP: Map<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [canonical, variants] of Object.entries(DEV_SYNONYM_GROUPS)) {
    for (const variant of variants) {
      map.set(variant.toLowerCase(), canonical.toLowerCase());
    }
  }
  return map;
})();

function getSynonyms(term: string): string[] {
  const lower = term.toLowerCase();
  const canonical = DEV_SYNONYM_MAP.get(lower);
  if (canonical) {
    const group = DEV_SYNONYM_GROUPS[canonical];
    return group ? group.filter(s => s !== canonical) : [];
  }
  return [];
}

function extractTerms(text: string): string[] {
  const normalized = text.toLowerCase()
    .replace(/[^a-z0-9\s/._-]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
  return Array.from(new Set(normalized));
}

function scoreOverlap(terms: string[], haystack: string): number {
  if (terms.length === 0) return 0;
  const lower = haystack.toLowerCase();
  return terms.reduce((score, term) => score + (lower.includes(term) ? 1 : 0), 0);
}

function scoreTermWithSynonyms(term: string, haystack: string): number {
  const lower = haystack.toLowerCase();
  const hasDirect = lower.includes(term);

  const synonyms = getSynonyms(term);
  let synonymScore = 0;
  for (const syn of synonyms) {
    if (lower.includes(syn)) {
      synonymScore += 0.8;
    }
  }

  if (hasDirect) return 1 + synonymScore * 0.3;
  if (synonymScore > 0) return synonymScore;
  return 0;
}

function temporalDecay(updatedAt: string, now: number): number {
  const daysSince = (now - new Date(updatedAt).getTime()) / (1000 * 60 * 60 * 24);
  return 1 / Math.pow(1 + daysSince, 0.3);
}

export interface KnowledgeQuery {
  goal: string;
  workspacePath: string;
  projectId: string;
  topK?: number;
  workspaceFiles?: string[];
}

export interface KnowledgeResult {
  entries: HistoricalKnowledgeEntry[];
  memories: ThreadMemory[];
  relevanceScore: number;
}

export class KnowledgeStore {
  private readonly dataDir: string;
  private readonly knowledgeFile: string;
  private readonly knowledgeTextFile: string;
  private memoryFile: string;
  private memoryTextFile: string;

  private knowledge: HistoricalKnowledgeEntry[] = [];
  private memories: ThreadMemory[] = [];

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.knowledgeFile = path.join(dataDir, "knowledge.json");
    this.knowledgeTextFile = path.join(dataDir, "knowledge.txt");
    this.memoryFile = path.join(dataDir, "thread-memory.json");
    this.memoryTextFile = path.join(dataDir, "thread-memory.txt");
  }

  async load(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });

    try {
      const raw = await readFile(this.knowledgeFile, "utf8");
      this.knowledge = JSON.parse(raw) as HistoricalKnowledgeEntry[];
    } catch {
      this.knowledge = [];
    }

    try {
      const raw = await readFile(this.memoryFile, "utf8");
      this.memories = JSON.parse(raw) as ThreadMemory[];
    } catch {
      this.memories = [];
    }
  }

  async save(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    await writeFile(this.knowledgeFile, JSON.stringify(this.knowledge, null, 2), "utf8");
    await writeFile(this.memoryFile, JSON.stringify(this.memories, null, 2), "utf8");
    await writeFile(this.knowledgeTextFile, formatKnowledgeText(this.knowledge), "utf8");
    await writeFile(this.memoryTextFile, formatMemoryText(this.memories), "utf8");
  }

  async storeKnowledge(entry: Omit<HistoricalKnowledgeEntry, "id" | "createdAt" | "updatedAt">): Promise<HistoricalKnowledgeEntry> {
    const now = new Date().toISOString();
    const fullEntry: HistoricalKnowledgeEntry = {
      ...entry,
      id: `knowledge_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: now,
      updatedAt: now
    };
    this.knowledge.unshift(fullEntry);
    if (this.knowledge.length > 200) this.knowledge.pop();
    await this.save();
    return fullEntry;
  }

  async storeMemory(entry: Omit<ThreadMemory, "id" | "updatedAt">): Promise<ThreadMemory> {
    const existingIndex = this.memories.findIndex(
      (m) => m.threadId === entry.threadId && m.projectId === entry.projectId
    );

    const now = new Date().toISOString();

    if (existingIndex >= 0) {
      const existing = this.memories[existingIndex];
      const merged: ThreadMemory = {
        ...existing,
        recentGoals: [...new Set([...entry.recentGoals, ...existing.recentGoals])].slice(0, 20),
        intentHistory: [...new Set([...entry.intentHistory, ...existing.intentHistory])].slice(0, 50),
        updatedAt: now
      };
      this.memories[existingIndex] = merged;
    } else {
      const fullEntry: ThreadMemory = {
        ...entry,
        id: `memory_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        updatedAt: now
      };
      this.memories.unshift(fullEntry);
      if (this.memories.length > 100) this.memories.pop();
    }

    await this.save();
    return this.memories.find((m) => m.threadId === entry.threadId && m.projectId === entry.projectId) || this.memories[0];
  }

  async queryKnowledge(query: KnowledgeQuery): Promise<KnowledgeResult> {
    const queryTerms = extractTerms(query.goal);
    const workspaceFiles = query.workspaceFiles || [];
    const now = Date.now();

    const scored = this.knowledge
      .filter((entry) => entry.projectId === query.projectId)
      .map((entry) => {
        const goalScore = queryTerms.reduce((score, term) => score + scoreTermWithSynonyms(term, entry.goal), 0);
        const summaryScore = queryTerms.reduce((score, term) => score + scoreTermWithSynonyms(term, entry.summary), 0);
        const triggerScore = queryTerms.reduce((score, term) => score + scoreTermWithSynonyms(term, entry.triggers.join(" ")), 0);
        const patternScore = queryTerms.reduce((score, term) => score + scoreTermWithSynonyms(term, entry.solutionPatterns.join(" ")), 0);
        const fileScore = entry.changedFiles.some((f) => workspaceFiles.includes(f)) ? 10 : 0;
        const recencyScore = temporalDecay(entry.updatedAt, now);
        const totalScore = (goalScore * 1.5 + summaryScore + triggerScore * 1.2 + patternScore + fileScore) * recencyScore;
        return { entry, score: totalScore };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score);

    const topEntries = scored.slice(0, query.topK || 5).map((r) => r.entry);
    const maxScore = scored.length > 0 ? scored[0].score : 0;

    const relevantMemories = this.memories
      .filter((m) => m.projectId === query.projectId)
      .filter((m) => {
        const goalScore = queryTerms.reduce((score, term) => score + scoreTermWithSynonyms(term, m.recentGoals.join(" ")), 0);
        return goalScore > 0;
      })
      .sort((a, b) => {
        const scoreA = queryTerms.reduce((s, term) => s + scoreTermWithSynonyms(term, a.recentGoals.join(" ")), 0);
        const scoreB = queryTerms.reduce((s, term) => s + scoreTermWithSynonyms(term, b.recentGoals.join(" ")), 0);
        return scoreB - scoreA;
      })
      .slice(0, 3);

    return {
      entries: topEntries,
      memories: relevantMemories,
      relevanceScore: maxScore > 0 ? Math.min(1, maxScore / 10) : 0
    };
  }

  async storeRunSummary(summary: Omit<RunSummaryRecord, "id" | "createdAt" | "updatedAt">, projectId: string): Promise<void> {
    const entry: HistoricalKnowledgeEntry = {
      id: `knowledge_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      projectId,
      sourceRunId: summary.runId,
      goal: summary.overview,
      summary: summary.overview,
      triggers: extractTerms(summary.overview),
      solutionPatterns: [...summary.whatBuilt, ...summary.howItWorks].slice(0, 10),
      changedFiles: summary.whatBuilt.map((w) => w.replace(/Updated /, "").replace(/\./, "")).slice(0, 20),
      successfulCommands: summary.runInstructions,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await this.storeKnowledge(entry);
  }

  private async _getWorkspaceFiles(_workspacePath: string): Promise<string[]> {
    return [];
  }

  async getRecentMemories(threadId: string, projectId: string, limit: number = 5): Promise<string[]> {
    const memory = this.memories.find(
      (m) => m.threadId === threadId && m.projectId === projectId
    );
    if (!memory) return [];
    return memory.recentGoals.slice(-limit);
  }

  async getRelatedPatterns(goal: string, projectId: string): Promise<string[]> {
    const queryTerms = extractTerms(goal);
    const results = this.knowledge
      .filter((e) => e.projectId === projectId)
      .map((e) => {
        const score = queryTerms.reduce((s, t) => s + scoreTermWithSynonyms(t, e.goal + " " + e.summary), 0);
        return { patterns: e.solutionPatterns, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score);

    const patterns: string[] = [];
    for (const r of results) {
      for (const p of r.patterns) {
        if (!patterns.includes(p)) patterns.push(p);
      }
    }
    return patterns.slice(0, 10);
  }

  async clearKnowledge(): Promise<void> {
    this.knowledge = [];
    await this.save();
  }

  async clearKnowledgeByProject(projectId: string): Promise<void> {
    this.knowledge = this.knowledge.filter((entry) => entry.projectId !== projectId);
    await this.save();
  }

  async clearMemories(): Promise<void> {
    this.memories = [];
    await this.save();
  }

  async clearMemoriesByProject(projectId: string): Promise<void> {
    this.memories = this.memories.filter((m) => m.projectId !== projectId);
    await this.save();
  }
}

function formatKnowledgeText(entries: HistoricalKnowledgeEntry[]): string {
  if (entries.length === 0) {
    return "Historical Knowledge\nnone\n";
  }

  return [
    "Historical Knowledge",
    ...entries.map((entry) => [
      "",
      `Goal: ${clipText(entry.goal, 240)}`,
      `Summary: ${clipText(entry.summary, 360)}`,
      `Triggers: ${compactTextList(entry.triggers, 12)}`,
      `Patterns: ${compactTextList(entry.solutionPatterns, 8)}`,
      `Changed files: ${compactTextList(entry.changedFiles, 12)}`,
      `Successful commands: ${compactTextList(entry.successfulCommands, 6)}`,
      `Updated: ${entry.updatedAt}`
    ].join("\n"))
  ].join("\n");
}

function formatMemoryText(memories: ThreadMemory[]): string {
  if (memories.length === 0) {
    return "Thread Memory\nnone\n";
  }

  return [
    "Thread Memory",
    ...memories.map((memory) => [
      "",
      `Thread: ${memory.threadId}`,
      `Project: ${memory.projectId}`,
      `Recent goals: ${compactTextList(memory.recentGoals.slice(-10), 10)}`,
      `Intent history: ${compactTextList(memory.intentHistory.slice(-12), 12)}`,
      `Updated: ${memory.updatedAt}`
    ].join("\n"))
  ].join("\n");
}

function compactTextList(items: string[], limit: number): string {
  const normalized = items.map((item) => clipText(item, 180)).filter(Boolean);
  if (normalized.length === 0) return "none";
  if (normalized.length <= limit) return normalized.join(", ");
  return `${normalized.slice(0, limit).join(", ")}, +${normalized.length - limit} more`;
}

function clipText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}
