---
kind: upgrade-guide
description: "停止接受连接的 loopback HTTP 代理不再让 harness 断网；请求改走直连，直到代理恢复。"
---

# 停止的 loopback 代理回退到直连

[English](guide.md) | 中文

## 变更

当 `HTTP_PROXY` 或 `HTTPS_PROXY` 指定 loopback 地址时，DSH 现在每 10 秒探测一次该端口。端口拒绝连接期间，出站请求走直连；代理重新接受连接后，路由自动回到它，无需重启 DSH。此前代理退出期间所有请求都会失败。

远程代理不会被探测。不可达的公司网关仍然让请求失败，因此依赖远程代理的部署看不到变化。

## 迁移

1. 要接受新的默认行为，无需改动。确认方式：停止本地代理软件，发送一次模型请求并看到成功；重新启动代理，再看到下一次请求经由它发出。
2. 要恢复原有行为，向 `installProxyFromEnvironment` 传入 `health: { enabled: false }`，或让拥有该进程的启动器停止传入该选项。
