import { existsSync } from "node:fs";
import path from "node:path";

const COMMON_PATHS: string[] = [
  // Windows common locations
  "C:\\Program Files\\Python311\\python.exe",
  "C:\\Program Files\\Python310\\python.exe",
  "C:\\Program Files\\Python39\\python.exe",
  "C:\\Program Files\\Python38\\python.exe",
  "C:\\Program Files (x86)\\Python311\\python.exe",
  "C:\\Users\\Public\\Python311\\python.exe",
  // User-local install (default Python installer)
  path.join(process.env.LOCALAPPDATA || "", "Programs\\Python\\Python311\\python.exe"),
  path.join(process.env.LOCALAPPDATA || "", "Programs\\Python\\Python310\\python.exe"),
  path.join(process.env.LOCALAPPDATA || "", "Programs\\Python\\Python39\\python.exe"),
  path.join(process.env.LOCALAPPDATA || "", "Programs\\Python\\Python38\\python.exe"),
  // User-specific paths (any user profile)
  path.join(process.env.HOMEPATH || "", "AppData\\Local\\Programs\\Python\\Python311\\python.exe"),
  path.join(process.env.HOMEPATH || "", "AppData\\Local\\Programs\\Python\\Python310\\python.exe"),
  path.join(process.env.HOMEPATH || "", "AppData\\Local\\Programs\\Python\\Python39\\python.exe"),
  path.join(process.env.HOMEPATH || "", "AppData\\Local\\Programs\\Python\\Python38\\python.exe"),
  // PATH resolution fallback
  "python",
  "python3"
];

export function detectPythonPath(): string | undefined {
  // First try common install locations
  for (const candidate of COMMON_PATHS) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  // Try to resolve from PATH
  const possibleNames = ["python", "python3", "python.exe", "python3.exe"];
  const pathValue = process.env.PATH || process.env.Path || "";
  const pathDirs = pathValue.split(path.delimiter);

  for (const dir of pathDirs) {
    for (const name of possibleNames) {
      const fullPath = path.join(dir, name);
      if (existsSync(fullPath)) {
        return fullPath;
      }
    }
  }

  return undefined;
}
