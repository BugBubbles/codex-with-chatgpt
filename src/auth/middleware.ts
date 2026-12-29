import type { NextFunction, Request, Response } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { AuthStore } from "./store.js";
import type { Logger } from "../logger/index.js";

export interface BearerAuthDeps {
  store: AuthStore;
  workspaceId: string;
  expectedResource: (req: Request) => string;
  getResourceMetadataUrl: (req: Request) => string;
  /** When false (workspace `/mcp`), tokens issued without a resource URI remain accepted. */
  requireResourceMatch?: boolean;
  logger: Logger;
}

/**
 * Bearer-token guard for `/mcp` and `/mcp/:serverId`.
 * - missing/invalid/expired token -> 401 (+ WWW-Authenticate with resource metadata)
 * - wrong workspace or wrong MCP resource -> 403
 */
export function bearerAuth(deps: BearerAuthDeps) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const challenge = (error: string, description: string): string =>
      `Bearer realm="c2c", error="${error}", error_description="${description}", ` +
      `resource_metadata="${deps.getResourceMetadataUrl(req)}"`;

    const header = req.headers.authorization;
    if (!header || !header.toLowerCase().startsWith("bearer ")) {
      res
        .status(401)
        .set("WWW-Authenticate", challenge("invalid_token", "Missing bearer token"))
        .json({ error: "unauthorized", error_description: "Authentication required" });
      return;
    }
    const token = header.slice(7).trim();
    const verdict = deps.store.verifyAccessToken(token);
    if (!verdict.ok) {
      deps.logger.warn(`Rejected MCP request: token ${verdict.reason}`);
      res
        .status(401)
        .set("WWW-Authenticate", challenge("invalid_token", `Token ${verdict.reason}`))
        .json({ error: "unauthorized", error_description: `Token ${verdict.reason}` });
      return;
    }
    if (verdict.record.workspaceId !== deps.workspaceId) {
      deps.logger.warn("Rejected MCP request: token bound to a different workspace");
      res.status(403).json({
        error: "forbidden",
        error_description: "This token is not authorized for the connected workspace",
      });
      return;
    }
    const mismatch = verdict.record.resource !== deps.expectedResource(req);
    if (mismatch && (deps.requireResourceMatch !== false || Boolean(verdict.record.resource))) {
      deps.logger.warn("Rejected MCP request: token bound to a different MCP resource");
      res.status(403).json({
        error: "forbidden",
        error_description: "This token is not authorized for this MCP service",
      });
      return;
    }
    const authInfo: AuthInfo = {
      token,
      clientId: verdict.record.clientId,
      scopes: verdict.record.scopes,
      ...(verdict.record.expiresAt === null
        ? {}
        : { expiresAt: Math.floor(verdict.record.expiresAt / 1000) }),
    };
    (req as Request & { auth?: AuthInfo }).auth = authInfo;
    next();
  };
}
