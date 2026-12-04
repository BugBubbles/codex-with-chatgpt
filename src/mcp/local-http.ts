import type { Request, Response } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { Logger } from "../logger/index.js";
import { VERSION } from "../version.js";
import { LocalMcpUnavailableError, type LocalMcpRegistry } from "./local-registry.js";

interface RpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function rpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

export function createLocalMcpHttpHandler(registry: LocalMcpRegistry, logger: Logger) {
  // Shared across HTTP requests for this bridge, keyed by service + OAuth token + request id.
  const requests = new Map<string, AbortController>();

  const handleMessage = async (
    serverId: string,
    serverName: string,
    message: RpcRequest,
    owner: string,
    signal: AbortSignal,
    sendProgress?: (notification: Record<string, unknown>) => void,
  ): Promise<Record<string, unknown> | null> => {
    const id = message.id;
    if (typeof message.method !== "string") return rpcError(id, -32600, "Invalid JSON-RPC request.");
    if (message.method === "notifications/initialized") return null;
    if (message.method === "notifications/cancelled") {
      const params = isRecord(message.params) ? message.params : {};
      requests.get(`${owner}:${JSON.stringify(params.requestId)}`)?.abort(new Error("Remote client cancelled the request."));
      return null;
    }
    if (message.method === "initialize") {
      const params = isRecord(message.params) ? message.params : {};
      const protocolVersion = typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18";
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName, version: VERSION },
        instructions: `Tools are provided by the configured local MCP server ${serverName}.`,
      });
    }
    if (message.method === "ping") return rpcResult(id, {});
    if (message.method === "tools/list") {
      try {
        return rpcResult(id, { tools: await registry.listTools(serverId) });
      } catch (error) {
        logger.warn("Local MCP tools/list failed", {
          serverId,
          message: error instanceof Error ? error.message : String(error),
        });
        return rpcError(
          id,
          error instanceof LocalMcpUnavailableError ? -32002 : -32010,
          error instanceof Error ? error.message : "Local MCP tools/list failed."
        );
      }
    }
    if (message.method === "tools/call") {
      const params = isRecord(message.params) ? message.params : null;
      const name = params && typeof params.name === "string" ? params.name : null;
      if (!name) return rpcError(id, -32602, "tools/call requires a tool name.");
      const args = params && isRecord(params.arguments) ? params.arguments : undefined;
      const key = `${owner}:${JSON.stringify(id)}`;
      if (requests.has(key)) return rpcError(id, -32600, "Duplicate in-flight request id.");
      const controller = new AbortController();
      requests.set(key, controller);
      const progressToken = params && isRecord(params._meta) ? params._meta.progressToken : undefined;
      try {
        return rpcResult(id, await registry.callTool(serverId, name, args, {
          signal: AbortSignal.any([signal, controller.signal]),
          ...(sendProgress && (typeof progressToken === "string" || typeof progressToken === "number") ? {
            onprogress: (progress) => sendProgress({
              jsonrpc: "2.0", method: "notifications/progress", params: { ...progress, progressToken },
            }),
          } : {}),
        }));
      } catch (error) {
        logger.warn("Local MCP tool call failed", {
          serverId,
          name,
          message: error instanceof Error ? error.message : String(error),
        });
        return rpcError(
          id,
          error instanceof LocalMcpUnavailableError ? -32002 : -32010,
          error instanceof Error ? error.message : "Local MCP tool call failed."
        );
      } finally {
        requests.delete(key);
      }
    }
    return rpcError(id, -32601, `Method not available through the tools-only local MCP bridge: ${message.method}`);
  };

  return async (req: Request, res: Response): Promise<void> => {
    const serverId = String(req.params.serverId ?? "");
    const server = registry.getServer(serverId);
    if (!server) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    if (req.method !== "POST") {
      res.set("Allow", "POST");
      res.status(405).json(rpcError(null, -32000, "Method not allowed. Use POST."));
      return;
    }
    const auth = (req as Request & { auth?: AuthInfo }).auth;
    if (!auth?.scopes.includes("mcp.tools")) {
      res.status(403).json(rpcError(null, -32001, "The mcp.tools scope is required."));
      return;
    }
    const messages = Array.isArray(req.body) ? req.body : [req.body];
    if (messages.length === 0 || messages.some((message) => !isRecord(message))) {
      res.status(400).json(rpcError(null, -32600, "Invalid JSON-RPC request."));
      return;
    }
    const controller = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) controller.abort(new Error("Remote HTTP connection closed."));
    };
    res.on("close", onClose);
    const streaming = (req.get("accept") ?? "").includes("text/event-stream")
      && messages.some((message) => message.method === "tools/call" && message.id !== undefined);
    const send = (message: Record<string, unknown>): void => {
      if (!res.destroyed) res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
    };
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    if (streaming) {
      res.status(200).set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
      res.flushHeaders();
      heartbeat = setInterval(() => { if (!res.destroyed) res.write(": keepalive\n\n"); }, 15_000);
      heartbeat.unref();
    }
    try {
      const responses: Record<string, unknown>[] = [];
      const owner = `${serverId}:${auth.token}`;
      for (const raw of messages) {
        const response = await handleMessage(serverId, server.name, raw as RpcRequest, owner, controller.signal, streaming ? send : undefined);
        if (response) {
          if (streaming) send(response);
          else responses.push(response);
        }
      }
      if (res.destroyed) return;
      if (streaming) res.end();
      else if (responses.length === 0) res.status(202).end();
      else {
        const unavailable = responses.some((response) => isRecord(response.error) && response.error.code === -32002);
        res.status(unavailable ? 503 : 200).type("application/json").send(JSON.stringify(Array.isArray(req.body) ? responses : responses[0]));
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      res.off("close", onClose);
    }
  };
}
