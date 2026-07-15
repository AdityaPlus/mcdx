import { mkdir, readFile, writeFile, rename, access, constants, copyFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppState } from "@codenoker/shared";
import { createDefaultState } from "./default-state.js";

const STATE_VERSION = 1;
const BACKUP_MAX_COUNT = 3;
const JSON_MAX_SIZE = 10 * 1024 * 1024; // 10MB

function isValidAppState(data: unknown): data is AppState {
  if (data === null || typeof data !== "object") return false;

  const obj = data as Record<string, unknown>;

  if (obj.state_version !== undefined && typeof obj.state_version !== "number") {
    return false;
  }

  if (obj.providers !== undefined) {
    if (!Array.isArray(obj.providers)) return false;
    for (const p of obj.providers) {
      if (typeof p !== "object" || p === null) return false;
      const provider = p as Record<string, unknown>;
      if (provider.id !== undefined && typeof provider.id !== "string") return false;
      if (provider.name !== undefined && typeof provider.name !== "string") return false;
      if (provider.apiKey !== undefined && typeof provider.apiKey !== "string") return false;
    }
  }

  if (obj.projects !== undefined) {
    if (!Array.isArray(obj.projects)) return false;
    for (const proj of obj.projects) {
      if (typeof proj !== "object" || proj === null) return false;
    }
  }

  return true;
}

export class FileStateStore {
  private readonly filePath: string;
  private readonly backupDir: string;

  constructor(private readonly dataDir: string) {
    this.filePath = path.join(dataDir, "state.json");
    this.backupDir = path.join(dataDir, "state-backups");
  }

  async load(): Promise<AppState> {
    await mkdir(this.dataDir, { recursive: true });

    try {
      await access(this.filePath, constants.F_OK);
    } catch {
      const state = createDefaultState(this.dataDir);
      state.state_version = STATE_VERSION;
      await this.save(state);
      return state;
    }

    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch {
      const state = createDefaultState(this.dataDir);
      state.state_version = STATE_VERSION;
      await this.save(state);
      return state;
    }

    if (raw.length > JSON_MAX_SIZE) {
      const state = createDefaultState(this.dataDir);
      state.state_version = STATE_VERSION;
      await this.save(state);
      return state;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this._backupCurrentFile();
      const state = createDefaultState(this.dataDir);
      state.state_version = STATE_VERSION;
      await this.save(state);
      return state;
    }

    if (!isValidAppState(parsed)) {
      await this._backupCurrentFile();
      const state = createDefaultState(this.dataDir);
      state.state_version = STATE_VERSION;
      await this.save(state);
      return state;
    }

    const state = parsed as AppState;

    if (state.state_version === undefined || state.state_version < STATE_VERSION) {
      state.state_version = STATE_VERSION;
    }

    return state;
  }

  async save(state: AppState): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });

    const json = JSON.stringify(state, null, 2);

    const tempPath = `${this.filePath}.codenoker-${randomUUID()}.tmp`;
    await writeFile(tempPath, json, "utf8");

    try {
      await rename(tempPath, this.filePath);
    } catch {
      await access(tempPath, constants.F_OK).then(() => unlink(tempPath).catch(() => {})).catch(() => {});
      throw new Error(`Failed to save state: rename failed`);
    }
  }

  private async _backupCurrentFile(): Promise<void> {
    await mkdir(this.backupDir, { recursive: true });

    try {
      await access(this.filePath, constants.F_OK);
    } catch {
      return;
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = path.join(this.backupDir, `state-${timestamp}.json.bak`);

    await copyFile(this.filePath, backupPath);

    const backups = await this._listBackups();
    while (backups.length > BACKUP_MAX_COUNT) {
      const oldest = backups.shift();
      if (oldest) {
        await access(oldest, constants.F_OK).then(() => unlink(oldest).catch(() => {})).catch(() => {});
      }
    }
  }

  private async _listBackups(): Promise<string[]> {
    try {
      const entries = await readdir(this.backupDir);
      return entries
        .filter((e) => e.endsWith(".bak"))
        .map((e) => path.join(this.backupDir, e))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }
}
