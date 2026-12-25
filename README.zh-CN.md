# Codex with ChatGPT（`dev` 分支：Workspace + 本地 MCP 统一版）

此分支合并了 `main`（本地工作区连接）与 `local-mcp`（本地 MCP 服务独立连接）的完整功能，并在同一 Bridge 与隧道上隔离运行：

- **Workspace 插件（`/mcp`）**：读写/搜索本地工作区文件、查看 Git 状态与 diff、读取执行摘要与输出、发现 Conda 环境、在 Linux 沙箱中执行 Python。
- **独立本地 MCP 插件（`/mcp/<id>`）**：为每个本地 Streamable HTTP MCP 服务提供独立的 OAuth 插件，原样转发工具名、schema、写工具调用和图像数据。

两类插件各自拥有独立的 OAuth resource URI、scope 和一次性配对码，互不越权：

```bash
c2c setup -w <工作区目录>          # 启动 Bridge、建立隧道并输出 Workspace 与本地 MCP 地址
c2c setup -w <工作区目录> --scan   # 额外扫描本地回环端口发现新 MCP 服务
c2c pair                           # 生成 Workspace 插件（/mcp）的一次性配对码
c2c pair --server <id>             # 生成指定本地 MCP 插件（/mcp/<id>）的一次性配对码
```

## 构建与使用

```bash
git checkout dev
corepack pnpm install
corepack pnpm build
c2c setup -w <工作区目录>
```

## 本地 MCP 可选配置

未配置端点时，`c2c setup` 会扫描 `127.0.0.1` 端口 `1-65535` 的 `/mcp` 路径；后续默认复用已配置服务，新增服务时运行 `c2c setup --scan`：

- `C2C_LOCAL_MCP_ENDPOINTS`：分号或逗号分隔的 loopback URL
- `C2C_LOCAL_MCP_HOSTS`：默认 `127.0.0.1`
- `C2C_LOCAL_MCP_PORTS`：例如 `3000,5173,8000-9000`
- `C2C_LOCAL_MCP_PATHS`：默认 `/mcp`
- `C2C_LOCAL_MCP_SCAN_CONCURRENCY` / `C2C_LOCAL_MCP_CONNECT_TIMEOUT_MS` / `C2C_LOCAL_MCP_PROBE_TIMEOUT_MS` / `C2C_LOCAL_MCP_PROBE_CONCURRENCY`
- `C2C_LOCAL_MCP_SERVERS`：具名服务 JSON 数组，支持 `bearerTokenEnv` 与 `imageArtifactPathMappings`
- `C2C_LOCAL_MCP_CALL_TIMEOUT_MS`（默认 `300000`，上限 `1800000`）
- `C2C_MAINTENANCE_INTERVAL_MS`（默认 `60000`）

## 安全边界

- `/mcp` 与每个 `/mcp/<id>` 的 OAuth token 均绑定各自资源，不能跨插件调用。
- 本地 MCP 的 Bearer token 仅用于 Bridge 到本地服务，不会转发公网 OAuth token。
- 自动发现只扫描 loopback 地址；图像 artifact 仅从显式映射的本地目录读取。
- Workspace 文件访问与 Python 沙箱保持原有敏感文件隔离与 fail-closed 边界。
