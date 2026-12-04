import { describe, expect, it } from "vitest";
import {
  connectorAction,
  connectorNameFor,
  connectorNameForServer,
  DEFAULT_CONNECTOR_NAME,
  mcpUrlForServer,
  mcpUrlFromPublic,
  normalizePublicUrl,
  reclaimUserMessage,
} from "../src/config/endpoint.js";

describe("connectorAction", () => {
  it("asks to create when no previous endpoint was recorded", () => {
    expect(connectorAction(null, "https://a.trycloudflare.com/mcp")).toBe("create");
    expect(connectorAction(null, "https://a.trycloudflare.com/mcp/service-a")).toBe("create");
  });

  it("does nothing when the public URL did not change", () => {
    expect(connectorAction("https://a.trycloudflare.com/mcp", "https://a.trycloudflare.com/mcp/")).toBe("none");
    expect(connectorAction("https://a.trycloudflare.com/mcp/service-a", "https://a.trycloudflare.com/mcp/service-a/")).toBe("none");
  });

  it("asks to update when Quick Tunnel reclaimed the old URL", () => {
    expect(connectorAction("https://old.trycloudflare.com/mcp", "https://new.trycloudflare.com/mcp")).toBe("update");
    expect(connectorAction("https://old.trycloudflare.com/mcp/service-a", "https://new.trycloudflare.com/mcp/service-a")).toBe("update");
    expect(reclaimUserMessage("Codex with ChatGPT")).toContain("删除");
    expect(reclaimUserMessage("Codex with ChatGPT")).not.toContain("Reconnect");
  });

  it("does nothing when there is no new public URL", () => {
    expect(connectorAction("https://a.trycloudflare.com/mcp", null)).toBe("none");
    expect(connectorAction("https://a.trycloudflare.com/mcp/service-a", null)).toBe("none");
  });
});

describe("connectorNameFor", () => {
  it("keeps a stored name for the same workspace", () => {
    expect(
      connectorNameFor({
        workspaceName: "EchoMind",
        workspaceId: "abc123abc123",
        previousName: "Codex with ChatGPT",
        hadEndpointBefore: true,
      })
    ).toBe(DEFAULT_CONNECTOR_NAME);
  });

  it("keeps the legacy title when this workspace was used before the name field existed", () => {
    expect(
      connectorNameFor({
        workspaceName: "EchoMind",
        workspaceId: "abc123abc123",
        hadEndpointBefore: true,
      })
    ).toBe(DEFAULT_CONNECTOR_NAME);
  });

  it("gives a new workspace its own connector title", () => {
    expect(
      connectorNameFor({
        workspaceName: "Landing",
        workspaceId: "def456def456",
        hadEndpointBefore: false,
      })
    ).toBe("Codex with ChatGPT · Landing");
  });
});

describe("server and workspace connector URLs", () => {
  it("builds workspace /mcp URL and per-service /mcp/<id> URLs", () => {
    expect(mcpUrlFromPublic("https://A.trycloudflare.com/")).toBe("https://a.trycloudflare.com/mcp");
    expect(mcpUrlFromPublic("https://a.trycloudflare.com/mcp")).toBe("https://a.trycloudflare.com/mcp");
    expect(connectorNameForServer("local-service")).toBe("local-service");
    expect(mcpUrlForServer("https://A.trycloudflare.com/", "local-service")).toBe(
      "https://a.trycloudflare.com/mcp/local-service"
    );
    expect(mcpUrlForServer("https://A.trycloudflare.com/base/", "MyService")).toBe(
      "https://a.trycloudflare.com/base/mcp/MyService"
    );
  });

  it("normalizes host and trailing slash without lowercasing the service path", () => {
    expect(normalizePublicUrl("https://A.trycloudflare.com/mcp/MyService/")).toBe(
      "https://a.trycloudflare.com/mcp/MyService"
    );
  });
});
