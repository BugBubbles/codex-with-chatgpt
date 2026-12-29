import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startBridge, type Bridge } from "../src/bridge/server.js";
import { Workspace, WorkspaceError } from "../src/workspace/manager.js";
import { searchWorkspace } from "../src/workspace/search.js";
import { makeTmpDir, cleanup, write, makeGitRepo, isolateStateDir } from "./helpers.js";

function jsonOf<T = Record<string, unknown>>(result: { content?: unknown; structuredContent?: unknown }): T {
  const content = result.content as { type: string; text: string }[];
  const parsed = JSON.parse(content?.[0]?.text ?? "") as T;
  expect(result.structuredContent).toEqual(parsed);
  return parsed;
}

describe("multi-root Workspace config", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach(cleanup));

  it("loads string and object entries, deduplicates paths and names, and blocks nested .c2c.json", () => {
    const primary = makeTmpDir("mr-primary");
    const extraA = makeTmpDir("mr-data");
    const extraB = makeTmpDir("mr-data");
    const nested = makeTmpDir("mr-nested");
    const outside = makeTmpDir("mr-outside");
    dirs.push(primary, extraA, extraB, nested, outside);

    write(extraA, ".c2cignore", "secret-extra.txt\n");
    write(extraA, "secret-extra.txt", "do not read\n");
    write(extraA, "data.txt", "hello extraA\n");
    write(extraB, "data.txt", "hello extraB\n");
    write(nested, ".c2c.json", JSON.stringify({ additionalRoots: [outside] }));
    write(outside, "leak.txt", "nope\n");
    fs.symlinkSync(path.join(outside, "leak.txt"), path.join(extraA, "escape.txt"));

    write(
      primary,
      ".c2c.json",
      JSON.stringify({
        name: "main-ws",
        additionalRoots: [
          primary,
          { name: "shared", path: extraA },
          extraA,
          { name: "shared", path: extraB },
          path.relative(primary, nested),
          { name: 42, path: "" },
        ],
      })
    );

    const ws = new Workspace(primary);
    expect(ws.allRoots.map((r) => r.name)).toEqual(["main-ws", "shared", "shared-2", path.basename(nested)]);
    expect(ws.getRoot()).toBe(ws);
    expect(ws.getRoot("workspace")).toBe(ws);
    expect(ws.getRoot("main-ws")).toBe(ws);
    expect(ws.getRoot("shared").root).toBe(fs.realpathSync.native(extraA));
    expect(ws.getRoot("shared-2").root).toBe(fs.realpathSync.native(extraB));
    // Nested .c2c.json must not transitively mount outside
    expect(ws.getRoot(path.basename(nested)).additionalRoots).toEqual([]);

    expect(() => ws.getRoot("unknown-root")).toThrow(WorkspaceError);
    expect(() => ws.getRoot("shared").resolve("secret-extra.txt")).toThrow(/ACCESS_DENIED_SENSITIVE_FILE/);
    expect(() => ws.getRoot("shared").resolve("escape.txt")).toThrow(/outside the connected workspace/);
  });

  it("throws when a configured additional root does not exist", () => {
    const primary = makeTmpDir("mr-missing");
    dirs.push(primary);
    write(primary, ".c2c.json", JSON.stringify({ additionalRoots: [path.join(primary, "does-not-exist")] }));
    expect(() => new Workspace(primary)).toThrow(WorkspaceError);
  });

  it("searches across all roots when root and path are omitted, or restricts to one root", async () => {
    const primary = makeTmpDir("mr-search-p");
    const extra = makeTmpDir("mr-search-e");
    dirs.push(primary, extra);
    write(primary, "a.txt", "NEEDLE_TOKEN in primary\n");
    write(primary, "sub/b.txt", "NEEDLE_TOKEN in primary sub\n");
    write(extra, "c.txt", "NEEDLE_TOKEN in extra\n");
    write(extra, ".c2cignore", "hidden.txt\n");
    write(extra, "hidden.txt", "NEEDLE_TOKEN hidden\n");
    write(primary, ".c2c.json", JSON.stringify({ additionalRoots: [{ name: "extra", path: extra }] }));

    const ws = new Workspace(primary);
    const all = await searchWorkspace(ws, { query: "NEEDLE_TOKEN" });
    expect(all.matches.some((m) => !m.root && m.path === "a.txt")).toBe(true);
    expect(all.matches.some((m) => m.root === "extra" && m.path === "c.txt")).toBe(true);
    expect(all.matches.some((m) => m.path === "hidden.txt")).toBe(false);

    const onlyExtra = await searchWorkspace(ws, { query: "NEEDLE_TOKEN", root: "extra" });
    expect(onlyExtra.matches.map((m) => m.path)).toEqual(["c.txt"]);

    const scopedPrimary = await searchWorkspace(ws, { query: "NEEDLE_TOKEN", path: "sub" });
    expect(scopedPrimary.matches.map((m) => m.path)).toEqual(["sub/b.txt"]);
  });
});

describe("multi-root MCP and sandbox integration", () => {
  let primary: string;
  let extraRepo: string;
  let outside: string;
  let stateDir: string;
  let authDir: string;
  let bridge: Bridge;
  let client: Client;

  beforeAll(async () => {
    stateDir = isolateStateDir();
    primary = makeTmpDir("mr-mcp-primary");
    extraRepo = makeTmpDir("mr-mcp-extra");
    outside = makeTmpDir("mr-mcp-outside");
    authDir = makeTmpDir("mr-mcp-auth");

    makeGitRepo(primary);
    makeGitRepo(extraRepo);
    write(outside, "secret.txt", "forbidden\n");
    write(primary, "src/index.ts", "export const v = 'primary-dirty';\n");
    write(extraRepo, "src/index.ts", "export const v = 'extra-dirty';\n");
    write(extraRepo, "notes.txt", "extra-notes\n");
    write(extraRepo, ".env", "EXTRA_SECRET=nope\n");
    write(primary, ".c2c.json", JSON.stringify({ name: "proj", additionalRoots: [{ name: "extra", path: extraRepo }] }));

    bridge = await startBridge({
      workspaceRoot: primary,
      port: 0,
      persistRuntime: false,
      authStoreFile: path.join(authDir, "store.json"),
    });
    const tokens = bridge.authStore.issueTokens({
      clientId: "mr-client",
      scopes: ["workspace.read", "workspace.search", "git.read", "execution.read", "execution.write"],
    });
    client = new Client({ name: "mr-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${bridge.localBaseUrl()}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${tokens.accessToken}` } },
      })
    );
  });

  afterAll(async () => {
    await client?.close();
    await bridge?.close();
    cleanup(primary);
    cleanup(extraRepo);
    cleanup(outside);
    cleanup(authDir);
    cleanup(stateDir);
  });

  it("reports mounted roots in workspace_info without leaking host paths", async () => {
    const info = jsonOf<{
      roots: { name: string; isPrimary: boolean; alias: string; git: { isRepo: boolean; dirty: boolean } }[];
    }>(await client.callTool({ name: "workspace_info", arguments: {} }));

    expect(info.roots.map((r) => ({ name: r.name, isPrimary: r.isPrimary, alias: r.alias }))).toEqual([
      { name: "proj", isPrimary: true, alias: "workspace:/" },
      { name: "extra", isPrimary: false, alias: "extra" },
    ]);
    expect(JSON.stringify(info.roots)).not.toContain(primary);
    expect(JSON.stringify(info.roots)).not.toContain(extraRepo);
  });

  it("routes list_directory, read_file, python_write_file, git_status, and git_diff by optional root", async () => {
    const listExtra = jsonOf<{ entries: { path: string }[] }>(
      await client.callTool({ name: "list_directory", arguments: { root: "extra" } })
    );
    expect(listExtra.entries.map((e) => e.path)).toContain("notes.txt");
    expect(listExtra.entries.map((e) => e.path)).not.toContain(".env");

    const readExtra = jsonOf<{ content: string }>(
      await client.callTool({ name: "read_file", arguments: { root: "extra", path: "notes.txt" } })
    );
    expect(readExtra.content).toBe("extra-notes");

    const deniedSecret = await client.callTool({ name: "read_file", arguments: { root: "extra", path: ".env" } });
    expect(deniedSecret.isError).toBe(true);

    const statusDefault = jsonOf<{ unstaged: { path: string }[] }>(
      await client.callTool({ name: "git_status", arguments: {} })
    );
    expect(statusDefault.unstaged.map((c) => c.path)).toContain("src/index.ts");

    const statusExtra = jsonOf<{ unstaged: { path: string }[]; untracked: string[] }>(
      await client.callTool({ name: "git_status", arguments: { root: "extra" } })
    );
    expect(statusExtra.unstaged.map((c) => c.path)).toContain("src/index.ts");
    expect(statusExtra.untracked).toContain("notes.txt");

    const diffPrimary = jsonOf<{ diff: string }>(
      await client.callTool({ name: "git_diff", arguments: { mode: "unstaged", path: "src/index.ts" } })
    );
    expect(diffPrimary.diff).toContain("primary-dirty");
    expect(diffPrimary.diff).not.toContain("extra-dirty");

    const diffExtra = jsonOf<{ diff: string }>(
      await client.callTool({ name: "git_diff", arguments: { mode: "unstaged", root: "extra", path: "src/index.ts" } })
    );
    expect(diffExtra.diff).toContain("extra-dirty");
    expect(diffExtra.diff).not.toContain("primary-dirty");

    const written = jsonOf<{ path: string; created: boolean }>(
      await client.callTool({
        name: "python_write_file",
        arguments: { root: "extra", path: "script.py", content: "print('from-extra-script')\n" },
      })
    );
    expect(written.path).toBe("script.py");
    expect(written.created).toBe(true);

    const unknownRoot = await client.callTool({ name: "git_status", arguments: { root: "nope" } });
    expect(unknownRoot.isError).toBe(true);
  });

  const sandboxIt = process.platform === "linux" && process.arch === "x64" ? it : it.skip;

  sandboxIt("grants identical sandbox access to additional roots while blocking outside paths", async () => {
    const execScript = jsonOf<{ exitCode: number; output: string }>(
      await client.callTool({ name: "python_execute", arguments: { root: "extra", path: "script.py" } })
    );
    expect(execScript.exitCode).toBe(0);
    expect(execScript.output).toContain("from-extra-script");

    const execInline = jsonOf<{ exitCode: number; output: string; changedFiles: string[] }>(
      await client.callTool({
        name: "python_execute",
        arguments: {
          code: [
            "import json, os, pathlib",
            "roots = json.loads(os.environ['C2C_WORKSPACE_ROOTS'])",
            "extra = pathlib.Path(roots['extra'])",
            "print('READ', (extra / 'notes.txt').read_text().strip())",
            "(extra / 'generated.txt').write_text('written-by-sandbox\\n')",
            "try:",
            `    pathlib.Path(${JSON.stringify(path.join(outside, "secret.txt"))}).read_text()`,
            "    print('OUTSIDE_ALLOWED')",
            "except OSError as exc:",
            "    print('OUTSIDE_BLOCKED', exc.errno)",
          ].join("\n"),
        },
      })
    );
    expect(execInline.exitCode).toBe(0);
    expect(execInline.output).toContain("READ extra-notes");
    expect(execInline.output).toContain("OUTSIDE_BLOCKED");
    expect(execInline.output).not.toContain("OUTSIDE_ALLOWED");
    expect(execInline.changedFiles).toContain("extra:generated.txt");
  });
});
