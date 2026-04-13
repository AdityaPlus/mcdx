import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AppState } from "@mcodex/shared";
import { createDefaultState } from "./default-state.js";

export class FileStateStore {
  private readonly filePath: string;

  constructor(private readonly dataDir: string) {
    this.filePath = path.join(dataDir, "state.json");
  }

  async load(): Promise<AppState> {
    await mkdir(this.dataDir, { recursive: true });

    try {
      const raw = await readFile(this.filePath, "utf8");
      return JSON.parse(raw) as AppState;
    } catch {
      const state = createDefaultState(this.dataDir);
      await this.save(state);
      return state;
    }
  }

  async save(state: AppState): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    await writeFile(this.filePath, JSON.stringify(state, null, 2), "utf8");
  }
}
