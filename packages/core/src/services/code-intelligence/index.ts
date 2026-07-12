import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceFileMetadata, WorkspaceService } from "../workspace-service.js";

const INDEX_SCHEMA_VERSION = 1;
const DEFAULT_MAX_INDEX_FILES = 5000;
const MAX_INDEX_FILE_BYTES = 700_000;
const MAX_REFERENCES_PER_FILE = 3500;
const MAX_CONTEXT_CHARS = 220;

type ReferenceConfidence = "resolved" | "ambiguous" | "text";

export type CodeSymbolKind =
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "function"
  | "method"
  | "constructor"
  | "variable"
  | "constant"
  | "property"
  | "module"
  | "unknown";

export interface TextRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface CodeImport {
  specifier: string;
  importedNames: string[];
  defaultName?: string;
  namespaceName?: string;
  resolvedPath?: string;
  external: boolean;
  range: TextRange;
}

export interface CodeReference {
  name: string;
  filePath: string;
  range: TextRange;
  context: string;
  symbolId?: string;
  confidence: ReferenceConfidence;
}

export interface CodeSymbol {
  id: string;
  name: string;
  qualifiedName: string;
  kind: CodeSymbolKind;
  language: string;
  filePath: string;
  range: TextRange;
  selectionRange: TextRange;
  signature: string;
  exported: boolean;
  visibility?: string;
  containerName?: string;
  dependencies: string[];
  referenceCount: number;
}

export interface CodeFileIndex {
  path: string;
  language: string;
  size: number;
  mtimeMs: number;
  contentHash: string;
  indexedAt: string;
  symbols: CodeSymbol[];
  imports: CodeImport[];
  dependencies: string[];
  references: CodeReference[];
  skippedReason?: string;
}

export interface CodeIndexStats {
  indexedFiles: number;
  skippedFiles: number;
  symbolCount: number;
  referenceCount: number;
  resolvedReferenceCount: number;
  dependencyCount: number;
  languageBreakdown: Array<{ language: string; files: number; symbols: number }>;
  updatedAt: string;
}

export interface CodeIndexSummary extends CodeIndexStats {
  topSymbols: Array<{ symbolId: string; name: string; kind: CodeSymbolKind; filePath: string; references: number }>;
  hotFiles: Array<{ filePath: string; symbols: number; references: number; dependents: number }>;
}

export interface SymbolSearchOptions {
  query?: string;
  kind?: CodeSymbolKind;
  language?: string;
  filePath?: string;
  limit?: number;
}

export interface DefinitionQuery {
  symbolId?: string;
  symbol?: string;
  filePath?: string;
  line?: number;
  column?: number;
  includeAmbiguous?: boolean;
}

export interface RenamePreview {
  symbol: CodeSymbol;
  oldName: string;
  newName: string;
  editCount: number;
  files: Array<{
    path: string;
    edits: Array<{
      range: TextRange;
      before: string;
      after: string;
      context: string;
    }>;
  }>;
}

interface PersistedCodeIndex {
  schemaVersion: number;
  workspacePath: string;
  workspaceHash: string;
  createdAt: string;
  updatedAt: string;
  stats: CodeIndexStats;
  files: CodeFileIndex[];
}

interface InMemoryCodeIndex {
  snapshot: PersistedCodeIndex;
  filesByPath: Map<string, CodeFileIndex>;
  symbolsById: Map<string, CodeSymbol>;
  symbolsByName: Map<string, CodeSymbol[]>;
  referencesBySymbol: Map<string, CodeReference[]>;
  reverseDependencies: Map<string, string[]>;
}

interface RefreshOptions {
  force?: boolean;
  maxFiles?: number;
}

interface ParsedSymbolDraft {
  name: string;
  kind: CodeSymbolKind;
  range: TextRange;
  selectionRange: TextRange;
  signature: string;
  exported: boolean;
  visibility?: string;
  containerName?: string;
  qualifiedName?: string;
}

interface ParseContext {
  filePath: string;
  language: string;
  content: string;
  maskedContent: string;
  lines: string[];
  lineStarts: number[];
}

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".cs",
  ".swift",
  ".rb",
  ".php",
  ".scala",
  ".groovy",
  ".dart",
  ".vue",
  ".svelte",
  ".astro",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".xml",
  ".json",
  ".toml",
  ".yaml",
  ".yml",
  ".md"
]);

const TOKEN_PATTERN = /[$A-Za-z_][$\w]*/g;

const KEYWORDS = new Set([
  "abstract",
  "and",
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "crate",
  "def",
  "default",
  "defer",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "final",
  "finally",
  "for",
  "from",
  "func",
  "function",
  "get",
  "go",
  "if",
  "impl",
  "import",
  "in",
  "interface",
  "is",
  "let",
  "match",
  "module",
  "mut",
  "new",
  "nil",
  "none",
  "not",
  "null",
  "or",
  "package",
  "pass",
  "private",
  "protected",
  "public",
  "pub",
  "return",
  "self",
  "set",
  "static",
  "struct",
  "super",
  "switch",
  "this",
  "throw",
  "throws",
  "trait",
  "true",
  "try",
  "type",
  "undefined",
  "use",
  "using",
  "val",
  "var",
  "void",
  "when",
  "where",
  "while",
  "yield"
]);

export class CodeIntelligenceService {
  private readonly indexes = new Map<string, InMemoryCodeIndex>();

  constructor(
    private readonly dataDir: string,
    private readonly workspace: WorkspaceService
  ) {}

  async refreshIndex(workspacePath: string, options: RefreshOptions = {}): Promise<CodeIndexSummary> {
    const index = await this.buildOrLoadIndex(workspacePath, options);
    return summarizeIndex(index);
  }

  async getSummary(workspacePath: string): Promise<CodeIndexSummary> {
    const index = await this.buildOrLoadIndex(workspacePath);
    return summarizeIndex(index);
  }

  async searchSymbols(workspacePath: string, options: SymbolSearchOptions = {}): Promise<CodeSymbol[]> {
    const index = await this.buildOrLoadIndex(workspacePath);
    const query = normalizeSearchTerm(options.query || "");
    const limit = clampLimit(options.limit, 50, 200);
    const language = options.language?.toLowerCase();
    const filePath = options.filePath ? normalizeRelativePath(options.filePath) : undefined;

    return Array.from(index.symbolsById.values())
      .map((symbol) => ({
        symbol,
        score: scoreSymbolSearch(symbol, query)
      }))
      .filter(({ symbol, score }) => {
        if (query && score <= 0) return false;
        if (options.kind && symbol.kind !== options.kind) return false;
        if (language && symbol.language.toLowerCase() !== language) return false;
        if (filePath && symbol.filePath !== filePath) return false;
        return true;
      })
      .sort((left, right) => right.score - left.score || right.symbol.referenceCount - left.symbol.referenceCount || left.symbol.filePath.localeCompare(right.symbol.filePath))
      .slice(0, limit)
      .map((entry) => entry.symbol);
  }

  async findDefinitions(workspacePath: string, query: DefinitionQuery): Promise<CodeSymbol[]> {
    const index = await this.buildOrLoadIndex(workspacePath);

    if (query.symbolId) {
      const symbol = index.symbolsById.get(query.symbolId);
      return symbol ? [symbol] : [];
    }

    if (query.filePath && query.line && query.column) {
      const filePath = normalizeRelativePath(query.filePath);
      const file = index.filesByPath.get(filePath);
      if (!file) return [];

      const definitionAtPosition = file.symbols.find((symbol) => rangeContainsPosition(symbol.selectionRange, query.line!, query.column!));
      if (definitionAtPosition) {
        return [definitionAtPosition];
      }

      const referenceAtPosition = file.references.find((reference) => rangeContainsPosition(reference.range, query.line!, query.column!));
      if (referenceAtPosition?.symbolId) {
        const symbol = index.symbolsById.get(referenceAtPosition.symbolId);
        return symbol ? [symbol] : [];
      }

      if (referenceAtPosition) {
        return this.lookupSymbolsByName(index, referenceAtPosition.name, query.includeAmbiguous);
      }

      return [];
    }

    if (query.symbol) {
      return this.lookupSymbolsByName(index, query.symbol, query.includeAmbiguous);
    }

    return [];
  }

  async findReferences(
    workspacePath: string,
    query: DefinitionQuery & { includeDefinition?: boolean; limit?: number }
  ): Promise<{ symbol: CodeSymbol | null; references: CodeReference[] }> {
    const index = await this.buildOrLoadIndex(workspacePath);
    const definitions = await this.findDefinitions(workspacePath, query);
    const symbol = definitions[0] || null;
    const limit = clampLimit(query.limit, 200, 1000);

    if (symbol) {
      const references = [...(index.referencesBySymbol.get(symbol.id) || [])];
      if (query.includeDefinition) {
        references.unshift(symbolToDefinitionReference(symbol));
      }
      return { symbol, references: references.slice(0, limit) };
    }

    const name = query.symbol?.trim();
    if (!name) {
      return { symbol: null, references: [] };
    }

    const references = Array.from(index.filesByPath.values())
      .flatMap((file) => file.references.filter((reference) => reference.name === name))
      .slice(0, limit);

    return { symbol: null, references };
  }

  async getFileSymbols(workspacePath: string, filePath: string): Promise<{ file: CodeFileIndex | null; symbols: CodeSymbol[] }> {
    const index = await this.buildOrLoadIndex(workspacePath);
    const normalizedPath = normalizeRelativePath(filePath);
    const file = index.filesByPath.get(normalizedPath) || null;
    return {
      file,
      symbols: file?.symbols || []
    };
  }

  async getDependencies(
    workspacePath: string,
    input: { filePath?: string; symbolId?: string; symbol?: string; includeDependents?: boolean }
  ): Promise<{
    file?: CodeFileIndex;
    symbol?: CodeSymbol;
    dependencies: Array<{ id?: string; name: string; kind?: CodeSymbolKind; filePath: string; external?: boolean }>;
    dependents: Array<{ id?: string; name: string; kind?: CodeSymbolKind; filePath: string }>;
  }> {
    const index = await this.buildOrLoadIndex(workspacePath);

    if (input.symbolId || input.symbol) {
      const symbol = input.symbolId
        ? index.symbolsById.get(input.symbolId)
        : this.lookupSymbolsByName(index, input.symbol || "", false)[0];
      if (!symbol) {
        return { dependencies: [], dependents: [] };
      }

      const dependencies = symbol.dependencies
        .map((id) => index.symbolsById.get(id))
        .filter((entry): entry is CodeSymbol => Boolean(entry))
        .map((entry) => ({ id: entry.id, name: entry.qualifiedName, kind: entry.kind, filePath: entry.filePath }));

      const dependents = input.includeDependents
        ? Array.from(index.symbolsById.values())
            .filter((candidate) => candidate.dependencies.includes(symbol.id))
            .map((candidate) => ({ id: candidate.id, name: candidate.qualifiedName, kind: candidate.kind, filePath: candidate.filePath }))
        : [];

      return { symbol, dependencies, dependents };
    }

    if (input.filePath) {
      const filePath = normalizeRelativePath(input.filePath);
      const file = index.filesByPath.get(filePath);
      if (!file) {
        return { dependencies: [], dependents: [] };
      }

      const dependencies = file.dependencies.map((dependency) => ({
        name: dependency,
        filePath: dependency.startsWith("external:") ? dependency.slice("external:".length) : dependency,
        external: dependency.startsWith("external:")
      }));

      const dependents = (index.reverseDependencies.get(file.path) || []).map((dependentPath) => ({
        name: dependentPath,
        filePath: dependentPath
      }));

      return { file, dependencies, dependents };
    }

    return { dependencies: [], dependents: [] };
  }

  async previewRename(workspacePath: string, query: DefinitionQuery & { newName: string }): Promise<RenamePreview | null> {
    if (!isIdentifierLike(query.newName)) {
      throw new Error(`Invalid replacement symbol name: ${query.newName}`);
    }

    const index = await this.buildOrLoadIndex(workspacePath);
    const definitions = await this.findDefinitions(workspacePath, query);
    const symbol = definitions[0];
    if (!symbol) return null;

    const references = index.referencesBySymbol.get(symbol.id) || [];
    const editsByFile = new Map<string, RenamePreview["files"][number]["edits"]>();
    const seen = new Set<string>();

    const addEdit = (filePath: string, range: TextRange, before: string, context: string) => {
      const key = `${filePath}:${range.startLine}:${range.startColumn}:${range.endLine}:${range.endColumn}`;
      if (seen.has(key)) return;
      seen.add(key);
      const edits = editsByFile.get(filePath) || [];
      edits.push({
        range,
        before,
        after: query.newName,
        context
      });
      editsByFile.set(filePath, edits);
    };

    addEdit(symbol.filePath, symbol.selectionRange, symbol.name, symbol.signature);
    for (const reference of references) {
      addEdit(reference.filePath, reference.range, reference.name, reference.context);
    }

    const files = Array.from(editsByFile.entries())
      .map(([filePath, edits]) => ({
        path: filePath,
        edits: edits.sort((left, right) => compareRanges(left.range, right.range))
      }))
      .sort((left, right) => left.path.localeCompare(right.path));

    return {
      symbol,
      oldName: symbol.name,
      newName: query.newName,
      editCount: files.reduce((sum, file) => sum + file.edits.length, 0),
      files
    };
  }

  private async buildOrLoadIndex(workspacePath: string, options: RefreshOptions = {}): Promise<InMemoryCodeIndex> {
    const normalizedWorkspacePath = path.resolve(workspacePath);
    const workspaceHash = hashText(normalizedWorkspacePath);
    const cached = this.indexes.get(normalizedWorkspacePath);

    if (cached && !options.force) {
      return cached;
    }

    const existing = options.force ? null : await this.loadPersistedIndex(normalizedWorkspacePath, workspaceHash);
    const previousByPath = new Map((existing?.files || []).map((file) => [file.path, file]));
    const maxFiles = options.maxFiles || DEFAULT_MAX_INDEX_FILES;
    const allFiles = await this.workspace.listWorkspaceFiles(normalizedWorkspacePath, maxFiles);
    const timestamp = new Date().toISOString();
    const selectedFiles = allFiles.filter(shouldIndexFile);
    const currentPaths = new Set(selectedFiles);
    const nextFiles: CodeFileIndex[] = [];

    for (const relativePath of selectedFiles) {
      const metadata = await this.workspace.getWorkspaceFileMetadata(normalizedWorkspacePath, relativePath);
      if (!metadata) continue;

      const previous = previousByPath.get(metadata.path);
      if (!options.force && previous && previous.contentHash === metadata.contentHash && previous.size === metadata.size) {
        nextFiles.push(previous);
        continue;
      }

      nextFiles.push(await this.indexFile(normalizedWorkspacePath, metadata, timestamp));
    }

    for (const [filePath, previous] of previousByPath.entries()) {
      if (!currentPaths.has(filePath) && previous.skippedReason === "file type not indexed") {
        continue;
      }
    }

    const createdAt = existing?.createdAt || timestamp;
    const partialSnapshot: PersistedCodeIndex = {
      schemaVersion: INDEX_SCHEMA_VERSION,
      workspacePath: normalizedWorkspacePath,
      workspaceHash,
      createdAt,
      updatedAt: timestamp,
      stats: emptyStats(timestamp),
      files: nextFiles.sort((left, right) => left.path.localeCompare(right.path))
    };

    const index = hydrateIndex(partialSnapshot);
    resolveIndexGraph(index);
    index.snapshot.stats = computeStats(index, timestamp);
    index.snapshot.updatedAt = timestamp;

    await this.savePersistedIndex(index.snapshot);
    this.indexes.set(normalizedWorkspacePath, index);
    return index;
  }

  private async indexFile(workspacePath: string, metadata: WorkspaceFileMetadata, timestamp: string): Promise<CodeFileIndex> {
    const language = detectLanguage(metadata.path);

    if (!language) {
      return createSkippedFile(metadata, timestamp, "file type not indexed");
    }

    if (metadata.size > MAX_INDEX_FILE_BYTES) {
      return createSkippedFile(metadata, timestamp, `file too large for symbol indexing (${metadata.size} bytes)`);
    }

    const content = await this.workspace.readWorkspaceFileIfExists(workspacePath, metadata.path);
    if (content === null) {
      return createSkippedFile(metadata, timestamp, "unable to read file");
    }

    const normalizedContent = content.replace(/\r\n/g, "\n");
    const lineStarts = buildLineStarts(normalizedContent);
    const lines = normalizedContent.split("\n");
    const maskedContent = maskNonCode(normalizedContent, metadata.path);
    const parseContext: ParseContext = {
      filePath: metadata.path,
      language,
      content: normalizedContent,
      maskedContent,
      lines,
      lineStarts
    };

    const symbols = assignSymbolIdentities(metadata.path, language, parseSymbols(parseContext));
    const imports = parseImports(parseContext);
    const references = parseReferences(parseContext, symbols);

    return {
      path: metadata.path,
      language,
      size: metadata.size,
      mtimeMs: metadata.mtimeMs,
      contentHash: metadata.contentHash,
      indexedAt: timestamp,
      symbols,
      imports,
      dependencies: [],
      references
    };
  }

  private lookupSymbolsByName(index: InMemoryCodeIndex, symbolName: string, includeAmbiguous = false): CodeSymbol[] {
    const normalized = symbolName.trim();
    if (!normalized) return [];

    const exactById = index.symbolsById.get(normalized);
    if (exactById) return [exactById];

    const direct = index.symbolsByName.get(normalized) || [];
    const qualified = Array.from(index.symbolsById.values()).filter((symbol) => symbol.qualifiedName === normalized);
    const matches = [...qualified, ...direct].filter(uniqueSymbolFilter());

    if (includeAmbiguous) {
      return matches.sort(compareSymbolsForNavigation);
    }

    return matches.sort(compareSymbolsForNavigation).slice(0, 1);
  }

  private async loadPersistedIndex(workspacePath: string, workspaceHash: string): Promise<PersistedCodeIndex | null> {
    const filePath = this.getIndexFilePath(workspaceHash);

    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedCodeIndex;
      if (parsed.schemaVersion !== INDEX_SCHEMA_VERSION || parsed.workspacePath !== workspacePath) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private async savePersistedIndex(snapshot: PersistedCodeIndex): Promise<void> {
    const dir = path.join(this.dataDir, "code-intelligence");
    await mkdir(dir, { recursive: true });
    await writeFile(this.getIndexFilePath(snapshot.workspaceHash), JSON.stringify(snapshot, null, 2), "utf8");
  }

  private getIndexFilePath(workspaceHash: string): string {
    return path.join(this.dataDir, "code-intelligence", `${workspaceHash}.json`);
  }
}

function hydrateIndex(snapshot: PersistedCodeIndex): InMemoryCodeIndex {
  const filesByPath = new Map(snapshot.files.map((file) => [file.path, file]));
  const symbolsById = new Map<string, CodeSymbol>();
  const symbolsByName = new Map<string, CodeSymbol[]>();

  for (const file of snapshot.files) {
    for (const symbol of file.symbols) {
      symbolsById.set(symbol.id, symbol);
      const byName = symbolsByName.get(symbol.name) || [];
      byName.push(symbol);
      symbolsByName.set(symbol.name, byName);
    }
  }

  return {
    snapshot,
    filesByPath,
    symbolsById,
    symbolsByName,
    referencesBySymbol: new Map(),
    reverseDependencies: new Map()
  };
}

function resolveIndexGraph(index: InMemoryCodeIndex): void {
  const allPaths = new Set(index.filesByPath.keys());

  for (const file of index.filesByPath.values()) {
    for (const entry of file.imports) {
      const resolved = resolveImport(file.path, entry.specifier, file.language, allPaths);
      entry.resolvedPath = resolved || undefined;
      entry.external = !resolved;
    }

    file.dependencies = Array.from(
      new Set(file.imports.map((entry) => entry.resolvedPath || `external:${entry.specifier}`))
    ).sort();
  }

  index.reverseDependencies.clear();
  for (const file of index.filesByPath.values()) {
    for (const dependency of file.dependencies) {
      if (dependency.startsWith("external:")) continue;
      const dependents = index.reverseDependencies.get(dependency) || [];
      dependents.push(file.path);
      index.reverseDependencies.set(dependency, dependents);
    }
  }

  for (const symbol of index.symbolsById.values()) {
    symbol.dependencies = [];
    symbol.referenceCount = 0;
  }
  index.referencesBySymbol.clear();

  for (const file of index.filesByPath.values()) {
    for (const reference of file.references) {
      const resolvedSymbol = resolveReference(index, file, reference);
      if (!resolvedSymbol) {
        reference.symbolId = undefined;
        reference.confidence = "text";
        continue;
      }

      reference.symbolId = resolvedSymbol.symbol.id;
      reference.confidence = resolvedSymbol.ambiguous ? "ambiguous" : "resolved";
      resolvedSymbol.symbol.referenceCount += 1;

      const references = index.referencesBySymbol.get(resolvedSymbol.symbol.id) || [];
      references.push(reference);
      index.referencesBySymbol.set(resolvedSymbol.symbol.id, references);

      const container = findContainingSymbol(file.symbols, reference.range);
      if (container && container.id !== resolvedSymbol.symbol.id && !container.dependencies.includes(resolvedSymbol.symbol.id)) {
        container.dependencies.push(resolvedSymbol.symbol.id);
      }
    }
  }

  for (const symbol of index.symbolsById.values()) {
    symbol.dependencies.sort();
  }
}

function resolveReference(
  index: InMemoryCodeIndex,
  file: CodeFileIndex,
  reference: CodeReference
): { symbol: CodeSymbol; ambiguous: boolean } | null {
  const candidates = index.symbolsByName.get(reference.name) || [];
  if (candidates.length === 0) return null;

  const importedResolvedPaths = new Set(
    file.imports
      .filter((entry) => importIntroducesName(entry, reference.name))
      .map((entry) => entry.resolvedPath)
      .filter((entry): entry is string => Boolean(entry))
  );

  const dependencyPaths = new Set(file.dependencies.filter((entry) => !entry.startsWith("external:")));
  const scored = candidates
    .map((symbol) => {
      let score = 0;
      if (symbol.filePath === file.path) score += 90;
      if (importedResolvedPaths.has(symbol.filePath)) score += 110;
      if (dependencyPaths.has(symbol.filePath) && symbol.exported) score += 60;
      if (symbol.exported) score += 8;
      if (candidates.length === 1) score += 15;
      if (symbol.filePath === file.path && symbol.selectionRange.startLine <= reference.range.startLine) score += 5;
      return { symbol, score };
    })
    .filter((entry) => entry.score >= 20)
    .sort((left, right) => right.score - left.score || compareSymbolsForNavigation(left.symbol, right.symbol));

  if (scored.length === 0) return null;
  return {
    symbol: scored[0].symbol,
    ambiguous: scored.length > 1 && scored[0].score === scored[1].score
  };
}

function importIntroducesName(entry: CodeImport, name: string): boolean {
  return entry.defaultName === name || entry.namespaceName === name || entry.importedNames.includes(name);
}

function parseSymbols(context: ParseContext): ParsedSymbolDraft[] {
  const symbols: ParsedSymbolDraft[] = [];
  const extension = path.posix.extname(context.filePath).toLowerCase();

  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro"].includes(extension)) {
    parseJavaScriptLikeSymbols(context, symbols);
  } else if (extension === ".py") {
    parsePythonSymbols(context, symbols);
  } else if (extension === ".go") {
    parseGoSymbols(context, symbols);
  } else if (extension === ".rs") {
    parseRustSymbols(context, symbols);
  } else if ([".java", ".kt", ".kts", ".cs", ".swift", ".scala", ".groovy", ".dart"].includes(extension)) {
    parseJvmLikeSymbols(context, symbols);
  } else if (extension === ".rb") {
    parseRubySymbols(context, symbols);
  } else if (extension === ".php") {
    parsePhpSymbols(context, symbols);
  } else if ([".css", ".scss", ".less"].includes(extension)) {
    parseStyleSymbols(context, symbols);
  } else if (extension === ".html" || extension === ".xml") {
    parseMarkupSymbols(context, symbols);
  } else if (extension === ".json") {
    parseJsonSymbols(context, symbols);
  }

  assignContainers(symbols);
  return dedupeSymbolDrafts(symbols).sort((left, right) => compareRanges(left.selectionRange, right.selectionRange));
}

function parseJavaScriptLikeSymbols(context: ParseContext, symbols: ParsedSymbolDraft[]): void {
  addRegexSymbols(context, symbols, /\b(export\s+)?(default\s+)?(abstract\s+)?class\s+([$A-Za-z_][$\w]*)/g, 4, "class");
  addRegexSymbols(context, symbols, /\b(export\s+)?interface\s+([$A-Za-z_][$\w]*)/g, 2, "interface");
  addRegexSymbols(context, symbols, /\b(export\s+)?type\s+([$A-Za-z_][$\w]*)\s*=/g, 2, "type");
  addRegexSymbols(context, symbols, /\b(export\s+)?enum\s+([$A-Za-z_][$\w]*)/g, 2, "enum");
  addRegexSymbols(context, symbols, /\b(export\s+)?(async\s+)?function\s+([$A-Za-z_][$\w]*)\s*\(/g, 3, "function");
  addRegexSymbols(context, symbols, /\b(export\s+)?(const|let|var)\s+([$A-Za-z_][$\w]*)\s*(?::[^=\n]+)?=\s*(async\s+)?(?:\([^)]*\)|[$A-Za-z_][$\w]*)\s*=>/g, 3, "function");
  addRegexSymbols(context, symbols, /\b(export\s+)?(const|let|var)\s+([$A-Za-z_][$\w]*)\b/g, 3, "constant", {
    topLevelOnly: true,
    skipIfFollowedByArrow: true
  });
  addRegexSymbols(context, symbols, /^\s*(?:public\s+|private\s+|protected\s+|static\s+|async\s+|override\s+|readonly\s+)*([$A-Za-z_][$\w]*)\s*\([^)\n]*\)\s*(?::\s*[^={\n]+)?\s*\{/gm, 1, "method", {
    methodOnly: true
  });
}

function parsePythonSymbols(context: ParseContext, symbols: ParsedSymbolDraft[]): void {
  addRegexSymbols(context, symbols, /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)/gm, 1, "class", { pythonIndentRange: true });
  addRegexSymbols(context, symbols, /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm, 1, "function", { pythonIndentRange: true });
  addRegexSymbols(context, symbols, /^([A-Z_][A-Z0-9_]*)\s*=/gm, 1, "constant", { topLevelOnly: true });
}

function parseGoSymbols(context: ParseContext, symbols: ParsedSymbolDraft[]): void {
  addRegexSymbols(context, symbols, /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm, 1, "function");
  addRegexSymbols(context, symbols, /^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b/gm, 1, "type");
  addRegexSymbols(context, symbols, /^\s*(?:var|const)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm, 1, "constant");
}

function parseRustSymbols(context: ParseContext, symbols: ParsedSymbolDraft[]): void {
  addRegexSymbols(context, symbols, /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]+>)?\s*\(/gm, 1, "function");
  addRegexSymbols(context, symbols, /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)/gm, 1, "class");
  addRegexSymbols(context, symbols, /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_][A-Za-z0-9_]*)/gm, 1, "enum");
  addRegexSymbols(context, symbols, /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_][A-Za-z0-9_]*)/gm, 1, "interface");
  addRegexSymbols(context, symbols, /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/gm, 1, "constant");
}

function parseJvmLikeSymbols(context: ParseContext, symbols: ParsedSymbolDraft[]): void {
  addRegexSymbols(context, symbols, /\b(?:public|private|protected|internal|open|final|sealed|abstract|static|\s)*\b(class|interface|enum|record|object|struct)\s+([A-Za-z_][A-Za-z0-9_]*)/g, 2, "class");
  addRegexSymbols(context, symbols, /^\s*(?:public|private|protected|internal|static|final|open|override|async|suspend|\s)+[A-Za-z0-9_<>,.?[\]\s]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^;{}]*\)\s*(?:throws\s+[^{]+)?\{/gm, 1, "method", {
    methodOnly: true
  });
  addRegexSymbols(context, symbols, /^\s*(?:public|private|protected|internal|static|final|readonly|val|var|\s)+[A-Za-z0-9_<>,.?[\]\s]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*[=;]/gm, 1, "property");
}

function parseRubySymbols(context: ParseContext, symbols: ParsedSymbolDraft[]): void {
  addRegexSymbols(context, symbols, /^\s*class\s+([A-Z][A-Za-z0-9_:]*)/gm, 1, "class");
  addRegexSymbols(context, symbols, /^\s*module\s+([A-Z][A-Za-z0-9_:]*)/gm, 1, "module");
  addRegexSymbols(context, symbols, /^\s*def\s+([A-Za-z_][A-Za-z0-9_!?=]*)/gm, 1, "function");
}

function parsePhpSymbols(context: ParseContext, symbols: ParsedSymbolDraft[]): void {
  addRegexSymbols(context, symbols, /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)/g, 1, "class");
  addRegexSymbols(context, symbols, /\binterface\s+([A-Za-z_][A-Za-z0-9_]*)/g, 1, "interface");
  addRegexSymbols(context, symbols, /\btrait\s+([A-Za-z_][A-Za-z0-9_]*)/g, 1, "interface");
  addRegexSymbols(context, symbols, /\bfunction\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g, 1, "function");
}

function parseStyleSymbols(context: ParseContext, symbols: ParsedSymbolDraft[]): void {
  addRegexSymbols(context, symbols, /(?:^|\n)\s*\.([A-Za-z_][A-Za-z0-9_-]*)\s*[{,]/g, 1, "class");
  addRegexSymbols(context, symbols, /(?:^|\n)\s*#([A-Za-z_][A-Za-z0-9_-]*)\s*[{,]/g, 1, "property");
}

function parseMarkupSymbols(context: ParseContext, symbols: ParsedSymbolDraft[]): void {
  addRegexSymbols(context, symbols, /\bid=["']([A-Za-z_][A-Za-z0-9_-]*)["']/g, 1, "property");
  addRegexSymbols(context, symbols, /\bclass=["']([^"']+)["']/g, 1, "class", {
    splitClassAttribute: true
  });
}

function parseJsonSymbols(context: ParseContext, symbols: ParsedSymbolDraft[]): void {
  if (!context.filePath.endsWith("package.json")) return;
  const name = context.content.match(/"name"\s*:\s*"([^"]+)"/)?.[1];
  if (!name) return;
  const offset = context.content.indexOf(name);
  const range = rangeFromOffset(context.lineStarts, offset, name.length);
  symbols.push({
    name,
    kind: "module",
    range,
    selectionRange: range,
    signature: `"name": "${name}"`,
    exported: true
  });
}

function addRegexSymbols(
  context: ParseContext,
  symbols: ParsedSymbolDraft[],
  pattern: RegExp,
  nameGroup: number,
  kind: CodeSymbolKind,
  options: {
    topLevelOnly?: boolean;
    methodOnly?: boolean;
    pythonIndentRange?: boolean;
    skipIfFollowedByArrow?: boolean;
    splitClassAttribute?: boolean;
  } = {}
): void {
  for (const match of context.maskedContent.matchAll(pattern)) {
    const matchText = match[0] || "";
    const rawName = match[nameGroup];
    if (!rawName || match.index === undefined) continue;

    if (options.splitClassAttribute) {
      const names = rawName.split(/\s+/).filter(Boolean).slice(0, 24);
      for (const className of names) {
        const classOffset = context.content.indexOf(className, match.index);
        if (classOffset < 0) continue;
        const range = rangeFromOffset(context.lineStarts, classOffset, className.length);
        symbols.push({
          name: className,
          kind,
          range,
          selectionRange: range,
          signature: lineAt(context.lines, range.startLine).trim(),
          exported: true
        });
      }
      continue;
    }

    if (!isIdentifierLike(rawName) && !rawName.includes("::")) continue;
    if (KEYWORDS.has(rawName.toLowerCase())) continue;

    const nameOffset = match.index + matchText.lastIndexOf(rawName);
    if (nameOffset < match.index) continue;

    if (options.topLevelOnly && nestingDepthAt(context.maskedContent, nameOffset) > 0) {
      continue;
    }

    if (options.methodOnly && !isLikelyMethodDeclaration(context, match.index, rawName)) {
      continue;
    }

    if (options.skipIfFollowedByArrow) {
      const restOfLine = lineAt(context.lines, positionAt(context.lineStarts, nameOffset).line).slice(positionAt(context.lineStarts, nameOffset).column - 1);
      if (restOfLine.includes("=>")) {
        continue;
      }
    }

    const selectionRange = rangeFromOffset(context.lineStarts, nameOffset, rawName.length);
    const range = options.pythonIndentRange
      ? pythonBlockRange(context, match.index, selectionRange)
      : braceBlockRange(context, match.index, selectionRange);
    const signature = lineAt(context.lines, selectionRange.startLine).trim().slice(0, MAX_CONTEXT_CHARS);
    const exported = inferExported(context, matchText, rawName, selectionRange.startColumn);

    symbols.push({
      name: rawName,
      kind,
      range,
      selectionRange,
      signature,
      exported,
      visibility: inferVisibility(matchText)
    });
  }
}

function parseImports(context: ParseContext): CodeImport[] {
  const extension = path.posix.extname(context.filePath).toLowerCase();
  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro"].includes(extension)) {
    return parseJavaScriptImports(context);
  }
  if (extension === ".py") return parsePythonImports(context);
  if (extension === ".go") return parseGoImports(context);
  if (extension === ".rs") return parseRustImports(context);
  if ([".java", ".kt", ".kts", ".scala", ".groovy", ".dart"].includes(extension)) return parseJavaImports(context);
  if (extension === ".cs") return parseCSharpImports(context);
  if (extension === ".swift") return parseSwiftImports(context);
  if (extension === ".rb") return parseRubyImports(context);
  if (extension === ".php") return parsePhpImports(context);
  if ([".css", ".scss", ".less"].includes(extension)) return parseStyleImports(context);
  return [];
}

function parseJavaScriptImports(context: ParseContext): CodeImport[] {
  const imports: CodeImport[] = [];
  const importFromPattern = /\bimport\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  const sideEffectPattern = /\bimport\s+["']([^"']+)["']/g;
  const requirePattern = /\b(?:const|let|var)\s+([^=\n]+?)\s*=\s*require\(\s*["']([^"']+)["']\s*\)/g;

  for (const match of context.maskedContent.matchAll(importFromPattern)) {
    if (match.index === undefined) continue;
    const clause = match[1].trim();
    const specifier = match[2];
    imports.push({
      specifier,
      ...parseJavaScriptImportClause(clause),
      external: true,
      range: rangeFromOffset(context.lineStarts, match.index, match[0].length)
    });
  }

  for (const match of context.maskedContent.matchAll(sideEffectPattern)) {
    if (match.index === undefined) continue;
    imports.push({
      specifier: match[1],
      importedNames: [],
      external: true,
      range: rangeFromOffset(context.lineStarts, match.index, match[0].length)
    });
  }

  for (const match of context.maskedContent.matchAll(requirePattern)) {
    if (match.index === undefined) continue;
    const local = match[1].replace(/[{}]/g, "").split(",").map((entry) => entry.trim().split(/\s*:\s*/).pop() || "").filter(isIdentifierLike);
    imports.push({
      specifier: match[2],
      importedNames: local,
      defaultName: local.length === 1 ? local[0] : undefined,
      external: true,
      range: rangeFromOffset(context.lineStarts, match.index, match[0].length)
    });
  }

  return imports;
}

function parseJavaScriptImportClause(clause: string): Pick<CodeImport, "importedNames" | "defaultName" | "namespaceName"> {
  const importedNames: string[] = [];
  let defaultName: string | undefined;
  let namespaceName: string | undefined;

  const namespaceMatch = clause.match(/\*\s+as\s+([$A-Za-z_][$\w]*)/);
  if (namespaceMatch) namespaceName = namespaceMatch[1];

  const namedMatch = clause.match(/\{([\s\S]+)\}/);
  if (namedMatch) {
    for (const part of namedMatch[1].split(",")) {
      const local = part.trim().split(/\s+as\s+/i).pop()?.trim();
      if (local && isIdentifierLike(local)) importedNames.push(local);
    }
  }

  const defaultCandidate = clause.split(",")[0]?.trim();
  if (defaultCandidate && isIdentifierLike(defaultCandidate) && !defaultCandidate.startsWith("{") && defaultCandidate !== "type") {
    defaultName = defaultCandidate;
  }

  return { importedNames, defaultName, namespaceName };
}

function parsePythonImports(context: ParseContext): CodeImport[] {
  const imports: CodeImport[] = [];
  const fromPattern = /^\s*from\s+([\w.]+)\s+import\s+([^\n#]+)/gm;
  const importPattern = /^\s*import\s+([^\n#]+)/gm;

  for (const match of context.maskedContent.matchAll(fromPattern)) {
    if (match.index === undefined) continue;
    const names = match[2]
      .split(",")
      .map((entry) => entry.trim().split(/\s+as\s+/i).pop() || "")
      .filter(isIdentifierLike);
    imports.push({
      specifier: match[1],
      importedNames: names,
      external: true,
      range: rangeFromOffset(context.lineStarts, match.index, match[0].length)
    });
  }

  for (const match of context.maskedContent.matchAll(importPattern)) {
    if (match.index === undefined) continue;
    for (const part of match[1].split(",")) {
      const trimmed = part.trim();
      const [moduleName, alias] = trimmed.split(/\s+as\s+/i).map((entry) => entry.trim());
      if (!moduleName) continue;
      const localName = alias || moduleName.split(".")[0];
      imports.push({
        specifier: moduleName,
        importedNames: isIdentifierLike(localName) ? [localName] : [],
        defaultName: isIdentifierLike(localName) ? localName : undefined,
        external: true,
        range: rangeFromOffset(context.lineStarts, match.index, match[0].length)
      });
    }
  }

  return imports;
}

function parseGoImports(context: ParseContext): CodeImport[] {
  const imports: CodeImport[] = [];
  const singlePattern = /^\s*import\s+(?:([A-Za-z_][A-Za-z0-9_]*)\s+)?["']([^"']+)["']/gm;
  const blockPattern = /^\s*import\s*\(([\s\S]*?)\)/gm;

  for (const match of context.maskedContent.matchAll(singlePattern)) {
    if (match.index === undefined) continue;
    imports.push(createSimpleImport(context, match.index, match[0], match[2], match[1]));
  }

  for (const match of context.maskedContent.matchAll(blockPattern)) {
    if (match.index === undefined) continue;
    const block = match[1];
    for (const lineMatch of block.matchAll(/^\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s+)?["']([^"']+)["']/gm)) {
      const offset = match.index + match[0].indexOf(lineMatch[0]);
      imports.push(createSimpleImport(context, offset, lineMatch[0], lineMatch[2], lineMatch[1]));
    }
  }

  return imports;
}

function parseRustImports(context: ParseContext): CodeImport[] {
  const imports: CodeImport[] = [];
  const pattern = /^\s*use\s+([^;]+);/gm;
  for (const match of context.maskedContent.matchAll(pattern)) {
    if (match.index === undefined) continue;
    const specifier = match[1].trim();
    const importedNames = extractRustImportedNames(specifier);
    imports.push({
      specifier,
      importedNames,
      external: true,
      range: rangeFromOffset(context.lineStarts, match.index, match[0].length)
    });
  }
  return imports;
}

function parseJavaImports(context: ParseContext): CodeImport[] {
  const imports: CodeImport[] = [];
  const pattern = /^\s*import\s+(?:static\s+)?([A-Za-z_][A-Za-z0-9_.*]*);?/gm;
  for (const match of context.maskedContent.matchAll(pattern)) {
    if (match.index === undefined) continue;
    const specifier = match[1];
    const local = specifier.endsWith(".*") ? undefined : specifier.split(".").pop();
    imports.push({
      specifier,
      importedNames: local && isIdentifierLike(local) ? [local] : [],
      external: true,
      range: rangeFromOffset(context.lineStarts, match.index, match[0].length)
    });
  }
  return imports;
}

function parseCSharpImports(context: ParseContext): CodeImport[] {
  const imports: CodeImport[] = [];
  const pattern = /^\s*using\s+(?:static\s+)?([A-Za-z_][A-Za-z0-9_.]*);/gm;
  for (const match of context.maskedContent.matchAll(pattern)) {
    if (match.index === undefined) continue;
    imports.push({
      specifier: match[1],
      importedNames: [],
      external: true,
      range: rangeFromOffset(context.lineStarts, match.index, match[0].length)
    });
  }
  return imports;
}

function parseSwiftImports(context: ParseContext): CodeImport[] {
  const imports: CodeImport[] = [];
  const pattern = /^\s*import\s+([A-Za-z_][A-Za-z0-9_.]*)/gm;
  for (const match of context.maskedContent.matchAll(pattern)) {
    if (match.index === undefined) continue;
    imports.push(createSimpleImport(context, match.index, match[0], match[1]));
  }
  return imports;
}

function parseRubyImports(context: ParseContext): CodeImport[] {
  const imports: CodeImport[] = [];
  const pattern = /^\s*require(?:_relative)?\s+["']([^"']+)["']/gm;
  for (const match of context.maskedContent.matchAll(pattern)) {
    if (match.index === undefined) continue;
    imports.push(createSimpleImport(context, match.index, match[0], match[1]));
  }
  return imports;
}

function parsePhpImports(context: ParseContext): CodeImport[] {
  const imports: CodeImport[] = [];
  const pattern = /^\s*(?:use|require|include|require_once|include_once)\s+(?:\(?\s*)?["']?([^"';)]+)["']?/gm;
  for (const match of context.maskedContent.matchAll(pattern)) {
    if (match.index === undefined) continue;
    const specifier = match[1].trim();
    const local = specifier.split(/[\\/]/).pop()?.replace(/\.php$/i, "");
    imports.push({
      specifier,
      importedNames: local && isIdentifierLike(local) ? [local] : [],
      external: true,
      range: rangeFromOffset(context.lineStarts, match.index, match[0].length)
    });
  }
  return imports;
}

function parseStyleImports(context: ParseContext): CodeImport[] {
  const imports: CodeImport[] = [];
  const pattern = /@import\s+(?:url\()?["']([^"']+)["']\)?/g;
  for (const match of context.maskedContent.matchAll(pattern)) {
    if (match.index === undefined) continue;
    imports.push(createSimpleImport(context, match.index, match[0], match[1]));
  }
  return imports;
}

function createSimpleImport(context: ParseContext, offset: number, text: string, specifier: string, localName?: string): CodeImport {
  return {
    specifier,
    importedNames: localName && isIdentifierLike(localName) ? [localName] : [],
    defaultName: localName && isIdentifierLike(localName) ? localName : undefined,
    external: true,
    range: rangeFromOffset(context.lineStarts, offset, text.length)
  };
}

function parseReferences(context: ParseContext, symbols: CodeSymbol[]): CodeReference[] {
  const references: CodeReference[] = [];
  const definitionRanges = new Set(symbols.map((symbol) => rangeKey(symbol.selectionRange)));

  for (const match of context.maskedContent.matchAll(TOKEN_PATTERN)) {
    if (match.index === undefined) continue;
    const name = match[0];
    if (!name || KEYWORDS.has(name.toLowerCase())) continue;
    if (references.length >= MAX_REFERENCES_PER_FILE) break;

    const range = rangeFromOffset(context.lineStarts, match.index, name.length);
    if (definitionRanges.has(rangeKey(range))) continue;
    references.push({
      name,
      filePath: context.filePath,
      range,
      context: lineAt(context.lines, range.startLine).trim().slice(0, MAX_CONTEXT_CHARS),
      confidence: "text"
    });
  }

  return references;
}

function assignSymbolIdentities(filePath: string, language: string, drafts: ParsedSymbolDraft[]): CodeSymbol[] {
  return drafts.map((draft) => {
    const qualifiedName = draft.qualifiedName || (draft.containerName ? `${draft.containerName}.${draft.name}` : draft.name);
    const id = makeSymbolId(filePath, qualifiedName, draft.kind, draft.selectionRange);
    return {
      id,
      name: draft.name,
      qualifiedName,
      kind: draft.kind,
      language,
      filePath,
      range: draft.range,
      selectionRange: draft.selectionRange,
      signature: draft.signature,
      exported: draft.exported,
      visibility: draft.visibility,
      containerName: draft.containerName,
      dependencies: [],
      referenceCount: 0
    };
  });
}

function assignContainers(symbols: ParsedSymbolDraft[]): void {
  const containers = symbols.filter((symbol) => ["class", "interface", "module"].includes(symbol.kind));

  for (const symbol of symbols) {
    if (containers.includes(symbol)) continue;
    const container = containers
      .filter((candidate) => rangeContainsRange(candidate.range, symbol.selectionRange))
      .sort((left, right) => rangeSize(right.range) - rangeSize(left.range))
      .at(-1);
    if (container) {
      symbol.containerName = container.name;
      symbol.qualifiedName = `${container.name}.${symbol.name}`;
      if (symbol.kind === "function") {
        symbol.kind = "method";
      }
    }
  }
}

function dedupeSymbolDrafts(symbols: ParsedSymbolDraft[]): ParsedSymbolDraft[] {
  const seen = new Set<string>();
  const deduped: ParsedSymbolDraft[] = [];

  for (const symbol of symbols) {
    const key = `${symbol.name}:${symbol.kind}:${rangeKey(symbol.selectionRange)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(symbol);
  }

  return deduped;
}

function resolveImport(sourcePath: string, specifier: string, language: string, allPaths: Set<string>): string | null {
  const normalizedSpecifier = specifier.replaceAll("\\", "/").replace(/^["']|["']$/g, "");

  if (normalizedSpecifier.startsWith(".")) {
    const base = normalizeRelativePath(path.posix.join(path.posix.dirname(sourcePath), normalizedSpecifier));
    return firstExistingCandidate(base, allPaths, language);
  }

  if (language === "Python" && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(normalizedSpecifier)) {
    const base = normalizedSpecifier.replaceAll(".", "/");
    return firstExistingCandidate(base, allPaths, language);
  }

  if ((language === "Java" || language === "Kotlin") && /^[A-Za-z_][A-Za-z0-9_.*]*$/.test(normalizedSpecifier)) {
    const base = normalizedSpecifier.replace(/\.\*$/, "").replaceAll(".", "/");
    return firstExistingCandidate(base, allPaths, language);
  }

  if (language === "Rust") {
    const base = normalizedSpecifier
      .replace(/^crate::/, "src/")
      .replace(/^self::/, path.posix.dirname(sourcePath) + "/")
      .replaceAll("::", "/")
      .replace(/[{}]/g, "")
      .split(",")[0]
      .trim();
    return firstExistingCandidate(base, allPaths, language);
  }

  return null;
}

function firstExistingCandidate(base: string, allPaths: Set<string>, language: string): string | null {
  const candidates = buildImportCandidates(base, language);
  for (const candidate of candidates) {
    if (allPaths.has(candidate)) return candidate;
  }
  return null;
}

function buildImportCandidates(base: string, language: string): string[] {
  const extensionPriority = extensionsForLanguage(language);
  const candidates = [base];

  for (const ext of extensionPriority) {
    candidates.push(`${base}${ext}`);
  }

  for (const ext of extensionPriority) {
    candidates.push(`${base}/index${ext}`, `${base}/__init__${ext}`, `${base}/mod${ext}`);
  }

  return Array.from(new Set(candidates.map(normalizeRelativePath)));
}

function extensionsForLanguage(language: string): string[] {
  if (language === "Python") return [".py"];
  if (language === "Rust") return [".rs"];
  if (language === "Go") return [".go"];
  if (language === "Java") return [".java", ".kt"];
  if (language === "Kotlin") return [".kt", ".java"];
  if (language === "C#") return [".cs"];
  if (language === "Ruby") return [".rb"];
  if (language === "PHP") return [".php"];
  if (language === "CSS" || language === "SCSS" || language === "Less") return [".css", ".scss", ".less"];
  return [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css"];
}

function findContainingSymbol(symbols: CodeSymbol[], range: TextRange): CodeSymbol | null {
  return symbols
    .filter((symbol) => rangeContainsRange(symbol.range, range))
    .sort((left, right) => rangeSize(left.range) - rangeSize(right.range))[0] || null;
}

function symbolToDefinitionReference(symbol: CodeSymbol): CodeReference {
  return {
    name: symbol.name,
    filePath: symbol.filePath,
    range: symbol.selectionRange,
    context: symbol.signature,
    symbolId: symbol.id,
    confidence: "resolved"
  };
}

function summarizeIndex(index: InMemoryCodeIndex): CodeIndexSummary {
  const stats = index.snapshot.stats;
  const topSymbols = Array.from(index.symbolsById.values())
    .sort((left, right) => right.referenceCount - left.referenceCount || compareSymbolsForNavigation(left, right))
    .slice(0, 24)
    .map((symbol) => ({
      symbolId: symbol.id,
      name: symbol.qualifiedName,
      kind: symbol.kind,
      filePath: symbol.filePath,
      references: symbol.referenceCount
    }));

  const hotFiles = Array.from(index.filesByPath.values())
    .filter((file) => !file.skippedReason)
    .map((file) => ({
      filePath: file.path,
      symbols: file.symbols.length,
      references: file.references.length,
      dependents: index.reverseDependencies.get(file.path)?.length || 0
    }))
    .sort((left, right) => (right.symbols + right.references + right.dependents * 3) - (left.symbols + left.references + left.dependents * 3))
    .slice(0, 16);

  return {
    ...stats,
    topSymbols,
    hotFiles
  };
}

function computeStats(index: InMemoryCodeIndex, updatedAt: string): CodeIndexStats {
  const languageStats = new Map<string, { files: number; symbols: number }>();
  let indexedFiles = 0;
  let skippedFiles = 0;
  let symbolCount = 0;
  let referenceCount = 0;
  let resolvedReferenceCount = 0;
  const dependencySet = new Set<string>();

  for (const file of index.filesByPath.values()) {
    if (file.skippedReason) {
      skippedFiles += 1;
      continue;
    }

    indexedFiles += 1;
    symbolCount += file.symbols.length;
    referenceCount += file.references.length;
    resolvedReferenceCount += file.references.filter((reference) => Boolean(reference.symbolId)).length;
    for (const dependency of file.dependencies) {
      dependencySet.add(`${file.path}->${dependency}`);
    }

    const stats = languageStats.get(file.language) || { files: 0, symbols: 0 };
    stats.files += 1;
    stats.symbols += file.symbols.length;
    languageStats.set(file.language, stats);
  }

  return {
    indexedFiles,
    skippedFiles,
    symbolCount,
    referenceCount,
    resolvedReferenceCount,
    dependencyCount: dependencySet.size,
    languageBreakdown: Array.from(languageStats.entries())
      .map(([language, stats]) => ({ language, ...stats }))
      .sort((left, right) => right.files - left.files || left.language.localeCompare(right.language)),
    updatedAt
  };
}

function emptyStats(updatedAt: string): CodeIndexStats {
  return {
    indexedFiles: 0,
    skippedFiles: 0,
    symbolCount: 0,
    referenceCount: 0,
    resolvedReferenceCount: 0,
    dependencyCount: 0,
    languageBreakdown: [],
    updatedAt
  };
}

function createSkippedFile(metadata: WorkspaceFileMetadata, timestamp: string, reason: string): CodeFileIndex {
  return {
    path: metadata.path,
    language: detectLanguage(metadata.path),
    size: metadata.size,
    mtimeMs: metadata.mtimeMs,
    contentHash: metadata.contentHash,
    indexedAt: timestamp,
    symbols: [],
    imports: [],
    dependencies: [],
    references: [],
    skippedReason: reason
  };
}

function shouldIndexFile(relativePath: string): boolean {
  const normalized = normalizeRelativePath(relativePath);
  const lower = normalized.toLowerCase();
  if (/(^|\/)(node_modules|dist|build|coverage|\.git|\.next|\.turbo|target|vendor|__pycache__)\//.test(lower)) {
    return false;
  }
  if (/\.(png|jpe?g|gif|ico|webp|woff2?|ttf|mp3|mp4|wav|pdf|zip|tar|gz|rar|7z|exe|dll|so|dylib)$/i.test(lower)) {
    return false;
  }
  const extension = path.posix.extname(lower);
  return SOURCE_EXTENSIONS.has(extension) || ["dockerfile", "makefile"].includes(path.posix.basename(lower));
}

function detectLanguage(relativePath: string): string {
  const basename = path.posix.basename(relativePath).toLowerCase();
  const extension = path.posix.extname(relativePath).toLowerCase();
  const byExtension: Record<string, string> = {
    ".ts": "TypeScript",
    ".tsx": "TypeScript React",
    ".js": "JavaScript",
    ".jsx": "JavaScript React",
    ".mjs": "JavaScript",
    ".cjs": "JavaScript",
    ".py": "Python",
    ".go": "Go",
    ".rs": "Rust",
    ".java": "Java",
    ".kt": "Kotlin",
    ".kts": "Kotlin",
    ".cs": "C#",
    ".swift": "Swift",
    ".rb": "Ruby",
    ".php": "PHP",
    ".scala": "Scala",
    ".groovy": "Groovy",
    ".dart": "Dart",
    ".vue": "Vue",
    ".svelte": "Svelte",
    ".astro": "Astro",
    ".css": "CSS",
    ".scss": "SCSS",
    ".less": "Less",
    ".html": "HTML",
    ".xml": "XML",
    ".json": "JSON",
    ".toml": "TOML",
    ".yaml": "YAML",
    ".yml": "YAML",
    ".md": "Markdown"
  };

  if (basename === "dockerfile") return "Dockerfile";
  if (basename === "makefile") return "Make";
  return byExtension[extension] || "";
}

function maskNonCode(content: string, relativePath: string): string {
  const extension = path.posix.extname(relativePath).toLowerCase();
  const chars = content.split("");
  let i = 0;

  const replaceRange = (start: number, end: number) => {
    for (let index = start; index < end; index += 1) {
      if (chars[index] !== "\n" && chars[index] !== "\r") {
        chars[index] = " ";
      }
    }
  };

  while (i < content.length) {
    const char = content[i];
    const next = content[i + 1];

    if (char === "/" && next === "/") {
      const end = content.indexOf("\n", i + 2);
      const stop = end === -1 ? content.length : end;
      replaceRange(i, stop);
      i = stop;
      continue;
    }

    if (char === "/" && next === "*") {
      const end = content.indexOf("*/", i + 2);
      const stop = end === -1 ? content.length : end + 2;
      replaceRange(i, stop);
      i = stop;
      continue;
    }

    if (char === "#" && extension === ".py") {
      const end = content.indexOf("\n", i + 1);
      const stop = end === -1 ? content.length : end;
      replaceRange(i, stop);
      i = stop;
      continue;
    }

    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      const triple = extension === ".py" && content.slice(i, i + 3) === quote.repeat(3);
      let j = triple ? i + 3 : i + 1;
      while (j < content.length) {
        if (!triple && content[j] === "\\") {
          j += 2;
          continue;
        }
        if (triple && content.slice(j, j + 3) === quote.repeat(3)) {
          j += 3;
          break;
        }
        if (!triple && content[j] === quote) {
          j += 1;
          break;
        }
        if (!triple && content[j] === "\n") {
          break;
        }
        j += 1;
      }
      replaceRange(i, j);
      i = j;
      continue;
    }

    i += 1;
  }

  return chars.join("");
}

function buildLineStarts(content: string): number[] {
  const starts = [0];
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) {
      starts.push(index + 1);
    }
  }
  return starts;
}

function positionAt(lineStarts: number[], offset: number): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (lineStarts[mid] <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const lineIndex = Math.max(0, high);
  return {
    line: lineIndex + 1,
    column: offset - lineStarts[lineIndex] + 1
  };
}

function rangeFromOffset(lineStarts: number[], offset: number, length: number): TextRange {
  const start = positionAt(lineStarts, Math.max(0, offset));
  const end = positionAt(lineStarts, Math.max(0, offset + Math.max(0, length)));
  return {
    startLine: start.line,
    startColumn: start.column,
    endLine: end.line,
    endColumn: end.column
  };
}

function braceBlockRange(context: ParseContext, declarationOffset: number, fallback: TextRange): TextRange {
  const openBrace = context.maskedContent.indexOf("{", declarationOffset);
  if (openBrace === -1) return fallback;

  const declarationLine = positionAt(context.lineStarts, declarationOffset).line;
  const openLine = positionAt(context.lineStarts, openBrace).line;
  if (openLine - declarationLine > 5) return fallback;

  let depth = 0;
  for (let index = openBrace; index < context.maskedContent.length; index += 1) {
    const char = context.maskedContent[index];
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        const start = positionAt(context.lineStarts, declarationOffset);
        const end = positionAt(context.lineStarts, index + 1);
        return {
          startLine: start.line,
          startColumn: start.column,
          endLine: end.line,
          endColumn: end.column
        };
      }
    }
  }

  return fallback;
}

function pythonBlockRange(context: ParseContext, declarationOffset: number, fallback: TextRange): TextRange {
  const start = positionAt(context.lineStarts, declarationOffset);
  const startLineText = lineAt(context.lines, start.line);
  const indent = leadingWhitespace(startLineText);
  let endLine = start.line;

  for (let line = start.line + 1; line <= context.lines.length; line += 1) {
    const text = lineAt(context.lines, line);
    if (!text.trim()) {
      endLine = line;
      continue;
    }
    if (leadingWhitespace(text) <= indent) {
      break;
    }
    endLine = line;
  }

  return {
    startLine: start.line,
    startColumn: start.column,
    endLine: Math.max(endLine, fallback.endLine),
    endColumn: lineAt(context.lines, Math.max(endLine, fallback.endLine)).length + 1
  };
}

function nestingDepthAt(maskedContent: string, offset: number): number {
  let depth = 0;
  for (let index = 0; index < offset; index += 1) {
    const char = maskedContent[index];
    if (char === "{" || char === "(" || char === "[") depth += 1;
    if (char === "}" || char === ")" || char === "]") depth = Math.max(0, depth - 1);
  }
  return depth;
}

function isLikelyMethodDeclaration(context: ParseContext, offset: number, name: string): boolean {
  const position = positionAt(context.lineStarts, offset);
  const line = lineAt(context.lines, position.line).trim();
  if (!line.includes(`${name}(`)) return false;
  if (/^(if|for|while|switch|catch|function)\b/.test(line)) return false;
  return nestingDepthAt(context.maskedContent, offset) > 0 || /\b(public|private|protected|static|override|async|suspend)\b/.test(line);
}

function inferExported(context: ParseContext, matchText: string, name: string, startColumn: number): boolean {
  const extension = path.posix.extname(context.filePath).toLowerCase();
  if (/\b(export|public|pub)\b/.test(matchText)) return true;
  if (extension === ".py") return !name.startsWith("_") && startColumn <= 5;
  if (extension === ".go" || extension === ".rs") return /^[A-Z]/.test(name) || /\bpub\b/.test(matchText);
  if ([".java", ".kt", ".cs", ".swift"].includes(extension)) return /\bpublic\b/.test(matchText) || startColumn <= 5;
  return startColumn <= 3;
}

function inferVisibility(matchText: string): string | undefined {
  return matchText.match(/\b(public|private|protected|internal|pub)\b/)?.[1];
}

function extractRustImportedNames(specifier: string): string[] {
  const names = new Set<string>();
  const braceMatch = specifier.match(/\{([^}]+)\}/);
  if (braceMatch) {
    for (const part of braceMatch[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/i).pop()?.trim();
      if (name && isIdentifierLike(name)) names.add(name);
    }
  } else {
    const name = specifier.split("::").pop()?.trim();
    if (name && isIdentifierLike(name)) names.add(name);
  }
  return Array.from(names);
}

function lineAt(lines: string[], line: number): string {
  return lines[Math.max(0, line - 1)] || "";
}

function leadingWhitespace(value: string): number {
  return value.match(/^\s*/)?.[0].length || 0;
}

function makeSymbolId(filePath: string, qualifiedName: string, kind: CodeSymbolKind, range: TextRange): string {
  return `sym_${hashText(`${filePath}:${qualifiedName}:${kind}:${range.startLine}:${range.startColumn}`).slice(0, 20)}`;
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath.replaceAll("\\", "/").replace(/^\.?\//, "").replace(/\/+/g, "/").trim();
}

function normalizeSearchTerm(value: string): string {
  return value.trim().toLowerCase();
}

function isIdentifierLike(value: string): boolean {
  return /^[$A-Za-z_][$\w]*$/.test(value);
}

function rangeKey(range: TextRange): string {
  return `${range.startLine}:${range.startColumn}:${range.endLine}:${range.endColumn}`;
}

function rangeContainsPosition(range: TextRange, line: number, column: number): boolean {
  if (line < range.startLine || line > range.endLine) return false;
  if (line === range.startLine && column < range.startColumn) return false;
  if (line === range.endLine && column > range.endColumn) return false;
  return true;
}

function rangeContainsRange(outer: TextRange, inner: TextRange): boolean {
  return rangeContainsPosition(outer, inner.startLine, inner.startColumn) && rangeContainsPosition(outer, inner.endLine, inner.endColumn);
}

function rangeSize(range: TextRange): number {
  return (range.endLine - range.startLine) * 1000 + (range.endColumn - range.startColumn);
}

function compareRanges(left: TextRange, right: TextRange): number {
  return left.startLine - right.startLine || left.startColumn - right.startColumn || left.endLine - right.endLine || left.endColumn - right.endColumn;
}

function compareSymbolsForNavigation(left: CodeSymbol, right: CodeSymbol): number {
  return left.filePath.localeCompare(right.filePath) || compareRanges(left.selectionRange, right.selectionRange) || left.name.localeCompare(right.name);
}

function uniqueSymbolFilter(): (symbol: CodeSymbol) => boolean {
  const seen = new Set<string>();
  return (symbol: CodeSymbol) => {
    if (seen.has(symbol.id)) return false;
    seen.add(symbol.id);
    return true;
  };
}

function scoreSymbolSearch(symbol: CodeSymbol, query: string): number {
  if (!query) return symbol.referenceCount;
  const name = symbol.name.toLowerCase();
  const qualified = symbol.qualifiedName.toLowerCase();
  const file = symbol.filePath.toLowerCase();
  if (name === query || qualified === query) return 1000 + symbol.referenceCount;
  if (name.startsWith(query)) return 700 + symbol.referenceCount;
  if (qualified.includes(query)) return 500 + symbol.referenceCount;
  if (file.includes(query)) return 220 + symbol.referenceCount;
  return 0;
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(value || Number.NaN)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value!)));
}
