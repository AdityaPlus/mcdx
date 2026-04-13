import { existsSync } from "node:fs";

const CANDIDATE_PATHS = [
  process.env.PYTHON_PATH,
  process.env.PYTHONHOME,
  "C:\\Users\\Aditya\\AppData\\Local\\Programs\\Python\\Python311\\python.exe",
  "C:\\Users\\Aditya\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe",
  "C:\\Python311\\python.exe"
].filter(Boolean) as string[];

export function detectPythonPath(): string | undefined {
  return CANDIDATE_PATHS.find((candidate) => existsSync(candidate));
}
