import https from "node:https";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

import ky, {
  HTTPError,
  NetworkError,
  type KyInstance,
  type Options as KyOptions,
} from "ky";

import { currentAnalyticsContext } from "../analytics.js";
import { isJsonObject, isJsonString, type JsonValue } from "../json.js";
import { runtimeSetting } from "../runtime-config.js";
import { MCP_VERSION } from "../version.js";
import type { McpContextBody } from "./mcp-context.js";

export function getBaseUrl(): string {
  return runtimeSetting("LUNE_API_BASE_URL").replace(/\/$/, "");
}

/** Default per-call timeout, for the light read tools (search / fetch / list). */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Per-call timeout for the heavy orchestration tools (`gather_evidence`,
 * `verify_claims`, `extract_from_papers`, `search_papers_many`). Each fans out
 * multiple server-side LLM and retrieval calls, so a call legitimately runs
 * past the 30s default. `gather_evidence` also self-bounds wall-clock on the
 * API side, returning partial results before this backstop.
 */
export const HEAVY_TOOL_TIMEOUT_MS = 120_000;

const RELAY_KEEP_ALIVE_MS = 60_000;

// Only non-billable idempotent GET routes may retry after an ambiguous gateway
// status or mid-flight socket drop; billable GETs retry only pre-admission errors.
const NON_BILLABLE_GET_PATHS = new Set(["/api/v1/account/mcp-context"]);

const PRE_ADMISSION_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

let cachedAgent: https.Agent | null = null;

function destroyIdleSocket(this: Socket): void {
  this.destroy();
}

function keepAliveHttpsAgent(): https.Agent {
  if (cachedAgent) return cachedAgent;

  const agent = new https.Agent({
    keepAlive: true,
    maxSockets: Infinity,
    maxFreeSockets: 256,
    scheduling: "lifo",
  });

  // Close idle sockets well before upstream ALB idle expiry without leaking listeners on reuse.
  agent.on("free", (socket) => {
    socket.removeListener("timeout", destroyIdleSocket);
    socket.setTimeout(RELAY_KEEP_ALIVE_MS, destroyIdleSocket);
  });

  cachedAgent = agent;

  return agent;
}

/**
 * True only when the configured upstream uses HTTPS with an explicit TLS
 * servername and relay secret together, keeping relay credentials off public paths.
 */
export function relayHopConfigured(): boolean {
  const secret = process.env.LUNE_RELAY_AUTH_SECRET?.trim() || "";
  const servername = process.env.LUNE_API_TLS_SERVERNAME?.trim() || "";

  return (
    secret.length > 0 &&
    servername.length > 0 &&
    getBaseUrl().startsWith("https://")
  );
}

function isAbortFailure(err: Error, signal?: AbortSignal | null): boolean {
  return Boolean(signal?.aborted) || err.name === "AbortError";
}

function toResponseHeaders(incoming: IncomingMessage): Headers {
  const responseHeaders = new Headers();

  for (const [name, raw] of Object.entries(incoming.headers)) {
    if (raw === undefined) continue;

    if (Array.isArray(raw)) {
      for (const item of raw) responseHeaders.append(name, item);
    } else {
      responseHeaders.set(name, raw);
    }
  }

  return responseHeaders;
}

function makeHttpsServernameFetch(
  servername: string,
): (input: Request, init?: RequestInit) => Promise<Response> {
  const agent = keepAliveHttpsAgent();

  return async (input: Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};

    input.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }

    // Override Host and disable compression on the configured TLS servername hop
    // so SNI verification, Host validation, and low-CPU payload transfer align.
    headers.host = servername;
    headers["accept-encoding"] = "identity";

    const method = input.method.toUpperCase();

    const body =
      method === "GET" || method === "HEAD"
        ? undefined
        : Buffer.from(await input.arrayBuffer());

    if (body !== undefined && body.byteLength > 0) {
      headers["content-length"] = String(body.byteLength);
    }

    const signal = init?.signal ?? input.signal;

    return await new Promise<Response>((resolve, reject) => {
      const fail = (err: Error): void => {
        if (isAbortFailure(err, signal)) {
          reject(err);

          return;
        }

        // Normalize transport failures so ky wraps them into NetworkError.
        reject(new TypeError("fetch failed", { cause: err }));
      };

      const req = https.request(
        input.url,
        {
          agent,
          method,
          headers,
          servername,
          signal: signal ?? undefined,
        },
        (incoming) => {
          const status = incoming.statusCode ?? 502;
          const responseHeaders = toResponseHeaders(incoming);
          const nullBody = status === 204 || status === 205 || status === 304;
          const chunks: Buffer[] = [];

          incoming.on("data", (chunk: Buffer) => {
            if (!nullBody) chunks.push(chunk);
          });
          incoming.on("error", fail);
          incoming.on("aborted", () => {
            fail(new Error("upstream response aborted"));
          });
          incoming.on("end", () => {
            let payload: ArrayBuffer | null = null;

            if (!nullBody) {
              const combined = Buffer.concat(chunks);

              const slice = combined.buffer.slice(
                combined.byteOffset,
                combined.byteOffset + combined.byteLength,
              );

              payload = slice;
            }

            resolve(
              new Response(payload, {
                status,
                headers: responseHeaders,
              }),
            );
          });
        },
      );

      req.on("socket", (socket) => {
        socket.removeListener("timeout", destroyIdleSocket);
        socket.setTimeout(0);
      });
      req.on("error", fail);

      if (body !== undefined && body.byteLength > 0) {
        req.end(body);
      } else {
        req.end();
      }
    });
  };
}

interface CodedError extends Error {
  readonly code?: JsonValue;
}

function errorCodeOf(error: Error, depth = 0): string | undefined {
  if (depth >= 4) return undefined;
  const coded: CodedError = error;

  if (isJsonString(coded.code)) return coded.code;

  if (error instanceof AggregateError) {
    for (const inner of error.errors) {
      if (inner instanceof Error) {
        const found = errorCodeOf(inner, depth + 1);

        if (found) return found;
      }
    }
  }

  return error.cause instanceof Error
    ? errorCodeOf(error.cause, depth + 1)
    : undefined;
}

function isNonBillableGet(url: string): boolean {
  try {
    return NON_BILLABLE_GET_PATHS.has(new URL(url).pathname);
  } catch {
    return false;
  }
}

function shouldRetryRequest(error: Error): boolean | undefined {
  if (error instanceof HTTPError) {
    if (isNonBillableGet(error.request.url)) return undefined;

    // Never auto-retry ambiguous 5xx on billable GETs where metering may have
    // already admitted the request.
    return false;
  }

  if (error instanceof NetworkError) {
    if (isNonBillableGet(error.request.url)) return undefined;
    const code = errorCodeOf(error);

    return code !== undefined && PRE_ADMISSION_NETWORK_CODES.has(code);
  }

  return undefined;
}

function parseRelayContextHeader(raw: string | null): McpContextBody | null {
  if (!raw) return null;

  try {
    // SAFETY: JSON.parse returns valid JSON data matching JsonValue.
    const parsed = JSON.parse(raw) as JsonValue;

    if (!isJsonObject(parsed)) return null;

    // SAFETY: every consumer narrows each optional McpContextBody field defensively.
    return parsed as McpContextBody;
  } catch {
    return null;
  }
}

/**
 * Construct a ky instance bound to the given Bearer token. Each tool call
 * receives a fresh client (via the `makeClient` factory passed to the server)
 * so token rotation mid-session is handled automatically by the transport
 * layer updating the closure.
 */
export function makeClient(token: string): KyInstance {
  const relaySecret = process.env.LUNE_RELAY_AUTH_SECRET?.trim() || "";
  const tlsServername = process.env.LUNE_API_TLS_SERVERNAME?.trim() || "";
  const relayActive = relayHopConfigured();

  const headers = relayActive
    ? {
        Authorization: `Bearer ${token}`,
        "User-Agent": `lune-mcp/${MCP_VERSION}`,
        Accept: "application/json",
        "X-Lune-Relay-Auth": relaySecret,
      }
    : {
        Authorization: `Bearer ${token}`,
        "User-Agent": `lune-mcp/${MCP_VERSION}`,
        Accept: "application/json",
      };

  const baseFetch =
    tlsServername && getBaseUrl().startsWith("https://")
      ? makeHttpsServernameFetch(tlsServername)
      : (input: Request, init?: RequestInit) => globalThis.fetch(input, init);

  const options: KyOptions = {
    // ky 2.0 renamed `prefixUrl` -> `prefix`.
    prefix: `${getBaseUrl()}/api/v1/`,
    headers,
    timeout: DEFAULT_TIMEOUT_MS,
    fetch: async (input: Request, init?: RequestInit) => {
      const startedAt = Date.now();

      try {
        return await baseFetch(input, init);
      } finally {
        const ctx = currentAnalyticsContext();

        if (ctx) {
          ctx.apiMs = (ctx.apiMs ?? 0) + Math.max(0, Date.now() - startedAt);
        }
      }
    },
    retry: {
      limit: 2,
      methods: ["get"],
      statusCodes: [502, 503, 504],
      backoffLimit: 2000,
      shouldRetry: ({ error }) => shouldRetryRequest(error),
    },
    hooks: {
      beforeRequest: [
        ({ request }) => {
          const ctx = currentAnalyticsContext();

          if (relayActive && ctx?.forwardedFor) {
            request.headers.set("X-Lune-Forwarded-For", ctx.forwardedFor);
          }

          if (relayActive && ctx?.requestRelayContext) {
            request.headers.set("X-Lune-Mcp-Context-Request", "1");
          }
        },
      ],
      afterResponse: [
        ({ response }) => {
          const ctx = currentAnalyticsContext();

          if (!ctx) return;

          const timing = response.headers.get("server-timing");

          if (timing) ctx.serverTiming = timing;

          if (relayActive && ctx.requestRelayContext) {
            const parsed = parseRelayContextHeader(
              response.headers.get("x-lune-mcp-context"),
            );

            if (parsed) ctx.hydrateFromMcpContext?.(parsed);
          }

          if (ctx.singleDispatchOAuth && response.status === 401) {
            ctx.upstreamUnauthorized = true;
          }
        },
      ],
    },
  };

  return ky.create(options);
}
