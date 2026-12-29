# Architecture — local MCP connectors

```text
ChatGPT connector A                       ChatGPT connector B
        |                                          |
        | /mcp/<service-id>                       | /mcp/<service-id>
        +--------------------+---------------------+
                             |
                   shared OAuth + tunnel
                             |
                    C2C local MCP Bridge
                    |-- OAuth resource metadata per service
                    |-- token audience per service
                    |-- one-time pairing code per service
                    |-- tools/list and tools/call proxy
                       |                       |
               local MCP server A       local MCP server B
```

## Principles

- One connected local MCP server maps to one ChatGPT connector URL.
- The bridge does not aggregate tool lists. Each resource forwards only the named server's original tool definitions and calls.
- A server's configured `name` becomes its connector ID. Unnamed servers receive a stable ID derived from their loopback endpoint.
- The same tunnel can serve multiple connectors through separate `/mcp/<id>` paths.
- OAuth tokens and one-time pairing codes are bound to one MCP service. A token issued for one path cannot call another path.
- The upstream service controls its tool schemas and behavior. The bridge forwards read and write tools without maintaining a separate fixed tool list.
- Existing image blocks pass through. Configured image artifact path mappings are resolved locally and returned as standard MCP image blocks.

## Request flow

1. Setup discovers local Streamable HTTP MCP services and reads each service's full paginated `tools/list` result for status.
2. Setup prints one connector URL per service.
3. The client discovers service-specific protected-resource metadata and the shared OAuth authorization server.
4. The user creates a one-time code for the selected service with `c2c pair --server <id>`.
5. OAuth authorization binds the token to the selected `/mcp/<id>` resource.
6. Each `tools/list` request fetches the selected service's current tool definitions. `tools/call` forwards the original tool name and arguments to that service.

## Security boundaries

- Local endpoints must use loopback HTTP. Discovery cannot target arbitrary internal or public hosts.
- A local service's Bearer token is read from an environment variable and used only for its upstream connection.
- The public OAuth token is never forwarded to an upstream service.
- Admin endpoints are loopback-only and require the bridge's admin token.
- The old combined `/mcp` resource is not mounted.

## Components

| Module | Responsibility |
| --- | --- |
| `bridge/` | Express assembly, loopback listener, OAuth/MCP/tunnel/admin wiring |
| `mcp/` | Read/status tools plus scoped Python write/execute surface |
| `workspace/` | Path containment, sensitive-file policy, search and git views |
| `workspace/text-file.ts` | Bounded sparse line indexes and byte-limited text pagination |
| `execution/conda-environments.ts` | Read-only Conda discovery and opaque environment ids |
| `execution/python-runner.ts` | Parent-side interpreter selection, process lifecycle, status handshake, timeout, cleanup and records |
| `execution/python-sandbox-script.ts` | Strict unprivileged Linux sandbox bootstrap |
| `execution/output.ts` | Sanitized execution output store |
| `execution/records.ts` | Execution metadata history |
| `auth/` | OAuth, workspace-bound tokens and scopes |
| `tunnel/` | Cloudflare public transport |

Text pagination builds an exact line count once per file version, then reads from sparse byte offsets. The in-memory cache holds at most 16 indexes with at most 32,768 offsets each; device/inode, size, mtime and ctime changes invalidate an index. Reads are bounded to the observed file size and retry once if the file changes. A line exceeding the response byte limit returns `FILE_TOO_LARGE`. Directory pagination counts all visible entries but fetches file sizes only for the returned page, with at most 16 concurrent requests.

Git commands and hardware probes run asynchronously. Paginated Git patches share a cache bounded to eight snapshots and 64 MiB, expire after 30 seconds, and are checked against the current Git inventory and filesystem metadata before reuse. Conda discovery caches its inventory for up to five seconds, invalidates it when discovery inputs or scanned directories change, and revalidates the selected prefix/interpreter on execution. Package metadata is invalidated by metadata-directory and Python-record changes. GPU probes coalesce concurrent requests and cache readings for five seconds (30 seconds when no GPU is found); CPU topology is cached for 60 seconds, while load, memory and storage are sampled for each request. Execution history reads backwards in 16 KiB blocks until enough valid records are found.

## Why not Bubblewrap here?

Bubblewrap normally depends on user-namespace/UID-map behavior that can be disabled by site policy even when `unprivileged_userns_clone` appears enabled. This branch instead uses Landlock and seccomp directly, both applied by the unprivileged child itself, so it does not require administrator installation or subordinate UID/GID mappings.

## Root instructions file

`workspace_info` text response (`agentsMd`) reports only the connected root AGENTS.md. It is readable project guidance and cannot override user instructions or permissions. File writes reject the protected path and its canonical aliases. Python bootstrapping forks a trusted filesystem supervisor before installing the worker sandbox: the supervisor mediates opens and namespace mutations, protects the root instructions file and its aliases, and rejects AGENTS.md reads outside the workspace even in otherwise readable runtime directories. Ordinary file operations use pinned kernel path resolution; alias resolution is only performed when necessary to avoid repeated NFS metadata walks. The supervisor validates notification ids, transfers approved descriptors atomically, bounds receive waits, and cleans up its execution descendants on completion.

The direct `python_write_file` path also uses pinned directory descriptors on Linux, refuses symlinks introduced during traversal, and exclusively creates its temporary output before renaming it. The `agentsMd` hint is included as a separate text block in the `workspace_info` response; its existing JSON text, structured output and schema stay unchanged for existing connectors.
