import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { GoogleAuth } from "google-auth-library";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const auth = new GoogleAuth();

async function getAccessToken(): Promise<{
  token: string | null;
  error?: string;
}> {
  try {
    const client = await auth.getClient();
    const tokenResponse = await client.getAccessToken();
    return { token: tokenResponse.token ?? null };
  } catch (error: any) {
    return { token: null, error: error.message || String(error) };
  }
}

async function makeRequest(url: string): Promise<{
  request: {
    url: string;
    method: string;
    headers: Record<string, string>;
    timestamp: string;
  };
  authentication: {
    tokenAcquired: boolean;
    tokenError?: string;
  };
  response?: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    body: string;
    bodyLengthBytes: number;
    bodyTruncated: boolean;
    contentType: string | null;
    redirected: boolean;
    finalUrl: string;
  };
  timing: {
    startTime: string;
    endTime: string;
    durationMs: number;
    timedOut: boolean;
  };
  error?: {
    message: string;
    type: string;
  };
}> {
  const startTime = new Date();
  const { token, error: tokenError } = await getAccessToken();

  const requestHeaders: Record<string, string> = {};
  if (token) {
    requestHeaders["Authorization"] = `Bearer ${token}`;
  }

  const TIMEOUT_MS = 30_000;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

    const response = await fetch(url, {
      method: "GET",
      headers: requestHeaders,
      signal: controller.signal,
      redirect: "follow",
    });
    clearTimeout(timeout);

    const endTime = new Date();
    const body = await response.text();
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });

    const contentType = response.headers.get("content-type");

    return {
      request: {
        url,
        method: "GET",
        headers: requestHeaders,
        timestamp: startTime.toISOString(),
      },
      authentication: {
        tokenAcquired: !!token,
        ...(tokenError ? { tokenError } : {}),
      },
      response: {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
        body: body.length > 5000 ? body.substring(0, 5000) + "...(truncated)" : body,
        bodyLengthBytes: new TextEncoder().encode(body).length,
        bodyTruncated: body.length > 5000,
        contentType,
        redirected: response.redirected,
        finalUrl: response.url,
      },
      timing: {
        startTime: startTime.toISOString(),
        endTime: endTime.toISOString(),
        durationMs: endTime.getTime() - startTime.getTime(),
        timedOut: false,
      },
    };
  } catch (error: any) {
    const endTime = new Date();
    const isTimeout = error.name === "AbortError";

    return {
      request: {
        url,
        method: "GET",
        headers: requestHeaders,
        timestamp: startTime.toISOString(),
      },
      authentication: {
        tokenAcquired: !!token,
        ...(tokenError ? { tokenError } : {}),
      },
      timing: {
        startTime: startTime.toISOString(),
        endTime: endTime.toISOString(),
        durationMs: endTime.getTime() - startTime.getTime(),
        timedOut: isTimeout,
      },
      error: {
        message: isTimeout
          ? `Request timed out after ${TIMEOUT_MS / 1000} seconds`
          : (error.message || String(error)),
        type: isTimeout ? "TIMEOUT" : (error.code || error.name || "UNKNOWN"),
      },
    };
  }
}

// Create MCP server
const mcpServer = new McpServer({
  name: "connectivity-checker",
  version: "1.0.0",
});

// Tool 1: Check IP connectivity
mcpServer.tool(
  "check_ip",
  "Given an IP address and optional port, tries to reach it via both HTTP and HTTPS. Returns the response status, headers, body, or error for each protocol. Includes auth headers from the Cloud Run service account.",
  {
    ip: z.string().describe("The IP address to check connectivity to"),
    port: z.number().optional().describe("Optional port number (defaults to 80 for HTTP, 443 for HTTPS)"),
  },
  async ({ ip, port }) => {
    const portSuffix = port ? `:${port}` : "";
    const httpUrl = `http://${ip}${portSuffix}`;
    const httpsUrl = `https://${ip}${portSuffix}`;

    const [httpResult, httpsResult] = await Promise.all([
      makeRequest(httpUrl),
      makeRequest(httpsUrl),
    ]);

    const result = {
      http: httpResult,
      https: httpsResult,
    };

    return {
      content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    };
  }
);

// Tool 2: Check URL connectivity
mcpServer.tool(
  "check_url",
  "Given a URL, tries to hit it and returns the response status, headers, body, or error. Includes auth headers from the Cloud Run service account.",
  {
    url: z.string().describe("The full URL to check (e.g. https://example.com/path)"),
  },
  async ({ url }) => {
    const result = await makeRequest(url);

    return {
      content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    };
  }
);

// Set up Express for Streamable HTTP transport
const app = express();
app.use(express.json());

const transports: Record<string, StreamableHTTPServerTransport> = {};

app.all("/mcp", async (req, res) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (sessionId && transports[sessionId]) {
    await transports[sessionId].handleRequest(req, res, req.body);
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      transports[id] = transport;
    },
  });

  transport.onclose = () => {
    if (transport.sessionId) {
      delete transports[transport.sessionId];
    }
  };

  await mcpServer.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// Health check
app.get("/", (_req, res) => {
  res.send("MCP Connectivity Checker server is running");
});

const port = parseInt(process.env.PORT || "8080");
app.listen(port, () => {
  console.log(`MCP server running on port ${port}`);
});
