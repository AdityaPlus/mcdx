import type { CodeReference, CodeSymbol, RenamePreview } from "../../code-intelligence/index.js";
import type { ToolHandler, ToolExecutionContext } from "../definitions.js";

function requireCodeIntelligence(context: ToolExecutionContext) {
  if (!context.codeIntelligence) {
    throw new Error("Code intelligence service is not available in this tool context.");
  }
  return context.codeIntelligence;
}

export const indexCodeHandler: ToolHandler = async (args, context) => {
  const { force_refresh = false, max_files } = (args as {
    force_refresh?: boolean;
    max_files?: number;
  }) || {};

  const service = requireCodeIntelligence(context);
  const summary = await service.refreshIndex(context.workspacePath, {
    force: Boolean(force_refresh),
    maxFiles: typeof max_files === "number" ? max_files : undefined
  });

  return {
    tool: "code_index",
    content: [
      "Code intelligence index ready.",
      `Files indexed: ${summary.indexedFiles}`,
      `Files skipped: ${summary.skippedFiles}`,
      `Symbols: ${summary.symbolCount}`,
      `References: ${summary.referenceCount} (${summary.resolvedReferenceCount} resolved)`,
      `Dependencies: ${summary.dependencyCount}`,
      `Languages: ${summary.languageBreakdown.map((entry) => `${entry.language} ${entry.files}f/${entry.symbols}s`).join(", ") || "none"}`,
      "",
      "Hot files:",
      ...(summary.hotFiles.length
        ? summary.hotFiles.slice(0, 10).map((file) => `- ${file.filePath}: ${file.symbols} symbols, ${file.references} refs, ${file.dependents} dependents`)
        : ["- none"]),
      "",
      "Top symbols:",
      ...(summary.topSymbols.length
        ? summary.topSymbols.slice(0, 10).map((symbol) => `- ${symbol.name} (${symbol.kind}) ${symbol.filePath} refs=${symbol.references} id=${symbol.symbolId}`)
        : ["- none"])
    ].join("\n")
  };
};

export const searchSymbolsHandler: ToolHandler = async (args, context) => {
  const { query, kind, language, path, limit } = (args as {
    query?: string;
    kind?: CodeSymbol["kind"];
    language?: string;
    path?: string;
    limit?: number;
  }) || {};

  const service = requireCodeIntelligence(context);
  const symbols = await service.searchSymbols(context.workspacePath, {
    query,
    kind,
    language,
    filePath: path,
    limit
  });

  return {
    tool: "code_search_symbols",
    content: [
      `Symbol search${query ? ` for "${query}"` : ""}: ${symbols.length} result(s)`,
      "",
      ...symbols.map(formatSymbol)
    ].join("\n")
  };
};

export const definitionHandler: ToolHandler = async (args, context) => {
  const { symbol, symbol_id, path, line, column, include_ambiguous } = (args as {
    symbol?: string;
    symbol_id?: string;
    path?: string;
    line?: number;
    column?: number;
    include_ambiguous?: boolean;
  }) || {};

  const service = requireCodeIntelligence(context);
  const definitions = await service.findDefinitions(context.workspacePath, {
    symbol,
    symbolId: symbol_id,
    filePath: path,
    line,
    column,
    includeAmbiguous: include_ambiguous
  });

  return {
    tool: "code_definition",
    content: definitions.length
      ? [`Definitions: ${definitions.length}`, "", ...definitions.map(formatSymbolWithSignature)].join("\n")
      : "No indexed definition found for the query."
  };
};

export const referencesHandler: ToolHandler = async (args, context) => {
  const { symbol, symbol_id, path, line, column, include_definition, include_ambiguous, limit } = (args as {
    symbol?: string;
    symbol_id?: string;
    path?: string;
    line?: number;
    column?: number;
    include_definition?: boolean;
    include_ambiguous?: boolean;
    limit?: number;
  }) || {};

  const service = requireCodeIntelligence(context);
  const result = await service.findReferences(context.workspacePath, {
    symbol,
    symbolId: symbol_id,
    filePath: path,
    line,
    column,
    includeDefinition: include_definition,
    includeAmbiguous: include_ambiguous,
    limit
  });

  return {
    tool: "code_references",
    content: [
      result.symbol ? `References for ${result.symbol.qualifiedName} (${result.symbol.id}): ${result.references.length}` : `References: ${result.references.length}`,
      "",
      ...result.references.map(formatReference)
    ].join("\n")
  };
};

export const fileSymbolsHandler: ToolHandler = async (args, context) => {
  const { path } = (args as { path?: string }) || {};
  if (!path) {
    return { tool: "code_file_symbols", content: "Error: 'path' is required.", isError: true };
  }

  const service = requireCodeIntelligence(context);
  const result = await service.getFileSymbols(context.workspacePath, path);

  if (!result.file) {
    return { tool: "code_file_symbols", content: `No indexed file found for ${path}.`, isError: true };
  }

  return {
    tool: "code_file_symbols",
    content: [
      `Symbols in ${result.file.path} (${result.file.language}): ${result.symbols.length}`,
      result.file.skippedReason ? `Skipped: ${result.file.skippedReason}` : "",
      "",
      ...result.symbols.map(formatSymbolWithSignature)
    ].filter(Boolean).join("\n")
  };
};

export const dependenciesHandler: ToolHandler = async (args, context) => {
  const { path, symbol, symbol_id, include_dependents = true } = (args as {
    path?: string;
    symbol?: string;
    symbol_id?: string;
    include_dependents?: boolean;
  }) || {};

  const service = requireCodeIntelligence(context);
  const result = await service.getDependencies(context.workspacePath, {
    filePath: path,
    symbol,
    symbolId: symbol_id,
    includeDependents: include_dependents
  });

  const subject = result.symbol
    ? `${result.symbol.qualifiedName} (${result.symbol.id})`
    : result.file
      ? result.file.path
      : "query";

  return {
    tool: "code_dependencies",
    content: [
      `Dependencies for ${subject}`,
      "",
      "Outgoing:",
      ...(result.dependencies.length
        ? result.dependencies.map((entry) => `- ${entry.name}${entry.kind ? ` (${entry.kind})` : ""} -> ${entry.filePath}${entry.external ? " [external]" : ""}${entry.id ? ` id=${entry.id}` : ""}`)
        : ["- none"]),
      "",
      "Incoming:",
      ...(result.dependents.length
        ? result.dependents.map((entry) => `- ${entry.name}${entry.kind ? ` (${entry.kind})` : ""} <- ${entry.filePath}${entry.id ? ` id=${entry.id}` : ""}`)
        : ["- none"])
    ].join("\n")
  };
};

export const renamePreviewHandler: ToolHandler = async (args, context) => {
  const { symbol, symbol_id, path, line, column, new_name, include_ambiguous } = (args as {
    symbol?: string;
    symbol_id?: string;
    path?: string;
    line?: number;
    column?: number;
    new_name?: string;
    include_ambiguous?: boolean;
  }) || {};

  if (!new_name) {
    return { tool: "code_rename_preview", content: "Error: 'new_name' is required.", isError: true };
  }

  const service = requireCodeIntelligence(context);
  const preview = await service.previewRename(context.workspacePath, {
    symbol,
    symbolId: symbol_id,
    filePath: path,
    line,
    column,
    newName: new_name,
    includeAmbiguous: include_ambiguous
  });

  if (!preview) {
    return { tool: "code_rename_preview", content: "No indexed symbol found for rename preview.", isError: true };
  }

  return {
    tool: "code_rename_preview",
    content: formatRenamePreview(preview)
  };
};

function formatSymbol(symbol: CodeSymbol): string {
  return `- ${symbol.qualifiedName} (${symbol.kind}, ${symbol.language}) ${symbol.filePath}:${symbol.selectionRange.startLine}:${symbol.selectionRange.startColumn} refs=${symbol.referenceCount} id=${symbol.id}`;
}

function formatSymbolWithSignature(symbol: CodeSymbol): string {
  return [
    formatSymbol(symbol),
    symbol.signature ? `  ${symbol.signature}` : ""
  ].filter(Boolean).join("\n");
}

function formatReference(reference: CodeReference): string {
  return `- ${reference.filePath}:${reference.range.startLine}:${reference.range.startColumn} ${reference.confidence}${reference.symbolId ? ` id=${reference.symbolId}` : ""} | ${reference.context}`;
}

function formatRenamePreview(preview: RenamePreview): string {
  return [
    `Rename preview for ${preview.symbol.qualifiedName} (${preview.symbol.id})`,
    `Old name: ${preview.oldName}`,
    `New name: ${preview.newName}`,
    `Edits: ${preview.editCount} across ${preview.files.length} file(s)`,
    "",
    ...preview.files.flatMap((file) => [
      `${file.path}:`,
      ...file.edits.map((edit) => `- ${edit.range.startLine}:${edit.range.startColumn} ${edit.before} -> ${edit.after} | ${edit.context}`)
    ])
  ].join("\n");
}
