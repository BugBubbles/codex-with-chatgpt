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

<<<<<<< HEAD
## 沙箱保证

bootstrap 自身使用 `python -I -S` 启动，因此 workspace 或用户目录中的 Python startup/site hook 不会在隔离前执行。只有以下步骤全部成功后才开始用户代码：

- 设置 `PR_SET_NO_NEW_PRIVS`。
- Landlock ABI >= 4：workspace 和单独临时目录可读写；Python 运行时/库目录只读；文件执行被拒绝；TCP bind/connect 被拒绝。
- seccomp：阻断 socket、对其他进程发送信号、namespace/mount/内核管理接口、若干 IPC、Landlock ABI 4 尚未覆盖的元数据 syscall，以及匿名可执行文件交接。
- rlimit：限制 CPU、地址空间、单文件大小、打开 FD、core dump 和新增进程/线程。
- 清理环境变量：用户代码只得到私有 `HOME`/`TMPDIR`、固定最小 `PATH`、locale、必要 Python 标志和受限数值线程计划。OpenBLAS、BLIS、MKL、OpenMP、NumExpr 等常见线程变量会在用户 import 前自动设置。

外部系统程序不能执行；socket 创建也被 seccomp 阻断。选择 Conda 环境后，整个环境 prefix 只以**只读 runtime**形式加入 Landlock allow-list，因此其中已安装的 Python 包和 native shared library 可读取/加载，但环境目录不能写入。`.pth` 仅在沙箱已经生效后处理；不会执行 activation script，也不会执行环境中的 CLI。

只要任何沙箱步骤失败，`python_execute` 就返回 `PYTHON_SANDBOX_FAILED`，**不会降级为直接本地执行**。

### 默认资源上限

- timeout：默认 120 秒，最大 300 秒。
- 地址空间：32 GiB。
- 单文件：64 MiB。
- 打开文件描述符：128。
- 在启动时已有同 UID **task/thread 总数**基础上，额外允许约 32 个进程/线程。
- 数值计算线程数会自动读取系统逻辑线程数和 Node affinity-aware 可用并行度；默认取“可用 CPU、额外 task 预算的一半、16”三者最小值。
- core dump：0。

可由 Bridge 启动环境通过 `C2C_SANDBOX_MEMORY_BYTES`、`C2C_SANDBOX_FILE_BYTES`、`C2C_SANDBOX_OPEN_FILES`、`C2C_SANDBOX_EXTRA_PROCESSES` 在代码设定的安全范围内调整。

## 一个必须明确的剩余边界

`python_execute` 把**整个 connected workspace 当作可读写信任边界**。Landlock ABI 4 无法在允许一个目录可写的同时，再从其中减去单独的敏感子文件。因此，与 `read_file` / `python_write_file` 不同，任意 Python 可以读取或修改 workspace 中已经存在的文件；如果 workspace 本身放了 `.env`，Python 也能看到它。

因此，不希望模型生成的 Python 接触到的密钥，应放在 connected workspace 之外。这个沙箱主要隔离的是用户主目录其余部分、其他项目、网络和同 UID 的其他进程。

完整威胁模型见 [docs/security.md](docs/security.md)。

## 开发
=======
## 构建与使用
>>>>>>> dev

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
