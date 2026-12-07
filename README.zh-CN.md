# CliDock（简体中文）

> **[English README](./README.md)** | **简体中文** | **[更新日志](./CHANGELOG.md)** | **[客户端配置指南](./docs/CLIENTS.md)**

**零 npm 依赖的本地订阅 CLI 统一网关、交互式终端 UI（TUI）与后台守护服务 — 支持 macOS、Linux 与原生 Windows。**

CliDock 将官方未修改的 **Claude Code (`claude`)**、**OpenAI Codex (`codex`)** 和 **Google Antigravity (`agy`)** CLI 运行在严格隔离的 `0700` 沙箱目录中，并在本地 `127.0.0.1` 同时暴露 **Anthropic Messages API (`/v1/messages`)** 与 **OpenAI API (`/v1/chat/completions`, `/v1/responses`)**。

- **零污染主环境：** 绝不修改你本机的 `~/.claude`、`~/.codex`、`~/.gemini` 或系统全局 Keychain。
- **零 npm 第三方依赖：** 仅使用 Node.js `>= 22.18.0` 原生标准库（`node:*`）与原生 TypeScript。
- **实时零 Token 额度监控：** `/usage` 与 `clidock monitor` 直接读取订阅窗口余额、重置倒计时与 Token 统计。
- **智能容灾与模型别名（`v0.2.0`）：** 支持基于实时额度的跨服务商故障切换（Failover + 熔断器）、虚拟别名（`clidock/fast`, `clidock/smart`, `clidock/reasoning` 及 `gpt-4o` 重映射）、Claude 常驻热池、`tool_result` 多轮 Prompt Cache 复用，以及一键 `clidock daemon install` 后台常驻与 `clidock doctor` 诊断。

---

## 一键安装（无需 `sudo` / 管理员权限）

### macOS & Linux

```bash
curl -fsSL https://raw.githubusercontent.com/MeeXoid0/clidock/main/install.sh | bash
```

### Windows（PowerShell 5.1+ / 7+）

```powershell
irm https://raw.githubusercontent.com/MeeXoid0/clidock/main/install.ps1 | iex
```

> **代理环境支持：** 如果你使用本地代理（如 Clash / V2Ray / 企业 VPN），设置 `HTTP_PROXY` / `HTTPS_PROXY` 即可；`clidock` 启动脚本会自动开启 `NODE_USE_ENV_PROXY=1`，同时自动保留 `127.0.0.1,localhost,::1` 直连以免本地 MCP 或网关回路失败。

---

## 快速开始

```bash
# 1. 手动安装或更新底层官方 CLI 二进制（若跳过，登录时也会自动按需下载）
clidock install                       # 安装全部 3 个（或指定 clidock install agy / claude,codex）

# 2. 登录隔离订阅账号（不影响系统原有 CLI 登录）
clidock login claude
clidock login codex
clidock login agy

# 3. 启动统一网关 (:4140) 与各独立端口 (:4141..:4143)
clidock all
# 若默认端口被占用，可直接指定自定义端口：
clidock agy 5153            # 仅启动 Antigravity 在 :5153（claude / codex 同理）
clidock all 5150            # 整体平移端口段：网关 :5150，各 Provider :5151..:5153

# 4. 或者安装为系统后台服务（关闭终端不中断 Cherry Studio / Cline / Roo Code）
clidock daemon install
clidock attach [port]       # 随时接入实时 TUI 查看 /usage 与 /logs（退出不影响后台运行）

# 5. 一键诊断、自我更新与完整卸载
clidock doctor
clidock self-update
clidock daemon uninstall && clidock uninstall --purge-state  # 完整卸载（宿主机账号不受影响）
```

---

## 连接常用客户端（Cherry Studio · Cline · Roo Code · Cursor · Open WebUI）

- **统一网关地址（Base URL）：** `http://127.0.0.1:4140`（或带 `/v1` 后缀均可）
- **API Key：** 任意占位字符串（如 `clidock-local`），除非你配置了 `CLIDOCK_API_KEY`
- **模型路由前缀：** `claude/<model>`、`codex/<model>`、`agy/<model>`，或直接使用虚拟别名 `clidock/fast`、`clidock/smart`、`clidock/reasoning`
- **自定义配置（`~/.clidock/config.json`）：** 运行 `clidock config init` 生成配置模板，可在运行中输入 `/reload` 热更新故障切换链与模型别名。

详细配置截图与示例请参阅 **[`docs/CLIENTS.md`](./docs/CLIENTS.md)** 与 **[英文主文档](./README.md)**。
