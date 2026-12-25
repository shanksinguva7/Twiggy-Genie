import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// Genie reaches the commerce service only through /mcp, with the user's own bearer token:
// the same door, tools and guardrails as any external agent (PLAN decision 5).

export type McpToolInfo = { name: string; description?: string; inputSchema: Record<string, unknown> };

export type McpCallResult =
  | { ok: true; data: Record<string, any>; text: string }
  | { ok: false; error: { code: string; message: string; hint?: string; [k: string]: unknown }; text: string };

export type GenieMcp = {
  tools: () => Promise<McpToolInfo[]>;
  call: (name: string, args: Record<string, unknown>) => Promise<McpCallResult>;
  close: () => Promise<void>;
};

const CALL_TIMEOUT_MS = 20_000;

export async function openMcp(url: string, token: string): Promise<GenieMcp> {
  const client = new Client({ name: "genie", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return {
    tools: async () => (await client.listTools()).tools as McpToolInfo[],
    call: async (name, args) => {
      const r = (await client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS })) as {
        isError?: boolean;
        structuredContent?: Record<string, any>;
        content?: { type: string; text?: string }[];
      };
      const text = (r.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join(" ").trim();
      if (r.isError) {
        const s = r.structuredContent ?? {};
        return { ok: false, error: { ...s, code: String(s.code ?? "TOOL_ERROR"), message: String(s.message ?? text) }, text };
      }
      return { ok: true, data: r.structuredContent ?? {}, text };
    },
    close: () => client.close(),
  };
}
