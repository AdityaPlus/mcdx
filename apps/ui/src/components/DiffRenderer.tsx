import React from "react";

interface DiffLine {
  type: "header" | "add" | "remove" | "context";
  content: string;
  lineNum?: number;
}

interface DiffSegment {
  file: string;
  lines: DiffLine[];
}

function parseUnifiedDiff(diff: string): DiffSegment[] {
  const segments: DiffSegment[] = [];
  const lines = diff.split("\n");
  let currentFile = "";
  let currentLines: DiffLine[] = [];
  let headerLineNum = 0;
  let inFile = false;
  let segmentLineCount = 0;

  function flushFile(): void {
    if (currentFile && currentLines.length > 0) {
      segments.push({ file: currentFile, lines: currentLines });
    }
    currentFile = "";
    currentLines = [];
    inFile = false;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (/^diff --git/.test(line)) {
      flushFile();
      const match = line.match(/diff --git a\/(.+) b\/(.+)/);
      if (match) {
        currentFile = match[2];
      }
      currentLines.push({ type: "header", content: line });
      inFile = true;
      continue;
    }

    if (/^index \w+..[\w.]+/.test(line)) {
      currentLines.push({ type: "header", content: line });
      continue;
    }

    if (/^--- (a\/|\/dev\/null)/.test(line)) {
      headerLineNum = 0;
      segmentLineCount = 0;
      continue;
    }

    if (/^\+\+\+ (b\/|\/dev\/null)/.test(line)) {
      continue;
    }

    if (/^@@/.test(line)) {
      const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) {
        headerLineNum = parseInt(match[2], 10);
      }
      currentLines.push({ type: "header", content: line });
      inFile = true;
      continue;
    }

    if (inFile) {
      let lineType: DiffLine["type"];
      let content = line;
      let lineNum: number | undefined;

      if (line.startsWith("+")) {
        lineType = "add";
        lineNum = headerLineNum++;
        headerLineNum++;
        segmentLineCount++;
      } else if (line.startsWith("-")) {
        lineType = "remove";
        headerLineNum++;
        segmentLineCount++;
      } else if (line.startsWith("\\") || line.trim() === "") {
        if (segmentLineCount >= 8 && currentLines.length > 10) {
          currentLines.push({ type: "context", content: " ...", lineNum: undefined });
          headerLineNum += 5;
          continue;
        }
        lineType = "context";
        lineNum = headerLineNum;
        if (line) headerLineNum++;
      } else if (line.startsWith(" ")) {
        lineType = "context";
        lineNum = headerLineNum;
        headerLineNum++;
      } else {
        lineType = "context";
        lineNum = headerLineNum;
        headerLineNum++;
      }

      currentLines.push({ type: lineType, content, lineNum });
    }
  }

  flushFile();
  return segments;
}

function DiffRenderer({ diff, maxLines }: { diff: string; maxLines?: number }) {
  if (!diff || !diff.trim()) {
    return null;
  }

  const segments = parseUnifiedDiff(diff);

  const allLines: DiffLine[] = [];
  for (const seg of segments) {
    allLines.push(...seg.lines);
  }

  const displayLines = maxLines ? allLines.slice(0, maxLines) : allLines;
  const truncated = allLines.length > (maxLines || 99999);

  return (
    <div style={{ fontFamily: "Consolas, 'Courier New', monospace", fontSize: 13, lineHeight: 1.5 }}>
      {displayLines.map((line, i) => (
        <div
          key={i}
          style={{
            padding: "0 8px",
            backgroundColor:
              line.type === "add"
                ? "rgba(46, 160, 67, 0.1)"
                : line.type === "remove"
                  ? "rgba(248, 81, 73, 0.1)"
                  : line.type === "header"
                    ? "rgba(88, 166, 255, 0.08)"
                    : "transparent",
            color:
              line.type === "add"
                ? "#3fb950"
                : line.type === "remove"
                  ? "#f85149"
                  : line.type === "header"
                    ? "#58a6ff"
                    : "#e9eee5",
            borderLeft:
              line.type === "add"
                ? "3px solid #3fb950"
                : line.type === "remove"
                  ? "3px solid #f85149"
                  : "3px solid transparent",
            whiteSpace: "pre",
            overflow: "hidden",
            textOverflow: "ellipsis"
          }}
        >
          {line.lineNum ? (
            <span style={{ color: "#484f58", minWidth: 40, display: "inline-block", userSelect: "none" }}>
              {line.lineNum}
            </span>
          ) : (
            <span style={{ minWidth: 40, display: "inline-block" }} />
          )}
          {line.type !== "context" ? line.content.slice(1) : line.content}
        </div>
      ))}
      {truncated && (
        <div style={{ padding: "4px 8px", color: "#484f58", textAlign: "center", fontStyle: "italic" }}>
          ... +{allLines.length - (maxLines || 0)} more lines
        </div>
      )}
    </div>
  );
}

function DiffCollapsible({ segments }: { segments: DiffSegment[] }) {
  const [expanded, setExpanded] = React.useState<Set<number>>(new Set());

  const toggle = (i: number) => {
    const next = new Set(expanded);
    if (next.has(i)) next.delete(i);
    else next.add(i);
    setExpanded(next);
  };

  if (segments.length === 0) return null;

  return (
    <div>
      {segments.map((seg, i) => {
        const isExpanded = expanded.has(i);
        const previewLines = seg.lines.filter((l) => l.type !== "header").slice(0, 12);
        const totalChanges = previewLines.filter((l) => l.type === "add" || l.type === "remove").length;

        return (
          <div key={i} style={{ marginBottom: 8 }}>
            <button
              onClick={() => toggle(i)}
              style={{
                background: "transparent",
                border: "1px solid #30363d",
                borderRadius: 6,
                padding: "6px 12px",
                color: "#e9eee5",
                cursor: "pointer",
                width: "100%",
                textAlign: "left",
                fontFamily: "inherit",
                fontSize: 13
              }}
            >
              <span style={{ marginRight: 8, color: isExpanded ? "#58a6ff" : "#484f58" }}>
                {isExpanded ? "▼" : "▶"}
              </span>
              <span style={{ color: "#58a6ff" }}>{seg.file}</span>
              <span style={{ color: "#484f58", marginLeft: 12 }}>
                +{previewLines.filter((l) => l.type === "add").length}
                {" / "}
                -{previewLines.filter((l) => l.type === "remove").length}
                {" changes"}
              </span>
            </button>
            {isExpanded && (
              <div style={{ padding: "0 4px", marginTop: 4 }}>
                <DiffRenderer diff={seg.lines.map((l) => l.content).join("\n")} maxLines={500} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function FileTree({ files, changedFiles }: { files: string[]; changedFiles: string[] }) {
  const [expandedDirs, setExpandedDirs] = React.useState<Set<string>>(new Set([""]));

  const toggleDir = (dir: string) => {
    const next = new Set(expandedDirs);
    if (next.has(dir)) next.delete(dir);
    else next.add(dir);
    setExpandedDirs(next);
  };

  const groups = new Map<string, string[]>();
  for (const file of files) {
    const parts = file.split("/");
    const dir = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
    const fileName = parts[parts.length - 1];
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir)!.push(fileName);
  }

  const renderTree = (dir: string, depth: number): React.ReactNode[] => {
    const dirs = new Map<string, string[]>();
    const dirFiles: string[] = [];
    const children = groups.get(dir) || [];

    for (const child of children) {
      if (child.includes("/")) {
        const subDir = child.split("/")[0];
        if (!dirs.has(subDir)) dirs.set(subDir, []);
        dirs.get(subDir)!.push(child.slice(subDir.length + 1));
      } else {
        dirFiles.push(child);
      }
    }

    const result: React.ReactNode[] = [];
    const prefix = "\u00A0".repeat(depth * 2);

    for (const subDir of [...dirs.keys()].sort()) {
      const isExpanded = expandedDirs.has(`${dir}/${subDir}`);
      result.push(
        <div key={subDir} style={{ cursor: "pointer" }}>
          <span
            onClick={() => toggleDir(`${dir}/${subDir}`)}
            style={{ color: "#58a6ff", userSelect: "none" }}
          >
            {"\u00A0"}{isExpanded ? "▼" : "▶"} {subDir}/
          </span>
          {isExpanded && renderTree(`${dir}/${subDir}`, depth + 1)}
        </div>
      );
    }

    for (const file of dirFiles.sort()) {
      const isChanged = changedFiles.includes(file) || changedFiles.some((cf) => cf.startsWith(file + "/"));
      result.push(
        <div key={file} style={{ paddingLeft: depth * 2 + 8 }}>
          <span style={isChanged ? { color: "#d29500" } : { color: "#8b949e" }}>
            {"\u00A0"}{isChanged ? "\u25A0" : "\u25E6"} {file}
          </span>
        </div>
      );
    }

    return result;
  };

  return (
    <div style={{ fontSize: 13, fontFamily: "Consolas, 'Courier New', monospace" }}>
      {renderTree("", 0)}
    </div>
  );
}

export { DiffRenderer, DiffCollapsible, FileTree, parseUnifiedDiff };
export type { DiffSegment, DiffLine };
