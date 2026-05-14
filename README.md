# mCodex

Windows-first Codex-style desktop app for orchestrating local or cloud coding runs with:

- Projects with one persistent thread each, runs, approvals, and isolated worktree leasing
- Provider profiles for local and cloud model endpoints
- Electron desktop shell with a Codex-style React workspace UI
- Persistent local state for runs, approvals, events, providers, and artifacts

This implementation intentionally skips Skills and Automations.

## Development

Install dependencies:

```powershell
npm install
```

Run the desktop app in development mode:

```powershell
npm run dev
```

Build the production artifacts and launch the desktop app from this repo:

```powershell
npm run start
```

Run the local fake-provider smoke test:

```powershell
npm run test:smoke
```

Provider chat requests use streaming when the provider supports it and allow a long idle window for slow model generations. You can override the defaults with:

```powershell
$env:MCODEX_PROVIDER_CHAT_IDLE_TIMEOUT_MS="3600000"
$env:MCODEX_PROVIDER_DISCOVERY_IDLE_TIMEOUT_MS="30000"
```

## Windows Packaging

Build the Windows installer:

```powershell
npm run package:win
```

Installer output:

- `D:\my-projects\my-codex\mcodex\apps\desktop\release\mCodex-0.1.0-Setup.exe`
- `D:\my-projects\my-codex\mcodex\apps\desktop\release\win-unpacked\mCodex.exe`

The latest verified package from this pass is also available at:

- `D:\my-projects\my-codex\mcodex\apps\desktop\release-production-ui\mCodex-0.1.0-Setup.exe`
- `D:\my-projects\my-codex\mcodex\apps\desktop\release-production-ui\win-unpacked\mCodex.exe`

## Current Capabilities

- Create projects with exactly one reusable thread per project
- Configure providers, discover local models, and choose a model per run
- Generate spec, architecture, task plan, execution checkpoints, and execution plans
- Prepare a git worktree when possible, or fall back to direct-workspace mode
- Generate AI execution actions as validated file writes and shell commands
- Preview generated file diffs before approving writes
- Gate writes and commands behind explicit approvals with risk labels
- Retry failed or cancelled runs from the same prompt
- Search project threads and artifacts
- Persist default provider, model, Python path, editor, and approval preferences
- Persist runs, approvals, events, and artifacts locally
- Package a production Windows installer with a custom app icon
