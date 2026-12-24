# `@deepseek-ai/dsh-desktop-linux`

English | [中文](README.zh.md)

Linux-only Electron desktop shell (`.deb` and AppImage) for the DeepSeek Harness Web GUI: double-click the app icon, and a native window opens on the GUI — no Node install, no terminal, no manual port. The app bundles the whole backend (`dsh web`) and starts it internally. macOS and Windows installers are not shipped.

## How it works

```
┌────────────────────────── Electron main ──────────────────────────┐
│ resolve payload (Resources/dsh) → spawn bundled node + dsh CLI     │
│ wait for "dsh web: http://127.0.0.1:<port>" → loadURL in window     │
│ quit ⇄ stop backend (SIGTERM → SIGKILL, taskkill on Windows)       │
└────────────────────────────────────────────────────────────────────┘
```

The payload root is resolved in this order ([`src/payload.ts`](src/payload.ts)): `DSH_DESKTOP_PAYLOAD` when it holds a `payload.json`, then the pointer-installed payload under `$DSH_HOME/desktop/payloads/<current>`, then the bundled `Resources/dsh`, then the checkout's staged `.stage/dsh`. A working-tree run therefore exercises the staged payload, while an installed app serves whichever payload the updater activated last.

### Payload contents

The payload assembled by [`scripts/assemble-payload.ts`](scripts/assemble-payload.ts) is self-contained:

- **Bundled Node runtime** — an official Node 22 LTS binary per platform (`NODE_VERSION` in [`src/payload-builder.ts`](src/payload-builder.ts), SHA256-verified against the release's `SHASUMS256.txt`). Electron's embedded Node is deliberately not used: the runtime closure ships prebuilt native addons for standard Node ABIs, not Electron's. The Node-API headers (`include/node`) travel beside the binary, because a source update compiles addons with this Node and resolves their headers from `dirname(execPath)/../include/node`.
- **Dependency closure** — `pnpm deploy` of [`deploy-root/package.json`](deploy-root/package.json) with the hoisted linker into `runtime/`. Bare plugin rows in the web profile resolve through the flat `node_modules`, so the `$DSH_HOME` module fallback heals correctly (isolated virtual-store layouts break it). The closure lives at `runtime/node_modules` rather than the payload root because electron-builder's extraResources copy hard-excludes a source root's own `node_modules` while nested ones pass through. The deploy allows unused patches, since a production deploy drops the devDependencies that declared patches target.
- **dsh CLI** — deployed as part of the closure (`runtime/node_modules/@deepseek-ai/dsh`), so its `lib/` and shipped `config/agent-presets` travel with it and the profile module fallback's installation anchor resolves naturally.
- **Frontend dist** — inside the deployed `@deepseek-ai/dsh-web-frontend`.

### Launch and readiness

The backend runs `web --port 0 --no-open` (OS-assigned port, no conflicts; the shell owns the GUI window, so the backend must not open the system browser) and prints `dsh web: http://127.0.0.1:<port>[?token=…]` as its readiness line; the shell parses it and loads that URL. A backend that hands out a boot token rejects a bare index request, so the shell keeps the query and replays the token-to-cookie handshake before it asserts or loads anything. A readiness failure reports the backend's last output lines instead of a bare timeout.

### Browser-sandbox fallback

The packaged app ships a launcher wrapper ([`scripts/dsh-desktop-launcher`](scripts/dsh-desktop-launcher)) and the desktop entry runs it. The wrapper starts the app normally and watches the first two seconds of output; if Chromium prints a startup `FATAL` — the sandbox abort signature on hosts whose kernel or AppArmor profile blocks unprivileged user namespaces — it relaunches with `--no-sandbox --disable-gpu`. Both flags are needed: the same restriction also kills the GPU process, so `--no-sandbox` alone converts one startup abort into another. A healthy launch is never delayed.

## Development

Requires a built repository (`pnpm run build:official` from the root — the payload accepts only the official profile, see "Following upstream" below) and the workspace installed (`pnpm install`).

```sh
pnpm --filter @deepseek-ai/dsh-desktop-linux run build          # compile the shell (tsc → lib/)
pnpm --filter @deepseek-ai/dsh-desktop-linux run build:payload  # assemble resources/dsh (network: Node runtime download)
pnpm --filter @deepseek-ai/dsh-desktop-linux run dev            # launch Electron against the staged payload
```

`build:payload` ends with a keyless smoke that boots the staged backend over a scratch `$DSH_HOME`, performs the boot-token handshake, and asserts the served index carries the `__DSH_BOOT__` boot manifest (`window.__DSH_BOOT__` or `globalThis["__DSH_BOOT__"]`) — the same readiness the window waits for.

For a one-off against a custom payload: `DSH_DESKTOP_PAYLOAD=/path/to/dsh pnpm --filter @deepseek-ai/dsh-desktop-linux run dev`.

## Packaging

```sh
pnpm --filter @deepseek-ai/dsh-desktop-linux run dist   # Linux: payload + electron-builder (.deb / AppImage)
```

Artifacts land in `desktop-linux/release/` (Linux AppImage and `.deb` only). The payload must be assembled on Linux x64: native addons (node-pty, koffi, landlock-run, …) are per-platform prebuilds, and the Node runtime download is host-specific.

Linux notes:

- The sandbox rows stay fail-closed: bash tools need bwrap or the landlock launcher available; override through `$DSH_HOME/cordis.patch.yml`.
- The deb installs the launcher wrapper and points the desktop entry at it, so hosts whose Chromium sandbox cannot initialize still open a window through the `--no-sandbox --disable-gpu` fallback.
- The AppImage cannot set the SUID helper inside its squashfs; on such hosts run it with `--no-sandbox`.

### Assembling from this checkout

`build:payload` boots the staged payload with the same arguments the window uses, so it needs a CLI that accepts them. The `apps/cli` in this checkout declares `--no-open`, `--port 0`, and `--host`, so the smoke runs against the payload this checkout just built and no staged payload is needed.

### Brand row (official profile only)

Payload assembly reads `.dsh-build/client-build-environment.json` — written by the root build — after the deploy closure lands and before the smoke: a non-`official` profile fails outright, naming `pnpm run build:official`. Under the official profile the client inlines the product title (`DSH_CLIENT_TITLE`) and `ui-brand-official` fills the sidebar brand slots with the whale mark and wordmark, so the payload rewrites no client bundle. The former locale retitle and sizing pass is gone; it only forced the official wordmark into a box sized for a version chip.

## Update Center (version-based)

The payload is itself an installed `@deepseek-ai/dsh` closure, so an update is a newer published version: the shell reads the package's version list from an npm mirror and compares it with the payload's recorded `sourceRef` by semantic version. It checks on launch and every six hours while running, and opens the in-app **Update Center** once per new version (persisted under `~/.dsh/desktop/offered-update.json`; not a system notification). Prerelease candidates take part while the payload is itself a prerelease, so a stable payload is never moved onto a prerelease line; a registry that publishes only older versions, or a payload with no comparable version, never offers an install and the window reports the relation instead. The always-visible menu bar carries the standard **文件 / 编辑 / 视图** menus — quit, clipboard roles, reload, zoom, fullscreen — beside **更新 → 打开更新中心** (`CmdOrCtrl+U`), which opens the same window at any time. From there you can check, install, and watch progress; after confirmation the job:

1. writes `runtime/package.json` in a staging directory and runs `npm install --omit=dev` on the payload's own Node — health-checking the candidate mirrors first and using another built-in mirror when the selected one does not answer,
2. verifies the installed version is the one requested,
3. reuses the running payload's Node runtime and assembles `payloads/<version>`, whose `payload.json` records the version as `sourceRef`,
4. boot-smokes it: starts the backend and asserts the index carries the `__DSH_BOOT__` manifest,
5. atomically flips the `~/.dsh/desktop/payloads/current` pointer and restarts the backend on the new version.

No source archive, workspace install, or monorepo build takes part, so there is no build environment left to fail; one update measured 45 seconds on this host. Package install scripts do not run (npm 11 refuses unapproved scripts): `node-pty` ships prebuilt binaries and the job restores the `spawn-helper` executable bit itself. The old payload directory stays until the next successful update; on failure `current` is untouched and the staging tree is kept for inspection. The Electron shell itself is not updated — only the bundled backend code.

The check and the download run on Electron's `net.fetch`, so they resolve the system proxy the way the app's own window does; the install subprocess inherits the same route and goes direct when a configured proxy no longer accepts connections. `DSH_DESKTOP_NPM_REGISTRY` selects the mirror the launch-time check uses.

Requirements and caveats:

- **Network** at update time: roughly a 200MB download and under two minutes of disk writes. No compiler and no multi-GB build tree.
- **Trust**: an update installs `@deepseek-ai/dsh` and its dependency closure from the selected mirror — the same trust as running `npm install` against that mirror.
- Updates are **prompted inside the Update Center, not silent**: the install starts only after you click **下载并安装**.
- The Update Center lets you pick an **npm registry mirror** (npmmirror, Tencent Cloud, Huawei Cloud, official) before install; the job health-checks the candidates and uses another built-in mirror when the selected one does not answer — the log panel names the registry actually in use, and your selection is left as you set it.

## The deploy root

[`deploy-root/package.json`](deploy-root/package.json) is a dependency-only manifest whose closure is the payload. It lists every workspace peer explicitly because `pnpm deploy --prod` drops workspace peers that are also devDependencies of their owner, which fails the boot loud on the first missing one. `verify-runtime-closure` (wired into `hygiene`) enforces it:

```sh
pnpm run verify-runtime-closure -- --manifest desktop-linux/deploy-root/package.json
```

Regenerate after dependency changes:

```sh
pnpm exec tsx desktop-linux/scripts/generate-deploy-root.ts
```

## Following upstream

This fork keeps upstream's commit history, so tracking a new upstream release is an ordinary merge:

```sh
git fetch origin master
git merge origin/master
pnpm install --no-frozen-lockfile
pnpm run clean
pnpm exec tsx desktop-linux/scripts/generate-deploy-root.ts
pnpm exec tsx scripts/verify-runtime-closure.ts --manifest desktop-linux/deploy-root/package.json
pnpm run build:official
```

Build with `build:official`, not `pnpm run build`: only the official profile embeds the product title (`DSH_CLIENT_TITLE`) and lets `ui-brand-official` render the official sidebar brand; a plain build falls back to the "DSH Local Build" local-build styling. Payload assembly reads the root build's `.dsh-build/client-build-environment.json` and applies the older string and sizing tweaks only when the profile is not `official`.

`pnpm run clean` is required rather than tidy-up: upstream deletes and renames packages, and a deleted package's gitignored `lib/` survives the merge, then fails the next bundle with a missing export. Regenerate the deploy root after any dependency change, set this package's `version` to the workspace version, and re-record any paired document the merge touched with `pnpm run verify-translation-pairing --write <file>`.

## Tests

The shell's specs run under this package's own vitest configuration (from the repository root the root config's include list wins and finds nothing):

```sh
cd desktop-linux && pnpm exec vitest run
```

They cover payload resolution, the readiness-line parser, the server launcher's spawn arguments, the release comparison and the install job, the registry preflight and the subprocess environment (including the system proxy), the brand rewrites, and the offer bookkeeping. `src/updater/electron-net.ts` imports `electron` on demand only, so these specs run outside an Electron runtime.

## Known limitations and deferred work

- Closing the window quits the app and stops the backend on every platform; no tray/dock persistence yet.
- The payload is ~300–400 MB; per-platform pruning (dropping headless/pwsh stacks) is future work.
- In-page links to external sites are blocked by the same-origin navigation fence; open them with the browser context menu ("Open link in browser") or copy the URL.
- The Electron shell and the bundled backend version independently: the shell's `version` field does not track the payload's `@deepseek-ai/dsh` version.
