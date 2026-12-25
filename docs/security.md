# Security model — per-service MCP connectors

## Trust boundaries

1. The public bridge accepts OAuth access tokens bound to its workspace.
2. Each token also carries exactly one MCP resource URI, such as `/mcp/llm-for-zotero`.
3. A service route accepts only a token whose resource matches that route.
4. Each one-time pairing code is bound to one service ID and is consumed on use.
5. Upstream local MCP services are trusted to implement their own tool permissions, including write or destructive operations.

New access and refresh tokens have no time-based expiry. They remain usable
for the exact service resource until the token is revoked, `c2c unpair` runs,
or the service URL changes. This keeps authorization from expiring while a
temporary tunnel URL remains stable; it also means a long-lived token should
be revoked when access is no longer wanted.

## Local upstream connections

- Configured endpoints must use HTTP on loopback and cannot include credentials in the URL.
- Automatic discovery scans only loopback hosts.
- A configured `bearerTokenEnv` stores the environment variable name, not the token. The upstream token is attached only to that server's local MCP connection.
- The OAuth token used between ChatGPT and the Bridge is not forwarded upstream.
- Each public connector exposes only `initialize`, `ping`, `tools/list`, `tools/call`, and required notifications for its selected service.
- Resources and prompts are not proxied.

## Images and writes

Tool definitions and write annotations come from the upstream MCP server. Calls are sent only to that service and their results are returned through the same connector. Existing image blocks pass through. Artifact files are read only from explicitly mapped local directories, with path containment and size checks.

## Tunnel and admin surface

The Bridge listens on loopback. The shared Cloudflare tunnel forwards service-specific MCP paths and the OAuth endpoints. Admin routes require a random token and reject requests that arrived through a proxy.

<<<<<<< HEAD
Allowed paths:

- Connected workspace: read/write/create/remove/rename/truncate; **no execute**, device-node creation or Unix-socket creation rights.
- One per-execution private temp directory under the workspace: same rights as the workspace and removed by the parent after execution.
- Python stdlib/site-package/runtime library roots: read-only.
- When selected by an opaque id returned from `conda_environments`, the complete Conda environment prefix is read-only. The bridge rejects Conda prefixes that overlap the writable workspace.
- Selected public runtime data: system library/share paths, CA certificates, `/etc/ld.so.cache`, `/etc/localtime`, and random/null devices as needed.

No execute permission is granted by Landlock, so `subprocess`, `os.system`, shell execution and arbitrary external binaries fail even though the Python process itself may call fork/clone within its resource limit.

Symlinks do not escape the policy because Landlock checks the resolved object hierarchy.

### Workspace-local sensitive files

This is the principal residual filesystem caveat. Landlock is an allow-list LSM and ABI 4 cannot express “allow this directory read/write except these children.” Once the workspace directory is writable, `python_execute` can access files inside it even when the MCP read/write tools classify those paths as sensitive.

Therefore:

- `read_file` and `python_write_file` still block configured sensitive paths.
- `python_execute` can read/write workspace-local secrets such as `.env`.
- Secrets that must never reach model-authored Python should live outside the connected workspace.

## Network and IPC

Landlock handles TCP `bind` and `connect` with no allow rules.

seccomp additionally returns `EPERM` for socket creation and related socket syscalls, covering TCP, UDP, Unix sockets, netlink and raw sockets. The filter also blocks System V IPC, POSIX message queues, inotify/fanotify setup, peer-process signalling, pidfd control operations, ptrace/process-vm access, namespace/mount APIs, BPF/perf/userfaultfd/io_uring and selected kernel-management syscalls.

The bridge process itself retains network access; only the executed Python child is restricted.

## Process isolation

`PR_SET_NO_NEW_PRIVS=1` is mandatory before Landlock/seccomp enforcement.

seccomp blocks:

- `kill`/queued-signal APIs targeting peer processes.
- `setsid` and `setpgid`, preventing children from detaching from the process group used by timeout cleanup.
- `ptrace`, `process_vm_*`, pidfd signalling/FD extraction, scheduler/priority mutation APIs.
- namespace and mount-management APIs.

The parent still kills the detached process group on wall-clock timeout.

## Environment

The bootstrap receives only PATH/locale plus internal sandbox configuration. Before user code runs, the environment is replaced with:

- `HOME`, `TMPDIR`, `TMP`, `TEMP` -> private per-execution directory.
- `PATH=/usr/bin:/bin`.
- locale variables when present.
- `PYTHONUNBUFFERED=1`, `PYTHONDONTWRITEBYTECODE=1`, `PYTHONNOUSERSITE=1`.
- `C2C_PYTHON_EXEC=1`.

Tokens, SSH agent sockets, cloud credentials, proxy credentials and arbitrary bridge environment variables are not inherited. For a selected Conda environment, the sanitized child receives only `CONDA_PREFIX`, `CONDA_DEFAULT_ENV`, and `CONDA_SHLVL` as compatibility hints; the prefix remains read-only and `PATH` is still `/usr/bin:/bin`.

## Conda environments

`conda_environments` is intentionally read-only. Discovery uses filesystem metadata (`conda-meta`, the user's Conda registry file, known roots, and optional operator-provided `C2C_CONDA_ROOTS`) and executable presence. It does **not** run `conda`, `mamba`, activation hooks, or environment binaries.

`python_execute(environment=<id>)` accepts only an exact opaque id from the current discovery result. Arbitrary interpreter paths and environment names are not accepted. The selected environment's Python is launched directly with `-I -S`; before user code runs, the bootstrap verifies that the actual `sys.executable` resides inside the selected prefix and adds that prefix to Landlock with read-only rights.

This permits imports from the selected environment, including native shared libraries. Environment `.pth` processing occurs only after Landlock/seccomp are active. Conda activation scripts are not executed, and external process execution remains blocked, so environment binaries, `conda`, `mamba`, and `pip` CLI cannot be launched from model-authored Python. Network access also remains blocked.

The kernel-enforced read-only prefix is the primary guarantee against package/environment modification. The MCP surface does not expose environment creation, deletion, package installation, package removal, or arbitrary interpreter selection.

## Resource limits

Defaults are deliberately finite:

| Resource | Default |
| --- | ---: |
| Wall-clock tool timeout | 120 s |
| Maximum requested timeout | 300 s |
| CPU rlimit | timeout + 1 s soft / +2 s hard |
| Address space | 32 GiB |
| Per-file size | 64 MiB |
| Open file descriptors | 128 |
| Additional UID tasks/threads | ~32 above the current UID task count |
| Numeric worker threads | min(affinity-aware available CPUs, half the extra task budget, 16) |
| Core dump | 0 |

Bounded operator overrides:

- `C2C_SANDBOX_MEMORY_BYTES`: 256 MiB–32 GiB.
- `C2C_SANDBOX_FILE_BYTES`: 8–512 MiB.
- `C2C_SANDBOX_OPEN_FILES`: 32–1024.
- `C2C_SANDBOX_EXTRA_PROCESSES`: 0–128.

The bridge obtains both the host logical CPU count and Node's affinity-aware available parallelism for every execution. It publishes `systemLogical`, `available`, and `compute` in the sandbox attestation and sets `OPENBLAS_NUM_THREADS`, `GOTO_NUM_THREADS`, `OMP_NUM_THREADS`, `OMP_THREAD_LIMIT`, `MKL_NUM_THREADS`, `VECLIB_MAXIMUM_THREADS`, `BLIS_NUM_THREADS`, `NUMEXPR_NUM_THREADS`, and `NUMEXPR_MAX_THREADS` to the computed value before user imports. The compute value is capped at 16 and also at half of the configured extra task budget, leaving room for runtime/helper threads.

`RLIMIT_NPROC` is based on the current UID's real Linux task count by summing `/proc/<pid>/task`, rather than merely counting process leaders. This matches Linux's task-oriented enforcement more closely and avoids prematurely exhausting the limit on machines that already have multithreaded processes.

These are per-process/kernel limits, not a cgroup quota. They reduce but do not completely eliminate denial-of-service risk; in particular, many small files can consume aggregate disk space inside the workspace.

## Fail-closed behavior

The sandbox requires Linux x86_64 and Landlock ABI 4+. If the platform, Landlock ruleset, `restrict_self`, `no_new_privs`, seccomp filter, or status channel cannot be established, the bootstrap exits before user code runs and the MCP tool reports `PYTHON_SANDBOX_FAILED`.

There is no configuration switch that silently falls back to the old host-permission execution model on this branch.

## Output and records

stdout/stderr still pass through the existing execution-output sanitizer. Known tokens and home paths are redacted, private-key-shaped output is withheld, and stored output is truncated. Execution records capture id, exit state, output id, and only git-visible workspace paths whose status/filesystem fingerprint changed between the start and end of that execution. Pre-existing dirty files that remain untouched are not attributed to the execution.

## Residual risks

This sandbox materially reduces authority but is not equivalent to a VM or separately administered OS account:

- User code has full read/write authority inside the connected workspace.
- Aggregate disk usage is not cgroup/filesystem-quota controlled.
- Linux kernel or interpreter vulnerabilities remain possible.
- The read-only Python runtime allow-list may expose public system library/package data; a selected Conda environment deliberately exposes all files under that environment prefix for reading.
- Forked Python code inherits the same sandbox and may run until the process/CPU/wall limits terminate it.
- A dedicated VM/container/user account is still stronger for hostile multi-tenant code.
=======
The former aggregate `/mcp` resource is not available. The separate service paths are the only public MCP resources.
>>>>>>> dev
