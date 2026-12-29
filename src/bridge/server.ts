import express, { type Request, type Response, type NextFunction } from "express";
import type { Server } from "node:http";
import { randomBytes } from "node:crypto";
import { Workspace } from "../workspace/manager.js";
import { AuthStore, safeEqual } from "../auth/store.js";
import { createOAuthRouter } from "../auth/oauth.js";
import { bearerAuth } from "../auth/middleware.js";
import { PairingManager } from "../pairing/manager.js";
import { createMcpServer } from "../mcp/server.js";
import { createMcpHttpHandler } from "../mcp/http.js";
import {
  LocalMcpRegistry,
  type LocalMcpDiscoveryOptions,
} from "../mcp/local-registry.js";
import { createLocalMcpHttpHandler } from "../mcp/local-http.js";
import { CloudflaredQuickTunnel } from "../tunnel/cloudflared.js";
import { CloudflaredNamedTunnel } from "../tunnel/cloudflared-named.js";
import type { TunnelProvider } from "../tunnel/provider.js";
import { namedTunnelBinding, readTunnelState } from "../tunnel/state.js";
import { Logger, nullLogger } from "../logger/index.js";
import { DEFAULT_HOST, DEFAULT_PORT } from "../config/paths.js";
import { SERVICE_NAME, VERSION } from "../version.js";
import { writeRuntimeState, clearRuntimeState, type RuntimeState } from "./runtime.js";

function tunnelForWorkspace(workspaceId: string, logger: Logger): TunnelProvider {
  const binding = namedTunnelBinding(readTunnelState(workspaceId));
  if (binding) {
    return new CloudflaredNamedTunnel({
      tunnelName: binding.tunnelName,
      hostname: binding.hostname,
      logger,
    });
  }
  return new CloudflaredQuickTunnel(logger);
}

export interface BridgeOptions {
  workspaceRoot: string;
  port?: number;
  host?: string;
  logger?: Logger;
  tunnelProvider?: TunnelProvider;
  /** Persist runtime state file (disable in tests). */
  persistRuntime?: boolean;
  authStoreFile?: string;
  pairingTtlMs?: number;
  accessTokenTtlMs?: number | null;
  /** Local Streamable HTTP MCP discovery settings. */
  localMcpDiscovery?: LocalMcpDiscoveryOptions;
  startTunnel?: boolean;
  /** Set to zero in tests or when an external supervisor owns maintenance. */
  maintenanceIntervalMs?: number;
}

export interface Bridge {
  workspace: Workspace;
  port: number;
  host: string;
  adminToken: string;
  authStore: AuthStore;
  pairing: PairingManager;
  tunnel: TunnelProvider;
  localMcp: LocalMcpRegistry;
  getPublicBaseUrl(): string | null;
  localBaseUrl(): string;
  close(): Promise<void>;
}

/** Listen on the preferred port; on EADDRINUSE fall back to an ephemeral port. */
function listen(app: express.Express, host: string, preferredPort: number): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const tryListen = (port: number, allowFallback: boolean): void => {
      const server = app.listen(port, host);
      server.once("listening", () => {
        const address = server.address();
        const actual = typeof address === "object" && address ? address.port : port;
        resolve({ server, port: actual });
      });
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE" && allowFallback) tryListen(0, false);
        else reject(error);
      });
    };
    tryListen(preferredPort, preferredPort !== 0);
  });
}

export async function startBridge(opts: BridgeOptions): Promise<Bridge> {
  const logger = opts.logger ?? nullLogger;
  const workspace = new Workspace(opts.workspaceRoot);
  const host = opts.host ?? DEFAULT_HOST;
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new Error("The bridge only binds to loopback addresses. Public exposure goes through the tunnel.");
  }

  const authStore = new AuthStore(workspace.id, {
    file: opts.authStoreFile,
    accessTokenTtlMs: opts.accessTokenTtlMs,
  });
  const pairing = new PairingManager(workspace.id, { ttlMs: opts.pairingTtlMs });
  const tunnel = opts.tunnelProvider ?? tunnelForWorkspace(workspace.id, logger);
  const localMcp = new LocalMcpRegistry({
    workspaceId: workspace.id,
    logger,
    discovery: opts.localMcpDiscovery,
  });
  await localMcp.restore();
  const adminToken = `c2c_admin_${randomBytes(24).toString("base64url")}`;

  let publicBaseUrl: string | null = null;
  let wantsTunnel = opts.startTunnel ?? false;

  const app = express();
  app.set("trust proxy", true);
  app.disable("x-powered-by");

  const getBaseUrl = (req: Request): string => {
    if (publicBaseUrl) return publicBaseUrl;
    const hostHeader = req.get("host") ?? `${host}:${port}`;
    return `${req.protocol}://${hostHeader}`;
  };
  const cleanBase = (req: Request): string => getBaseUrl(req).replace(/\/+$/, "");
  const getServerId = (req: Request): string => String(req.params.serverId ?? "");

  // ---- Health (public, minimal) -------------------------------------------

  app.get("/health", (_req, res) => {
    res.json({ service: SERVICE_NAME, version: VERSION, workspaceId: workspace.id, status: "ok" });
  });

  // ---- OAuth + discovery --------------------------------------------------

  app.use(
    createOAuthRouter({
      store: authStore,
      pairing,
      workspaceName: workspace.name,
      getBaseUrl,
      getMcpService: (serverId) => {
        const service = localMcp.getServer(serverId);
        return service ? { id: service.id, name: service.name } : undefined;
      },
      logger,
    })
  );

  // ---- Built-in Workspace MCP connector (/mcp) ----------------------------

  const jsonBody = express.json({ limit: "8mb" });
  const workspaceMcpHandler = createMcpHttpHandler(() => createMcpServer({ workspace, logger }), logger);

  app.all(
    "/mcp",
    jsonBody,
    bearerAuth({
      store: authStore,
      workspaceId: workspace.id,
      expectedResource: (req) => `${cleanBase(req)}/mcp`,
      getResourceMetadataUrl: (req) => `${cleanBase(req)}/.well-known/oauth-protected-resource/mcp`,
      requireResourceMatch: false,
      logger,
    }),
    (req: Request, res: Response) => {
      void workspaceMcpHandler(req, res);
    }
  );

  // ---- Independent Local MCP connectors (/mcp/:serverId) ------------------

  const localMcpHandler = createLocalMcpHttpHandler(localMcp, logger);

  app.all(
    "/mcp/:serverId",
    jsonBody,
    (req: Request, res: Response, next: NextFunction) => {
      if (!localMcp.getServer(getServerId(req))) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      next();
    },
    bearerAuth({
      store: authStore,
      workspaceId: workspace.id,
      expectedResource: (req) => `${cleanBase(req)}/mcp/${encodeURIComponent(getServerId(req))}`,
      getResourceMetadataUrl: (req) => `${cleanBase(req)}/.well-known/oauth-protected-resource/mcp/${encodeURIComponent(getServerId(req))}`,
      logger,
    }),
    (req: Request, res: Response) => {
      void localMcpHandler(req, res).catch((error: Error) => {
        logger.error("MCP HTTP request failed", { message: error.message });
        if (!res.headersSent) res.status(500).json({ error: "internal_error" });
        else res.end();
      });
    }
  );

  // ---- Admin API (loopback + admin token only; used by CLI/Skill) ---------

  const adminGuard = (req: Request, res: Response, next: NextFunction): void => {
    const remote = req.socket.remoteAddress ?? "";
    const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    const viaProxy = Boolean(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"]);
    const header = req.headers.authorization ?? "";
    const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    if (!isLoopback || viaProxy || !safeEqual(token, adminToken)) {
      res.status(404).end();
      return;
    }
    next();
  };

  app.post("/admin/pairing", adminGuard, (_req, res) => {
    const session = pairing.create();
    logger.info("Created workspace pairing session");
    res.json({ code: session.code, expiresAt: session.expiresAt });
  });

  app.post("/admin/pairing/:serverId", adminGuard, (req, res) => {
    const service = localMcp.getServer(getServerId(req));
    if (!service) {
      res.status(404).json({ error: "Unknown local MCP server." });
      return;
    }
    const session = pairing.create(service.id);
    logger.info("Created service-specific pairing session", { serverId: service.id });
    res.json({ code: session.code, expiresAt: session.expiresAt, serverId: service.id, serverName: service.name });
  });

  app.get("/admin/info", adminGuard, (_req, res) => {
    res.json({
      service: SERVICE_NAME,
      version: VERSION,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      workspaceRoot: workspace.root,
      roots: workspace.allRoots.map((entry) => ({
        name: entry.name,
        path: entry.workspace.root,
        isPrimary: entry.isPrimary,
      })),
      port,
      publicUrl: publicBaseUrl,
      tunnel: tunnel.status(),
      tokenCount: authStore.tokenCount(),
      pairingActive: pairing.hasActiveSession(),
      localMcp: localMcp.summary(),
      pid: process.pid,
      startedAt,
    });
  });

  app.post("/admin/local-mcp/discover", adminGuard, (req, res) => {
    localMcp
      .discover({ scan: req.query.scan === "true" })
      .then((summary) => res.json(summary))
      .catch((error: Error) => {
        logger.error("Local MCP discovery failed", { message: error.message });
        res.status(500).json({ error: "local_mcp_discovery_failed", message: error.message });
      });
  });

  app.post("/admin/local-mcp/health", adminGuard, (_req, res) => {
    void localMcp.checkHealth().then((summary) => res.json(summary)).catch((error: Error) => {
      res.status(500).json({ error: "local_mcp_health_failed", message: error.message });
    });
  });

  app.post("/admin/tunnel/start", adminGuard, (_req, res) => {
    wantsTunnel = true;
    tunnel
      .start(port)
      .then((url) => {
        publicBaseUrl = url;
        persistRuntime();
        res.json({ url });
      })
      .catch((error: Error) => {
        logger.error(`Tunnel start failed: ${error.message}`);
        res.status(500).json({ error: "tunnel_failed", message: error.message });
      });
  });

  app.post("/admin/tunnel/stop", adminGuard, (_req, res) => {
    wantsTunnel = false;
    void tunnel.stop().then(() => {
      publicBaseUrl = null;
      persistRuntime();
      res.json({ stopped: true });
    });
  });

  app.post("/admin/revoke-all", adminGuard, (_req, res) => {
    const count = authStore.revokeAll();
    pairing.invalidateAll();
    logger.info(`Revoked all tokens (${count})`);
    res.json({ revoked: count });
  });

  app.post("/admin/shutdown", adminGuard, (_req, res) => {
    res.json({ shuttingDown: true });
    setTimeout(() => {
      void shutdown().then(() => process.exit(0));
    }, 100);
  });

  const { server, port } = await listen(app, host, opts.port ?? DEFAULT_PORT);
  const startedAt = new Date().toISOString();
  logger.info(`Bridge listening on ${host}:${port} for workspace ${workspace.name} (${workspace.id})`);

  const persistRuntime = (): void => {
    if (opts.persistRuntime === false) return;
    const state: RuntimeState = {
      service: SERVICE_NAME,
      version: VERSION,
      workspaceId: workspace.id,
      workspaceRoot: workspace.root,
      pid: process.pid,
      port,
      adminToken,
      publicUrl: publicBaseUrl,
      startedAt,
    };
    writeRuntimeState(state);
  };
  persistRuntime();

  let closed = false;
  let maintaining = false;
  const maintain = async (): Promise<void> => {
    if (closed || maintaining) return;
    maintaining = true;
    try {
      await localMcp.checkHealth();
      if (wantsTunnel && !tunnel.status().running && !closed) {
        const url = await tunnel.start(port);
        if (closed || !wantsTunnel) await tunnel.stop();
        else {
          publicBaseUrl = url;
          persistRuntime();
        }
      }
    } catch (error) {
      logger.warn("Bridge maintenance failed", { message: error instanceof Error ? error.message : String(error) });
    } finally {
      maintaining = false;
    }
  };
  const configuredInterval = Number(process.env.C2C_MAINTENANCE_INTERVAL_MS ?? 60_000);
  const intervalMs = opts.maintenanceIntervalMs ?? (Number.isFinite(configuredInterval) ? Math.max(1000, configuredInterval) : 60_000);
  const maintenanceTimer = intervalMs > 0 ? setInterval(() => { void maintain(); }, intervalMs) : undefined;
  maintenanceTimer?.unref();
  if (wantsTunnel) void maintain();

  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    wantsTunnel = false;
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    await tunnel.stop().catch(() => undefined);
    await localMcp.close().catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (opts.persistRuntime !== false) clearRuntimeState(workspace.id);
    logger.info("Bridge stopped");
  };

  return {
    workspace,
    port,
    host,
    adminToken,
    authStore,
    pairing,
    tunnel,
    localMcp,
    getPublicBaseUrl: () => publicBaseUrl,
    localBaseUrl: () => `http://${host}:${port}`,
    close: shutdown,
  };
}
