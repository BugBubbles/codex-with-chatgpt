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

## Build & Run

```bash
git checkout dev
corepack pnpm install
corepack pnpm build
c2c setup -w <workspace-directory>
```
