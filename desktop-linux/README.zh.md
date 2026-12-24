# `@deepseek-ai/dsh-desktop-linux`

[English](README.md) | 中文

DeepSeek Harness Web GUI 的 Electron 桌面壳，**仅 Linux**（`.deb` 与 AppImage）：双击应用图标，原生窗口直接打开 GUI——无需安装 Node、无需开终端、无需手动配端口。整个后端（`dsh web`）已打包进应用并由应用内部启动。不发布 macOS 与 Windows 安装包。

## 工作原理

```
┌────────────────────────── Electron main ──────────────────────────┐
│ resolve payload (Resources/dsh) → spawn bundled node + dsh CLI     │
│ wait for "dsh web: http://127.0.0.1:<port>" → loadURL in window     │
│ quit ⇄ stop backend (SIGTERM → SIGKILL, taskkill on Windows)       │
└────────────────────────────────────────────────────────────────────┘
```

载荷根目录按以下顺序解析（[`src/payload.ts`](src/payload.ts)）：先看 `DSH_DESKTOP_PAYLOAD`（需含 `payload.json`），再看 `$DSH_HOME/desktop/payloads/<current>` 指向的已安装载荷，再看随包携带的 `Resources/dsh`，最后看检出里暂存的 `.stage/dsh`。因此工作区里运行时用的是暂存载荷，而安装版应用用的是更新器最后一次激活的那份。

### 载荷内容

[`scripts/assemble-payload.ts`](scripts/assemble-payload.ts) 组装的载荷完全自包含：

- **内置 Node 运行时**——每平台一份官方 Node 22 LTS 二进制（版本号见 [`src/payload-builder.ts`](src/payload-builder.ts) 的 `NODE_VERSION`，并对该版本的 `SHASUMS256.txt` 校验 SHA256）。刻意不用 Electron 内嵌 Node：运行时闭包携带的是标准 Node ABI 的预编译原生 addon，而非 Electron 的。Node-API 头文件（`include/node`）与二进制同行，因为源码更新会用这个 Node 编译 addon，并从 `dirname(execPath)/../include/node` 解析头文件。
- **依赖闭包**——用 hoisted linker 对 [`deploy-root/package.json`](deploy-root/package.json) 执行 `pnpm deploy`，落在 `runtime/`。web profile 里的裸插件行通过扁平 `node_modules` 解析，`$DSH_HOME` 模块回退才能正确补齐（isolated 虚拟商店布局会破坏它）。闭包放在 `runtime/node_modules` 而非载荷根目录：electron-builder 的 extraResources 复制会硬排除源目录根部的 `node_modules`，嵌套的可以正常通过。deploy 允许未使用的 patch：生产部署会丢掉声明了 patch 的 devDependency。
- **dsh CLI**——作为闭包的一部分部署（`runtime/node_modules/@deepseek-ai/dsh`），其 `lib/` 与随附 `config/agent-presets` 随之携带，profile 模块回退的安装锚点也能自然解析。
- **前端 dist**——在部署进来的 `@deepseek-ai/dsh-web-frontend` 包内。

### 启动与就绪信号

后端以 `web --port 0 --no-open` 运行（端口由 OS 分配，无冲突；壳负责 GUI 窗口，后端不得再打开系统浏览器），并在 stdout 打印 `dsh web: http://127.0.0.1:<port>[?token=…]` 作为就绪信号；壳解析该行并加载对应 URL。分发 boot token 的后端会拒绝不带 token 的 index 请求，因此壳保留该查询参数，并在断言或加载任何内容之前先完成 token → cookie 握手。就绪失败时会报出后端最后的输出行，而不是一个光秃秃的超时。

### 浏览器沙箱回退

安装包会携带启动器包装脚本（[`scripts/dsh-desktop-launcher`](scripts/dsh-desktop-launcher)），桌面入口指向它。包装脚本正常启动应用并观察前两秒输出；若 Chromium 打印启动期 `FATAL`——在内核或 AppArmor 限制非特权用户命名空间的主机上，这就是沙箱中止的特征——它会带 `--no-sandbox --disable-gpu` 重新启动。两个参数缺一不可：同一限制也会杀死 GPU 进程，只给 `--no-sandbox` 只是把一次启动中止换成另一次。健康的启动不会被延迟。

## 开发

需要已构建的仓库（根目录 `pnpm run build:official`——载荷只接受官方档案，见下文「跟进上游」）与已安装的工作区（`pnpm install`）。

```sh
pnpm --filter @deepseek-ai/dsh-desktop-linux run build          # compile the shell (tsc → lib/)
pnpm --filter @deepseek-ai/dsh-desktop-linux run build:payload  # assemble resources/dsh (network: Node runtime download)
pnpm --filter @deepseek-ai/dsh-desktop-linux run dev            # launch Electron against the staged payload
```

`build:payload` 以无密钥冒烟收尾：用临时 `$DSH_HOME` 启动暂存后端，完成 boot token 握手，并断言返回的 index 携带 `__DSH_BOOT__` boot manifest（`window.__DSH_BOOT__` 或 `globalThis["__DSH_BOOT__"]`）——与窗口等待的就绪信号一致。

想用自定义载荷：`DSH_DESKTOP_PAYLOAD=/path/to/dsh pnpm --filter @deepseek-ai/dsh-desktop-linux run dev`。

## 打包

```sh
pnpm --filter @deepseek-ai/dsh-desktop-linux run dist   # Linux: payload + electron-builder (.deb / AppImage)
```

产物在 `desktop-linux/release/`（仅 Linux AppImage 与 `.deb`）。载荷必须在 Linux x64 上组装：原生 addon（node-pty、koffi、landlock-run 等）按平台预编译，Node 运行时下载也区分宿主。

Linux 备注：

- 沙箱行保持 fail-closed：bash 工具需要 bwrap 或 landlock launcher 可用；可通过 `$DSH_HOME/cordis.patch.yml` 覆盖。
- deb 会安装启动器包装脚本并把桌面入口指向它，因此无法初始化 Chromium 沙箱的主机仍能通过 `--no-sandbox --disable-gpu` 回退打开窗口。
- AppImage 无法在 squashfs 内设置 SUID helper；这类主机请用 `--no-sandbox` 运行。

### 从本检出组装

`build:payload` 会用与窗口完全相同的参数启动暂存载荷，因此要求 CLI 接受这些参数。本检出里的 `apps/cli` 声明了 `--no-open`、`--port 0` 与 `--host`，因此冒烟直接针对本检出刚构建出的载荷运行，不需要预置载荷。

### 品牌行（只接受官方档案）

载荷组装在 deploy 闭包落地之后、冒烟之前读根构建写下的 `.dsh-build/client-build-environment.json`：档案不是 `official` 时直接失败，报错点名 `pnpm run build:official`。官方档案下客户端自己内联产品标题（`DSH_CLIENT_TITLE`），并由 `ui-brand-official` 填侧栏品牌槽位（鲸鱼标与官方字标），载荷不再改写任何客户端包——以前那套 locale 改名与字号放大已删除，它只会把官方字标塞进按版本条尺寸预留的盒子里。

## 更新中心（版本级）

载荷本身就是一份安装好的 `@deepseek-ai/dsh` 闭包，因此更新就是安装一个更新的发布版本：壳读取 npm 镜像上该包的版本列表，与载荷记录的 `sourceRef` 做语义化版本比较。每次启动、以及运行期间每 6 小时检查一次；有更新时对每个新版本**只自动打开一次**应用内**更新中心**（记录在 `~/.dsh/desktop/offered-update.json`，不使用系统通知）。载荷是预发布版时预发布候选参与比较，稳定版载荷不会被推到预发布线上；发布源只有更旧版本、或载荷没有可比版本号时一律不提供安装，窗口改为说明该关系。菜单 **更新 → 打开更新中心**（`CmdOrCtrl+U`）可随时打开同一窗口。在窗口内可检查、安装并查看进度；确认后任务会：

1. 在暂存目录写入 `runtime/package.json`，用载荷自带的 Node 执行 `npm install --omit=dev`——先对候选镜像做健康检查，所选镜像不应答时改用其他内置镜像，
2. 校验装出的版本号与请求版本一致，
3. 复用当前载荷的 Node 运行时，组装 `payloads/<版本>`（`payload.json` 的 `sourceRef` 记录版本号），
4. 启动冒烟：起后端并断言首页带 `__DSH_BOOT__` 启动清单，
5. 原子切换 `~/.dsh/desktop/payloads/current` 指针，然后用新版本重启后端。

整个流程不下载源码、不安装工作区依赖、不构建 monorepo，因此没有构建环境可失败；本机实测一次升级约 45 秒。安装不执行包的 install 脚本（npm 11 默认拒绝未批准的脚本）：`node-pty` 的预编译包自带二进制，`spawn-helper` 的可执行位由任务补上。旧载荷目录保留到下一次成功更新；失败时 `current` 不动，暂存目录留给排查。Electron 壳本身不更新——只更新内置后端。

检查与下载走 Electron 的 `net.fetch`，因而与应用自身窗口一样解析系统代理；安装子进程继承同一条路由，代理已配置但端口不通时转直连。启动检查使用的镜像可用 `DSH_DESKTOP_NPM_REGISTRY` 指定。

要求与注意事项：

- **联网**（安装时），一次约 200MB 下载与两分钟内的磁盘写入；不需要编译器，也不需要几 GB 构建树。
- **信任**：更新会从所选镜像安装 `@deepseek-ai/dsh` 及其依赖闭包——等同于在该镜像上执行一次 `npm install`。
- 更新是**在更新中心内确认而非静默**：只有点击 **下载并安装** 后才会开始安装。
- 更新中心可在安装前选择 **npm 镜像**（npmmirror、腾讯云、华为云、官方）；任务会先对候选做健康检查，所选镜像不应答时改用其他内置镜像——日志区会写明实际使用的镜像，你的选择保持不变。

## Deploy root

[`deploy-root/package.json`](deploy-root/package.json) 是纯依赖清单，其闭包即载荷。它显式列出每个 workspace peer：因为 `pnpm deploy --prod` 会丢弃"同时是其所有者 devDependency 的 workspace peer"，缺失时 boot 会在第一个缺失处大声失败。`verify-runtime-closure`（已接入 `hygiene`）强制这条不变量：

```sh
pnpm run verify-runtime-closure -- --manifest desktop-linux/deploy-root/package.json
```

依赖变动后重新生成：

```sh
pnpm exec tsx desktop-linux/scripts/generate-deploy-root.ts
```

## 跟进上游

本 fork 保留上游的提交历史，因此跟进新版本就是一次普通合并：

```sh
git fetch origin master
git merge origin/master
pnpm install --no-frozen-lockfile
pnpm run clean
pnpm exec tsx desktop-linux/scripts/generate-deploy-root.ts
pnpm exec tsx scripts/verify-runtime-closure.ts --manifest desktop-linux/deploy-root/package.json
pnpm run build:official
```

构建必须用 `build:official` 而不是 `pnpm run build`：只有官方档案会内联产品标题（`DSH_CLIENT_TITLE`）并让 `ui-brand-official` 渲染官方侧栏品牌；普通构建会退回「DSH 本地构建」的本地构建样式。载荷组装读取根构建写下的 `.dsh-build/client-build-environment.json`，档案不是 `official` 时才做旧的字串与尺寸微调，官方档案下原样保留产物。

`pnpm run clean` 是必需步骤而非整理：上游会删除和改名包，被删包那套 gitignore 的 `lib/` 产物会留在合并结果里，随后让打包以"导出缺失"失败。依赖有变化后要重新生成 deploy root，把本包的 `version` 对齐工作区版本，并对合并触及的双语文档用 `pnpm run verify-translation-pairing --write <文件>` 重录。

## 测试

壳的用例跑在本包自己的 vitest 配置下（在仓库根跑会命中根配置的 include 白名单）：

```sh
cd desktop-linux && pnpm exec vitest run
```

覆盖载荷解析、就绪行解析、服务启动器的 spawn 参数、版本判定与安装任务、镜像预检与子进程环境（含系统代理）、品牌改写，以及更新提示的记录。`src/updater/electron-net.ts` 刻意只用按需 import 引入 `electron`，因此这些用例可以在 Electron 运行时之外运行。

## 已知限制与后续工作

- 关闭窗口即退出应用并停止后端（三平台一致）；暂无托盘/停靠常驻。
- 载荷约 300–400 MB；按平台裁剪（去掉 headless/pwsh 栈）留待后续。
- 页面内指向外部站点的链接会被同源导航围栏拦截；请用浏览器右键"在新浏览器打开"或复制链接。
- Electron 壳与内置后端的版本各自独立演进：壳的 `version` 字段并不跟随载荷里 `@deepseek-ai/dsh` 的版本。
