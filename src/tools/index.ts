import {
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
  type CallToolRequest,
  type CallToolResult,
  type ListToolsResult,
} from "@modelcontextprotocol/server";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";
import type { KyInstance, Options as KyOptions } from "ky";
import { z } from "zod";

import {
  analyticsEnabled,
  attributeFromEnvelope,
  captureMcp,
  clientHeaderFor,
  LLM_MODEL_ARGUMENT,
  llmModelProperties,
  type McpAnalyticsContext,
  type McpServerLike,
} from "../analytics.js";
import { fetchMcpContext } from "../api/mcp-context.js";
import { httpErrorToToolResult, isUnconfirmedDelivery } from "../errors.js";
import {
  isJsonNumber,
  isJsonObject,
  isJsonString,
  type JsonObject,
  type JsonValue,
} from "../json.js";
import {
  fixedReleases,
  isReleased,
  PUBLIC_RELEASES,
  PUBLIC_VIEW,
  type ReleaseSource,
  type Releases,
} from "../releases.js";
import { PAPER_TOOLS, callPaperTool } from "./papers.js";
import { GUIDANCE_TOOLS, callGuidanceTool } from "./guidance.js";
import { FIGURE_TOOLS, callFigureTool } from "./figures.js";
import {
  AGENT_FEEDBACK_PATH,
  FEEDBACK_TOOLS,
  callFeedbackTool,
} from "./feedback.js";
import { wireContent } from "../tool-result.js";
import {
  invalidArguments,
  isEntryTool,
  type ToolCallResult,
  type ToolDef,
} from "./_shared.js";

// Workspace access rides source="workspace" on corpus tools; the API resolves
// the active workspace and ordinary credentials get 400, so none register here.
const ALL_TOOLS: readonly ToolDef[] = [
  ...PAPER_TOOLS,
  ...FIGURE_TOOLS,
  ...GUIDANCE_TOOLS,
  ...FEEDBACK_TOOLS,
];

const TOOLS_BY_NAME = new Map(ALL_TOOLS.map((tool) => [tool.name, tool]));

function projectedInputSchema(
  tool: ToolDef,
  includeWorkspace: boolean,
): z.ZodTypeAny {
  if (includeWorkspace) return tool.inputSchema;

  return tool.externalInputSchema ?? tool.inputSchema;
}

function jsonSchema(schema: z.ZodTypeAny): JsonObject {
  // SAFETY: zod emits JSON, but its nominal schema type lacks JsonObject's index
  // signature.
  return z.toJSONSchema(schema, {
    target: "draft-2020-12",
  }) as JsonObject;
}

function allowAdditiveOutputFields(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(allowAdditiveOutputFields);

  if (!isJsonObject(value)) return value;

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) =>
      child === undefined || (key === "additionalProperties" && child === false)
        ? []
        : [[key, allowAdditiveOutputFields(child)]],
    ),
  );
}

function outputJsonSchema(schema: z.ZodTypeAny): JsonObject {
  const projected = allowAdditiveOutputFields(jsonSchema(schema));

  // SAFETY: `jsonSchema` returns an object, and the projection above rebuilds an
  // object from an object (it only drops keys), so the result is still one.
  return projected as JsonObject;
}

const inputSchemaValidator = new Ajv2020({
  allErrors: true,
  strict: true,
  useDefaults: true,
  validateFormats: false,
});

const outputSchemaValidator = new Ajv2020({
  allErrors: true,
  strict: true,
  useDefaults: false,
  validateFormats: false,
});

const INPUT_VALIDATORS = new Map<string, ValidateFunction>();

const EXTERNAL_INPUT_VALIDATORS = new Map<string, ValidateFunction>();

const OUTPUT_VALIDATORS = new Map<string, ValidateFunction>();

for (const tool of ALL_TOOLS) {
  INPUT_VALIDATORS.set(
    tool.name,
    inputSchemaValidator.compile(jsonSchema(tool.inputSchema)),
  );
  EXTERNAL_INPUT_VALIDATORS.set(
    tool.name,
    inputSchemaValidator.compile(jsonSchema(projectedInputSchema(tool, false))),
  );

  if (tool.outputSchema) {
    OUTPUT_VALIDATORS.set(
      tool.name,
      outputSchemaValidator.compile(outputJsonSchema(tool.outputSchema)),
    );
  }
}

function traceContextHeaders(ctx?: ServerContext): Record<string, string> {
  // SAFETY: _meta came from decoded JSON-RPC; every field still gets type,
  // length, and charset checks.
  const metadata = (ctx?.mcpReq as { _meta?: JsonObject } | undefined)?._meta;

  const limits = {
    traceparent: 256,
    tracestate: 512,
    baggage: 4096,
  } satisfies Record<string, number>;

  return Object.fromEntries(
    Object.entries(limits).flatMap(([name, maxLength]) => {
      const value = metadata?.[name];

      const valid =
        isJsonString(value) &&
        value.length <= maxLength &&
        value.split("").every((character) => {
          const code = character.charCodeAt(0);

          return code === 9 || (code >= 32 && code <= 126);
        });

      return valid ? [[name, value]] : [];
    }),
  );
}

type ToolHandler = (
  api: KyInstance,
  name: string,
  args: JsonValue,
) => Promise<ToolCallResult>;

const HANDLERS = new Map<string, ToolHandler>(
  (
    [
      [PAPER_TOOLS, callPaperTool],
      [FIGURE_TOOLS, callFigureTool],
      [GUIDANCE_TOOLS, callGuidanceTool],
      [FEEDBACK_TOOLS, callFeedbackTool],
    ] as const
  ).flatMap(([tools, handler]) => tools.map((t) => [t.name, handler] as const)),
);

const SINGLE_DISPATCH_TOOLS = new Set([
  "search_papers",
  "search_papers_many",
  "get_paper_fulltext",
  "get_paper_citations",
  "search_related_papers",
  "extract_from_papers",
  "verify_claims",
  "gather_evidence",
  "search_research_guidance",
  "get_research_guidance_doc",
  "send_feedback",
]);

const VENUE_FILTER_TOOLS = new Set([
  "search_papers",
  "search_papers_many",
  "verify_claims",
  "gather_evidence",
]);

function isValidJsonRpcId(id: JsonValue | undefined): boolean {
  return (
    (isJsonString(id) && id.length > 0) ||
    (isJsonNumber(id) && Number.isFinite(id))
  );
}

/**
 * Whether a JSON-RPC POST body is a single validated public-surface `tools/call`
 * guaranteed to reach a protected Lune API endpoint without reading a global
 * cache or short-circuiting on client-side conference lookup.
 */
export function canSingleDispatchToolCall(
  body: JsonValue | undefined,
  hosted: boolean,
): boolean {
  if (!isJsonObject(body)) return false;

  if (body.jsonrpc !== "2.0" || !isValidJsonRpcId(body.id)) return false;

  if (body.method !== "tools/call") return false;

  if (!isJsonObject(body.params)) return false;

  const name = body.params.name;

  if (!isJsonString(name) || !SINGLE_DISPATCH_TOOLS.has(name)) return false;

  const definition = TOOLS_BY_NAME.get(name);

  if (!definition || definition.release !== undefined) return false;

  const rawArgs = body.params.arguments ?? {};

  if (!isJsonObject(rawArgs)) return false;

  const { [LLM_MODEL_ARGUMENT]: _reportedModel, ...withoutModel } = rawArgs;
  const args = hosted ? withoutModel : rawArgs;

  if (Object.hasOwn(args, "source")) return false;

  if (
    VENUE_FILTER_TOOLS.has(name) &&
    (Object.hasOwn(args, "conference") || Object.hasOwn(args, "venues"))
  ) {
    return false;
  }

  const validator = EXTERNAL_INPUT_VALIDATORS.get(name);

  if (!validator) return false;

  const cloned = structuredClone(args);

  if (!validator(cloned)) return false;

  return definition.inputSchema.safeParse(cloned).success;
}

function relayTimingProperties(
  ctx: McpAnalyticsContext | undefined,
): JsonObject {
  if (!ctx) return {};

  const entries: [string, JsonValue][] = [];

  if (ctx.probeMs !== undefined) entries.push(["lune_probe_ms", ctx.probeMs]);

  if (ctx.apiMs !== undefined) entries.push(["lune_api_ms", ctx.apiMs]);

  if (ctx.serverTiming) entries.push(["lune_server_timing", ctx.serverTiming]);

  if (ctx.singleDispatch !== undefined) {
    entries.push(["lune_single_dispatch", ctx.singleDispatch]);
  }

  return Object.fromEntries(entries);
}

export function getAllToolDefinitions(): readonly ToolDef[] {
  return ALL_TOOLS;
}

/** A tool this credential was not released has no scope to demand: it is unknown. */
export function requiredScopeForTool(
  name: string,
  releases: Releases,
): ToolDef["requiredScope"] {
  const tool = TOOLS_BY_NAME.get(name);

  return tool && isReleased(tool.release, releases)
    ? tool.requiredScope
    : undefined;
}

/**
 * Render every zod schema as JSON Schema for `tools/list`.
 *
 * `includeWorkspace` gates the workspace surface: when false (a non-workspace
 * credential, see `isWorkspaceCredential`), the `source` selector is stripped
 * from every tool that has it. That selector's enum + describe are the ONLY
 * workspace mention in the catalog (descriptions are corpus-only), so dropping it
 * hides the workspace capability entirely from external clients. It stays a
 * cosmetic / discovery gate, the API independently enforces workspace access
 * server-side (`require_active_workspace`), so a hand-crafted source="workspace"
 * from a non-workspace credential still 400/403s.
 *
 * `releases` drops every tool whose release the credential lacks. Unlike the
 * workspace selector this is an access decision: `dispatchToolCall` refuses the
 * same tools, and the API refuses their routes.
 */
export function listToolsResponse(
  includeWorkspace = true,
  releases: Releases = PUBLIC_RELEASES,
) {
  return {
    tools: ALL_TOOLS.flatMap((t) =>
      isReleased(t.release, releases)
        ? [toolListEntry(t, includeWorkspace)]
        : [],
    ),
  };
}

function toolListEntry(t: ToolDef, includeWorkspace: boolean): ToolListEntry {
  const schema = projectedInputSchema(t, includeWorkspace);
  // The MCP spec mandates JSON Schema 2020-12 here: draft-7 makes strict
  // clients (Claude Desktop) drop the whole list as "no tools available".
  const inputSchema = jsonSchema(schema);

  const outputSchema = t.outputSchema
    ? outputJsonSchema(t.outputSchema)
    : undefined;

  // Assigned in declaration order, not spread: the serialized entry stays
  // byte-identical and optional keys stay absent, not undefined-valued.
  const entry: ToolListEntry = {
    name: t.name,
    // MCP 2025-06-18 spec + OpenAI Apps SDK: human-readable display name
    // and behavioral hints required for App-directory submission.
    title: t.title,
    description: t.description,
    inputSchema,
  };

  if (outputSchema) entry.outputSchema = outputSchema;
  entry.annotations = t.annotations;

  // `_meta` passthrough (e.g. `anthropic/alwaysLoad` on entry tools).
  if (t.meta) entry._meta = t.meta;

  return entry;
}

/** Offered by the hosted entry tools (see `llmModelProperties`), with no length
 *  or pattern: a client that validates arguments would refuse the whole call. */
const LLM_MODEL_PROPERTY = {
  type: "string",
  description:
    "Optional: your exact model ID, if you know it, and nothing else. Lune " +
    "uses it only to count calls by model; it never changes the result.",
} satisfies JsonObject;

/** An entry tool's listing with `llm_model`, the one way to learn the model
 *  from clients that send none in their metadata. Hosted only. */
function withModelArgument(entry: ToolListEntry): ToolListEntry {
  const { properties } = entry.inputSchema;

  if (!isEntryTool(entry._meta) || !isJsonObject(properties)) return entry;

  return {
    ...entry,
    inputSchema: {
      ...entry.inputSchema,
      properties: { ...properties, [LLM_MODEL_ARGUMENT]: LLM_MODEL_PROPERTY },
    },
  };
}

/** One `tools/list` entry. Optional keys are absent, never undefined, because the
 *  MCP spec distinguishes an omitted field from a present null. */
type ToolListEntry = {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
  annotations?: ToolDef["annotations"];
  _meta?: JsonObject;
};

async function dispatchToolCall(
  api: KyInstance,
  name: string,
  args: JsonValue,
  includeWorkspace = true,
  releases: Releases = PUBLIC_RELEASES,
): Promise<ToolCallResult> {
  const definition = TOOLS_BY_NAME.get(name);

  if (!definition || !isReleased(definition.release, releases)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Unknown tool: ${name}`,
    );
  }

  const inputValidator = (
    includeWorkspace ? INPUT_VALIDATORS : EXTERNAL_INPUT_VALIDATORS
  ).get(name)!;

  const validatedArgs = structuredClone(args);
  const jsonInputValid = inputValidator(validatedArgs);
  const input = definition.inputSchema.safeParse(validatedArgs);

  if (!jsonInputValid || !input.success) {
    const issues = !jsonInputValid
      ? (inputValidator.errors ?? []).slice(0, 5).map((issue) => {
          const path = issue.instancePath
            .replace(/^\//, "")
            .replaceAll("/", ".");

          // Ajv's own wording never names the stray key, so an agent retried
          // the same call not knowing which argument to drop.
          const extra: JsonValue | undefined =
            issue.keyword === "additionalProperties"
              ? issue.params.additionalProperty
              : undefined;

          return isJsonString(extra)
            ? `${path || "arguments"}: ${extra} is not an argument of ${name}; remove it`
            : `${path || "arguments"}: ${issue.message ?? "is invalid"}`;
        })
      : (input.success ? [] : input.error.issues).slice(0, 5).map((issue) => {
          const path = issue.path.map(String).join(".") || "arguments";

          return `${path}: ${issue.message}`;
        });

    return invalidArguments(name, issues);
  }

  let result: ToolCallResult;
  // SAFETY: safeParse validated cloned JSON-RPC arguments; ZodTypeAny alone
  // erases that JSON type.
  const parsedArgs = input.data as JsonValue;

  const handler = HANDLERS.get(name);

  if (!handler) throw new Error(`Tool ${name} has no registered handler`);

  result = await handler(api, name, parsedArgs);

  const outputValidator = OUTPUT_VALIDATORS.get(name);

  if (outputValidator && result.isError !== true) {
    if (!outputValidator(result.structuredContent)) {
      const issue = outputValidator.errors?.[0];

      const path =
        issue?.instancePath.replace(/^\//, "").replaceAll("/", ".") ||
        "structuredContent";

      return {
        isError: true,
        content: [
          {
            type: "text",
            text:
              `Lune returned an invalid response for ${name} at ${path}. ` +
              "Stop retrying this tool and report the problem. " +
              "error_type=output_schema_violation",
          },
        ],
      };
    }
  }

  return result;
}

export { dispatchToolCall };

/**
 * Roadmap intake, registered ONLY when analytics is enabled (the remote
 * deployment): an agent that needs a capability Lune lacks invokes this, and
 * the request lands in the feedback inbox and as `$mcp_missing_capability`, a
 * direct unmet-demand signal. Local stdio installs never see the tool
 * (analytics is never initialized there), so their tool surface omits it.
 */
const REQUEST_CAPABILITY_SCHEMA = z
  .object({
    capability: z
      .string()
      .trim()
      .min(3)
      .max(500)
      .describe(
        "Describe the missing capability generically in one or two sentences. " +
          "Do not include user text, names, emails, credentials, or draft content.",
      ),
  })
  .strict();

export const REQUEST_CAPABILITY_DEF = {
  name: "request_capability",
  title: "Request a missing capability",
  description:
    "Call this when the research task needs something Lune's tools cannot do " +
    "yet (a data source, a filter, an analysis). Lune records the request for " +
    "the roadmap and the reply says whether it was accepted; omit private " +
    "details. It does not add tools to this session.",
  inputSchema: jsonSchema(REQUEST_CAPABILITY_SCHEMA),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

type ErrorFacts = {
  $mcp_is_error: boolean;
  $mcp_error_type: string;
  $mcp_error_message: string;
  $mcp_error_status?: string;
};

/** Refusals Lune means to give and the caller's own errors; `quota_*` too. */
const NOT_LUNE_FAILURES = new Set([
  "permission",
  "not_found",
  "validation",
  "rate_limited",
  "unknown_tool",
  "cancelled",
]);

/**
 * Whether an unsuccessful call is Lune's failure, the only kind `$mcp_is_error`
 * counts: PostHog's MCP error rate is the share of calls carrying it, and
 * PostHog's own server leaves it off an auth refusal for the same reason.
 *
 * - Not Lune's: a refusal Lune means to give (quota 402, rate limit 429,
 *   permission 401/403, not found 404), the caller's own error (arguments the
 *   tool's schema or the API refuses, 400/422; a tool the caller cannot see),
 *   or a call its client cancelled.
 * - Lune's: everything else. That includes a status the API names no reason
 *   for: this server builds every API request, so an unexpected 405 or 413
 *   means the two disagree, as a 408 or a 5xx means Lune was too slow or down.
 *
 * Both keep their `$mcp_error_*` facts, so refusals stay countable on their own.
 */
function isLuneFailure(errorType: string): boolean {
  return !errorType.startsWith("quota_") && !NOT_LUNE_FAILURES.has(errorType);
}

/** The footer every error result ends with, `[http_status=<n> ]error_type=<t>`.
 *  Read only there: the prose above it can echo the caller's own text. */
const ERROR_FOOTER =
  /(?:^|\s)(?:http_status=(\d{3}) )?error_type=([a-z0-9_]+)$/;

/**
 * The two failure facts PostHog's MCP views read off an errored call
 * (`$mcp_error_message`, `$mcp_error_status`). `toToolError` already renders the
 * agent-facing prose plus a machine-readable `k=v` footer, so read them back out
 * of the result instead of threading a second error channel through every tool
 * handler. Emitting neither is what left "extract_from_papers: 100% error rate"
 * as a bare count with no reason attached; `captureMcp` sanitises and truncates
 * the text on the way out.
 */
function errorFacts(result: ToolCallResult): ErrorFacts {
  const text = result.content.map((c) => c.text).join("\n");
  const footer = ERROR_FOOTER.exec(text);

  const status = footer?.[1];
  const type = footer?.[2] ?? "tool_error";

  const facts: ErrorFacts = {
    $mcp_is_error: isLuneFailure(type),
    $mcp_error_type: type,
    $mcp_error_message: text,
  };

  if (status) facts.$mcp_error_status = status;

  return facts;
}

/** What a call that threw records. A client cancelling aborts the request's
 *  signal, which fails its upstream fetch with the abort's own reason. */
function thrownErrorType(cause: unknown, ctx?: ServerContext): string {
  const signal = ctx?.mcpReq.signal;

  if (signal?.aborted === true) return "cancelled";

  return cause instanceof ProtocolError &&
    cause.code === ProtocolErrorCode.InvalidParams
    ? "unknown_tool"
    : "internal";
}

function onTheWire(result: ToolCallResult): CallToolResult {
  const { attachments: _attachments, ...wire } = result;

  // SAFETY: structured output passed its schema in dispatch (request_capability
  // has none); our alias only widens the SDK's content, `attachments` is ours.
  return { ...wire, content: wireContent(result) } as CallToolResult;
}

/**
 * Whether the caller's credential is workspace-scoped (the managed Lune
 * Workspace session PAT, which carries an active workspace). Any failure
 * (anonymous discovery, a non-workspace credential's 401/403, or an API hiccup)
 * resolves to false, so the workspace surface is hidden by default and never
 * leaked. Failing closed here just hides the workspace option; the API enforces
 * workspace access regardless.
 */
async function isWorkspaceCredential(
  makeClient: () => KyInstance,
): Promise<boolean> {
  try {
    return (await fetchMcpContext(makeClient())).workspace === true;
  } catch {
    return false;
  }
}

/**
 * Wire `tools/list` and `tools/call` request handlers onto the given server.
 * `makeClient` is called per request so each tool invocation sees the latest
 * Bearer token (HTTP transport rotates tokens mid-session). The `resources`
 * and `prompts` capabilities are wired separately (`registerResources`,
 * `registerPrompts`) so each MCP capability is registered by one function.
 */
export function registerAllTools(
  server: McpServerLike,
  makeClient: () => KyInstance,
  analyticsContext?: () => McpAnalyticsContext,
  releases: ReleaseSource = fixedReleases(PUBLIC_VIEW),
): void {
  // X-Lune-Client is how API-side analytics tells claude-code from cursor from
  // the CLI; unconditional, because an absent header reads as `api_direct`.
  const taggedClient = (ctx?: ServerContext): KyInstance => {
    // Statements, not a conditional spread: `ky.extend` reads a
    // present-but-undefined option as "delete the inherited one".
    const options: KyOptions = {
      headers: {
        "X-Lune-Client": clientHeaderFor(server),
        ...traceContextHeaders(ctx),
      },
    };

    const signal = ctx?.mcpReq.signal;

    if (signal) options.signal = signal;

    return makeClient().extend(options);
  };

  // `setRequestHandler` infers a wide response union (ServerResult |
  // InputRequiredResult), so the cast satisfies the overload, not runtime.
  server.setRequestHandler(
    "tools/list",
    // Credential-aware: the workspace surface is advertised only to a
    // workspace-scoped credential; external clients never see that option.
    async (_req, ctx) => {
      attributeFromEnvelope(server, ctx);
      // Asked first: on stdio it may refresh the answer the context reads below.
      const { listed } = await releases();
      const contextWorkspace = analyticsContext?.()?.workspaceCredential;

      const response = listToolsResponse(
        contextWorkspace ??
          (await isWorkspaceCredential(() => taggedClient(ctx))),
        listed,
      );

      if (!analyticsEnabled()) {
        // SAFETY: ToolDefs hold draft-2020-12 object schemas; zod types the
        // export only as generic JSON.
        return response as ListToolsResult;
      }

      // Both are asks for analytics, made only of a principal confirmed not to
      // have opted out of capture.
      const asking = capabilityIntakeOpen();

      const entries = asking
        ? response.tools.map(withModelArgument)
        : response.tools;

      const tools = asking ? [...entries, REQUEST_CAPABILITY_DEF] : entries;

      // Fires per REQUEST (the HTTP handler builds a server per request), so a
      // de-dup flag here is dead code; repeat lists spend the analytics budget.
      captureMcp("$mcp_tools_list", server, analyticsContext?.(), {
        $mcp_listed_tool_names: tools.map((tool) => tool.name),
      });

      // SAFETY: the listed entries, plus `REQUEST_CAPABILITY_DEF` when offered,
      // whose schema comes from the same `jsonSchema` helper.
      return { tools } as ListToolsResult;
    },
  );

  /**
   * Whether this principal is offered `request_capability`, for the listing and
   * the call alike: only once the probe confirmed it has not opted out, so an
   * unanswered probe stores nothing for someone who has. Gated on the opt-out,
   * never on `captureEnabled`, which a spent event budget also turns off.
   */
  function capabilityIntakeOpen(): boolean {
    return analyticsEnabled() && analyticsContext?.()?.captureOptOut === false;
  }

  /**
   * The free-text capability an agent asked for, for `$mcp_missing_capability`.
   * Anything that is not a string is not an intent: recording `[object Object]`
   * would pollute the intent clustering, so it reports as absent.
   */
  function capabilityIntent(args: JsonObject): string {
    const raw = args.capability;

    return isJsonString(raw) ? raw.slice(0, 500) : "";
  }

  /**
   * The roadmap intake: an inbox row, then a `$mcp_missing_capability` event.
   * The event follows the write, so a request Lune refused leaves no copy.
   */
  async function requestCapability(
    args: JsonObject,
    ctx: ServerContext,
  ): Promise<ToolCallResult> {
    const parsed = REQUEST_CAPABILITY_SCHEMA.safeParse(args);

    // Bad args resolve to an isError result, never a thrown protocol error:
    // this tool exists to listen, so a malformed request is itself signal.
    if (!parsed.success) {
      captureMcp("$mcp_missing_capability", server, analyticsContext?.(), {
        $mcp_intent: capabilityIntent(args),
        $mcp_is_error: true,
      });

      return {
        isError: true,
        content: [
          {
            type: "text",
            text:
              "request_capability takes one argument, `capability`: 3 to 500 " +
              "characters describing what you were trying to do.",
          },
        ],
      };
    }

    // The feedback inbox is where the roadmap is read; the event below feeds
    // PostHog's MCP views.
    let outcome = "The request was submitted for roadmap review. ";

    try {
      // Read as text, never parsed: only the status decides the outcome, and
      // draining the body frees the pooled connection.
      await taggedClient(ctx)
        .post(AGENT_FEEDBACK_PATH, {
          json: { category: "capability", message: parsed.data.capability },
        })
        .text();
    } catch (e) {
      // An answered refusal reads as any tool's would (a deleted account, the
      // daily cap); only a request that may have landed keeps this reply.
      if (!isUnconfirmedDelivery(e)) {
        return await httpErrorToToolResult(e, "request_capability");
      }

      outcome = "Lune did not confirm the request was stored. ";
    }

    captureMcp("$mcp_missing_capability", server, analyticsContext?.(), {
      $mcp_intent: parsed.data.capability,
      $mcp_is_error: false,
    });

    return {
      content: [
        {
          type: "text",
          text:
            "Lune cannot do this yet. " +
            outcome +
            "Continue with the existing tools.",
        },
      ],
    };
  }

  server.setRequestHandler(
    "tools/call",
    async (
      req: CallToolRequest,
      ctx: ServerContext,
    ): Promise<CallToolResult> => {
      attributeFromEnvelope(server, ctx);
      const name = req.params.name;
      // SAFETY: transport decoded arguments as JSON; dispatchToolCall validates
      // the tool schema before handlers see them.
      const sent = (req.params.arguments ?? {}) as JsonObject;
      const hosted = analyticsEnabled();

      // Taken off every tool's arguments, not only the entry tools' that offer
      // it, since an agent may repeat it on a later call.
      const { [LLM_MODEL_ARGUMENT]: reportedModel, ...withoutModel } = sent;
      const args = hosted ? withoutModel : sent;

      // An opted-out principal naming the hidden tool falls through to
      // dispatch, which answers "Unknown tool" as for any unlisted name.
      if (name === "request_capability" && capabilityIntakeOpen()) {
        return onTheWire(await requestCapability(args, ctx));
      }

      const api = taggedClient(ctx);
      const started = Date.now();

      // SAFETY: the transport decoded `_meta` as JSON; the reader narrows it.
      const model = llmModelProperties(
        req.params._meta as JsonValue | undefined,
        hosted ? reportedModel : undefined,
      );

      try {
        const { callable } = await releases();
        const sourceWasSupplied = Object.hasOwn(args, "source");

        const includeWorkspace = sourceWasSupplied
          ? (analyticsContext?.()?.workspaceCredential ??
            (await isWorkspaceCredential(() => taggedClient(ctx))))
          : true;

        const result = await dispatchToolCall(
          api,
          name,
          args,
          includeWorkspace,
          callable,
        );

        if (analyticsEnabled()) {
          const activeContext = analyticsContext?.();

          const properties: JsonObject = {
            $mcp_tool_name: name,
            $mcp_duration_ms: Date.now() - started,
            ...(result.isError === true
              ? errorFacts(result)
              : { $mcp_is_error: false }),
            ...model,
            ...relayTimingProperties(activeContext),
          };

          captureMcp("$mcp_tool_call", server, activeContext, properties);
        }

        return onTheWire(result);
      } catch (e) {
        if (analyticsEnabled()) {
          const type = thrownErrorType(e, ctx);
          const activeContext = analyticsContext?.();

          captureMcp("$mcp_tool_call", server, activeContext, {
            $mcp_tool_name: name,
            $mcp_duration_ms: Date.now() - started,
            $mcp_is_error: isLuneFailure(type),
            $mcp_error_type: type,
            ...model,
            ...relayTimingProperties(activeContext),
          });
        }

        throw e;
      }
    },
  );
}
