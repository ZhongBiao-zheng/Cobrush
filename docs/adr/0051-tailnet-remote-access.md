---
status: accepted
---

# Tailscale 远程访问

2026-12-08 确认：本人的其他设备（手机、平板、另一台电脑）加入同一个 Tailscale 网络（tailnet）后，可以用浏览器打开本机完整工坊，权限与本机页面相同。曾考虑把 tailnet 设备算作局域网协作（ADR-0045）的访客，但访客只能进共享画布，不能用自己的工坊，最终没有采用。

设置 → 通用 → 远程访问的开关默认关闭，状态存 `.config/tailnet-access.json`（`{"enabled": bool}`）。打开后，主服务在自己的事件循环里加一个监听器，只绑本机的 Tailscale IPv4（`100.64.0.0/10` 内的地址；通过 UDP connect `100.100.100.100` 由路由表取出口地址，不发包），端口与主服务相同，跑同一个 app。回环监听、launchd / 启动器命令都不变，不绑 `0.0.0.0`，局域网和公网连不上。开关即时生效，不需要重启服务；每 30 秒按设置重新对齐一次，Tailscale 晚于工坊启动或地址变化时自动补上。

请求边界照旧执行，只是把 tailnet 地址当作本机地址：

- 连接的服务端地址和对端地址都必须在 `100.64.0.0/10`；其他组合仍返回 `NON_LOOPBACK_DENIED`。
- Host 只认监听地址本身（`100.x.y.z:端口`）或同端口的 MagicDNS 名（`*.ts.net:端口`，全小写）。其他 Host 返回 `421 HOST_DENIED`；`localhost` 跳转只对回环生效。
- Origin 必须与本次使用的 Host 完全一致；Fetch Metadata、代理头拒绝、上传前拒绝、本地会话 cookie（按 Origin 绑定）、编辑租约与路由权限都不变。
- 写入 Agent 连接配置的地址仍是 `http://127.0.0.1:端口`，MCP 适配器只连回环。

`http://100.x` 与 `http://*.ts.net` 不是安全上下文，由此带来两处调整：

- 浏览器不发 Fetch Metadata。tailnet 连接上缺 `Sec-Fetch-Site` 时按同源处理（建立本地会话、带 cookie 访问私有接口）；带了这个头就照常校验。建立会话仍须 Origin 与 Host 一致，写请求仍须带 Origin，会话 cookie 是 `SameSite=Strict`，跨站请求带不上。回环连接仍要求 Fetch Metadata。
- 浏览器不提供 `crypto.randomUUID` 与 `crypto.subtle`。前端入口第一个导入的 `lib/secureContext.ts` 用 `getRandomValues` 补齐 `randomUUID`；SHA-256 统一走 `lib/sha256.ts`，没有 `subtle` 时用纯 JS 实现。剪贴板写入仍不可用，复制会提示失败。曾考虑用 Tailscale 的 HTTPS 证书提供安全上下文，因为需要在 tailnet 后台开启证书（域名进入公开的证书透明日志）并维护续期，2026-12-08 没有采用。

信任前提是 tailnet 里只有本人的设备：任何能连上 tailnet 地址的设备都能拿到完整工坊。HTTP 不加密，传输安全依赖 Tailscale（WireGuard）。`*.ts.net` 按后缀放行，不核对是不是本机的 MagicDNS 名；攻击者需要让受害设备把自己的 ts.net 名解析到本机 tailnet 地址，且请求只能来自 tailnet 内，这一风险接受。
