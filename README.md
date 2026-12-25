# Codex with ChatGPT (`dev` — Unified Workspace + Local MCP Bridge)

This branch unifies the workspace connector (`main`) and independent local MCP connectors (`local-mcp`) on one bridge:

- **Workspace connector (`/mcp`)**: connects ChatGPT to a local workspace for reading/searching files, git status/diff, execution summaries, Conda environment discovery, workspace text file writing, and sandboxed Linux Python execution.
- **Independent local MCP connectors (`/mcp/<id>`)**: discovers or loads configured local Streamable HTTP MCP servers and exposes one isolated OAuth connector per server, preserving original tool names, schemas, write tools, and image blocks.

Each connector has its own OAuth resource URI, scopes, and independent one-time pairing code:

```bash
c2c setup -w <workspace-directory>          # workspace + local MCP setup
c2c setup -w <workspace-directory> --scan   # also scan loopback ports for new MCP servers
c2c pair                                    # one-time pairing code for /mcp (workspace)
c2c pair --server <id>                      # one-time pairing code for /mcp/<id> (local MCP)
```

Tokens issued for `/mcp` cannot access `/mcp/<id>`, and tokens issued for one `/mcp/<id>` cannot access `/mcp` or any other `/mcp/<other-id>`.

## Local MCP Discovery Environment Variables

When no endpoints have been configured, setup discovers local servers by scanning `127.0.0.1`, ports `1-65535`, and path `/mcp`. Subsequent setup runs reuse configured connections; pass `--scan` to look for additional services.

- `C2C_LOCAL_MCP_ENDPOINTS`
- `C2C_LOCAL_MCP_HOSTS`
- `C2C_LOCAL_MCP_PORTS`
- `C2C_LOCAL_MCP_PATHS`
- `C2C_LOCAL_MCP_SCAN_CONCURRENCY`
- `C2C_LOCAL_MCP_CONNECT_TIMEOUT_MS`
- `C2C_LOCAL_MCP_PROBE_TIMEOUT_MS`
- `C2C_LOCAL_MCP_PROBE_CONCURRENCY`
- `C2C_LOCAL_MCP_SERVERS`
- `C2C_LOCAL_MCP_CALL_TIMEOUT_MS` (default `300000`; max `1800000`)
- `C2C_MAINTENANCE_INTERVAL_MS` (default `60000`)

<<<<<<< HEAD
External program execution is blocked by the Landlock execute policy. Network socket creation is blocked by seccomp in addition to Landlock's TCP restrictions. When a Conda environment is selected, its entire prefix is added as a **read-only** runtime root, allowing its installed Python packages and native shared libraries to load while preventing environment/package writes. Environment `.pth` files are processed only after the sandbox is active; activation scripts and environment binaries are never executed.

If any sandbox step is unavailable or fails, `python_execute` returns `PYTHON_SANDBOX_FAILED`; it never silently falls back to unsandboxed execution.

### Default limits

- Tool timeout: 120 seconds, maximum 300 seconds.
- Address space: 32 GiB.
- Per-file size: 64 MiB.
- Open file descriptors: 128.
- Additional processes/threads under the bridge user's UID: approximately 32 above the current UID **task/thread** count observed at sandbox setup.
- Numeric-library worker threads are auto-sized from the host logical CPU count and Node's affinity-aware available parallelism. The default compute pool is the minimum of available CPUs, half of the extra task budget, and 16 threads.
- Core dump size: 0.

Bridge operators can adjust bounded defaults with `C2C_SANDBOX_MEMORY_BYTES`, `C2C_SANDBOX_FILE_BYTES`, `C2C_SANDBOX_OPEN_FILES`, and `C2C_SANDBOX_EXTRA_PROCESSES`.

## Important residual boundary

The **workspace itself is the writable trust boundary** for `python_execute`. Unlike `read_file` and `python_write_file`, arbitrary Python execution cannot selectively subtract sensitive children from a writable directory with Landlock ABI 4. Therefore Python code can read or modify files that already exist inside the connected workspace, including a workspace-local `.env` if one is present.

Keep secrets that must never be visible to model-authored Python outside the connected workspace. The sandbox is intended to prevent access to the rest of the user's home directory, unrelated projects, network endpoints and peer processes.

See [docs/security.md](docs/security.md) for the complete threat model and residual risks.

## Development
=======
## Build & Run
>>>>>>> dev

```bash
git checkout dev
corepack pnpm install
corepack pnpm build
c2c setup -w <workspace-directory>
```
