import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { HistoricalKnowledgeEntry, ThreadMemory, RunSummaryRecord } from "@mcodex/shared";

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into",
  "your", "will", "have", "should", "make", "build", "create",
  "update", "modify", "project", "files", "code", "function", "class",
  "import", "export", "const", "let", "var", "return", "if", "else",
  "not", "but", "can", "been", "have", "has", "had", "are", "was", "were"
]);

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

export class KnowledgeStore {
  private readonly dataDir: string;
  private readonly knowledgeFile: string;
  private memoryFile: string;

  private knowledge: HistoricalKnowledgeEntry[] = [];
  private memories: ThreadMemory[] = [];

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.knowledgeFile = path.join(dataDir, "knowledge.json");
    this.memoryFile = path.join(dataDir, "thread-memory.json");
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

  const scored = this.knowledge
      .filter((entry) => entry.projectId === query.projectId)
      .map((entry) => {
        const goalScore = scoreOverlap(queryTerms, entry.goal);
        const summaryScore = scoreOverlap(queryTerms, entry.summary);
        const triggerScore = scoreOverlap(queryTerms, entry.triggers.join(" "));
        const patternScore = scoreOverlap(queryTerms, entry.solutionPatterns.join(" "));
        const fileScore = entry.changedFiles.some((f) => workspaceFiles.includes(f)) ? 10 : 0;
        const totalScore = goalScore + summaryScore + triggerScore + patternScore + fileScore;
        return { entry, score: totalScore };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score);

    const topEntries = scored.slice(0, query.topK || 5).map((r) => r.entry);
    const maxScore = scored.length > 0 ? scored[0].score : 0;

    const relevantMemories = this.memories
      .filter((m) => m.projectId === query.projectId)
      .filter((m) => {
        const goalScore = scoreOverlap(queryTerms, m.recentGoals.join(" "));
        return goalScore > 0;
      })
      .sort((a, b) => {
        const scoreA = scoreOverlap(queryTerms, a.recentGoals.join(" "));
        const scoreB = scoreOverlap(queryTerms, b.recentGoals.join(" "));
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
        const score = scoreOverlap(queryTerms, e.goal + " " + e.summary);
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
