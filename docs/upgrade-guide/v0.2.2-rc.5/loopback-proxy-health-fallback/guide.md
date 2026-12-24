---
kind: upgrade-guide
description: "A loopback HTTP proxy that stops accepting connections no longer takes the harness offline; requests go direct until the proxy returns."
---

# A stopped loopback proxy falls back to a direct connection

English | [中文](guide.zh.md)

## Change

When `HTTP_PROXY` or `HTTPS_PROXY` names a loopback address, DSH now probes that port every 10 seconds. While the port refuses connections, outbound requests connect directly; when the proxy accepts connections again, routing returns to it without restarting DSH. Previously every request failed while the proxy was down.

Remote proxies are not probed. An unreachable corporate gateway still fails the request, so a deployment that relies on a remote proxy sees no change.

## Migration

1. To accept the new default, change nothing. Confirm: stop the local proxy application, send a model request, and see it succeed; start the proxy again and see the next request routed through it.
2. To restore the previous behavior, pass `health: { enabled: false }` to `installProxyFromEnvironment`, or have every launcher that owns the process stop passing the option once the fallback is unwanted.
