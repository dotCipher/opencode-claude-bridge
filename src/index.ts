import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import {
  createAuthorizationRequest,
  exchangeCodeForTokens,
  parseAuthCode,
  parseOAuthRedirect,
  safeEqual,
  refreshTokens,
  startOAuthCallbackServer,
  type OAuthTokens,
} from "./oauth.js";
import { getClaudeTokens, readClaudeCredentials } from "./keychain.js";
import {
  MAX_RESPONSE_RETRIES,
  RETRYABLE_STATUSES,
  getResponseRetryDelayMs,
  waitForRetry,
} from "./retry.js";
import {
  BETA_FLAGS,
  CLI_VERSION,
  OAUTH_BETA_FLAG,
  ANTHROPIC_VERSION,
  BILLING_CCH,
  STAINLESS_HEADERS,
  USER_AGENT,
  PROFILE_URL,
  CLI_BUILD_ID,
  ENTRYPOINT,
  DEFAULT_EFFORT,
  CLEAR_THINKING_TYPE,
  SESSION_ID,
  PLUGIN_ID,
  MANUAL_REDIRECT_URL,
} from "./constants.js";
import {
  getClaudeTools,
  translateArgsOpencodeToClaude,
  translateToolArgsJsonString,
  computeFingerprint,
  extractFirstUserMessageText,
  shouldUseClaudeToolSchemas,
} from "./claude-tools.js";
import type { ToolDefinition } from "./claude-tools.js";
import { createSseProcessor } from "./stream.js";

// ── Types ──────────────────────────────────────────────────────────

type AuthType = {
  type: string;
  access?: string;
  refresh?: string;
  expires?: number;
};

type ProviderModel = {
  cost?: unknown;
  name?: string;
  attachment?: boolean;
  reasoning?: boolean;
  tool_call?: boolean;
  temperature?: boolean;
  limit?: { context: number; output: number };
  modalities?: { input: string[]; output: string[] };
};

type OAuthProfile = {
  account?: { uuid?: string };
};

type ClaudeSystemPromptCache = {
  system?: Array<{ type?: string; text?: string; cache_control?: unknown }>;
  billing?: {
    ccVersion?: string;
    ccVersionSuffix?: string;
    ccEntrypoint?: string;
  };
};

const OUTBOUND_TOOL_NAME_MAP: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  glob: "Glob",
  grep: "Grep",
  edit: "Edit",
  write: "Write",
  task: "Agent",
  webfetch: "WebFetch",
  todowrite: "TodoWrite",
  skill: "Skill",
  question: "AskUserQuestion",
  plan_enter: "EnterPlanMode",
  plan_exit: "ExitPlanMode",
};

const ACTIVE_TOOL_SCHEMA_NAME_MAP: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  glob: "Glob",
  grep: "Grep",
  edit: "Edit",
  write: "Write",
  task: "Agent",
  webfetch: "WebFetch",
  todowrite: "TodoWrite",
  skill: "Skill",
  question: "AskUserQuestion",
  plan_enter: "EnterPlanMode",
  plan_exit: "ExitPlanMode",
};

const INBOUND_TOOL_NAME_MAP: Record<string, string> = {
  Bash: "bash",
  Read: "read",
  Glob: "glob",
  Grep: "grep",
  Edit: "edit",
  Write: "write",
  Agent: "task",
  WebFetch: "webfetch",
  TodoWrite: "todowrite",
  Skill: "skill",
  AskUserQuestion: "question",
  EnterPlanMode: "plan_enter",
  ExitPlanMode: "plan_exit",
};

const ANTHROPIC_MODELS: Record<string, ProviderModel> = {
  "claude-opus-4-6": {
    name: "Claude Opus 4.6",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 200000, output: 32000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 },
  },
  "claude-opus-4-5": {
    name: "Claude Opus 4.5",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 200000, output: 32000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 15, output: 75, cache_read: 1.5, cache_write: 18.75 },
  },
  "claude-sonnet-4-6": {
    name: "Claude Sonnet 4.6",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 200000, output: 64000 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  },
  "claude-sonnet-4-5": {
    name: "Claude Sonnet 4.5",
    attachment: true, reasoning: true, tool_call: true, temperature: false,
    limit: { context: 200000, output: 8192 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  },
  "claude-haiku-4-5-20251001": {
    name: "Claude Haiku 4.5",
    attachment: true, reasoning: false, tool_call: true, temperature: true,
    limit: { context: 200000, output: 8192 },
    modalities: { input: ["text", "image"], output: ["text"] },
    cost: { input: 0.8, output: 4, cache_read: 0.08, cache_write: 1 },
  },
};

type PluginClient = {
  auth: {
    set: (args: {
      path: { id: string };
      body: Record<string, unknown>;
    }) => Promise<void>;
  };
};

// ── Helpers ────────────────────────────────────────────────────────

const CLAUDE_PREFIX =
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

/**
 * Derive a human-readable display name from a Claude model ID.
 *
 * Matches `claude-{family}-{major}-{minor}[-{date}]` (the convention used
 * for every Claude model family to date) and renders e.g.
 *   claude-opus-4-7            -> "Opus 4.7"
 *   claude-haiku-4-5-20251001  -> "Haiku 4.5"
 *   claude-sonnet-4-6          -> "Sonnet 4.6"
 *
 * Falls back to the raw model ID if the convention doesn't match, so future
 * naming changes are surfaced truthfully instead of silently wrong.
 */
export function deriveModelDisplayName(modelId: string): string {
  const m = modelId.match(/^claude-([a-z]+)-(\d+)-(\d+)(?:-\d+)?$/i);
  if (!m) return modelId;
  const [, family, major, minor] = m;
  const capitalized = family.charAt(0).toUpperCase() + family.slice(1).toLowerCase();
  return `${capitalized} ${major}.${minor}`;
}

/**
 * Rewrite model-identity lines inside the cached Claude Code system prompt
 * so they reflect the model actually being requested. Without this, every
 * request (regardless of selected model) gets a system prompt claiming
 * "You are powered by the model named Sonnet 4.6", which can bias behavior.
 */
export function rewriteSystemBlocksForModel(
  blocks: Array<{ type?: string; text?: string }>,
  modelId: string | undefined,
): Array<{ type?: string; text?: string }> {
  if (!modelId) return blocks;
  const display = deriveModelDisplayName(modelId);

  return blocks.map((block) => {
    if (block?.type !== "text" || typeof block.text !== "string") return block;
    let text = block.text;

    text = text.replace(
      /You are powered by the model named [^\n]+? The exact model ID is [a-z0-9.-]+\./g,
      `You are powered by the model named ${display}. The exact model ID is ${modelId}.`,
    );

    return { ...block, text };
  });
}

/**
 * The Messages API takes `system` as a plain string or as text blocks; the
 * request rewrite (billing header, prompt shaping) works on blocks only.
 */
export function toSystemBlocks(system: unknown): unknown {
  if (!system) return [];
  if (typeof system === "string") return [{ type: "text", text: system }];
  return system;
}

export function stripSystemCacheControl(
  system: Array<{ type?: string; text?: string; cache_control?: unknown }>,
): Array<{ type?: string; text?: string }> {
  return system.map((block) => {
    if (!("cache_control" in block)) return block;
    const { cache_control, ...rest } = block;
    return rest;
  });
}

/**
 * Strip OpenCode's cache_control from message TEXT blocks, but PRESERVE the
 * breakpoint on the tail (last) message.
 *
 * OpenCode's automatic cache policy marks the tail message's final content part
 * with cache_control (the prompt-prefix cache breakpoint). We must strip the
 * client-set cache_control on the Claude Code subscription endpoint — EXCEPT the
 * single tail breakpoint. Without it, a text-tailed request (e.g. a plain user
 * turn, or a compaction/summary request whose last message is text) has no
 * surviving breakpoint and Anthropic never reads the warm prefix (cache_read 0);
 * only tool-block-tailed requests cached, because non-text blocks are never
 * stripped here. Keeping the one tail breakpoint restores caching for every
 * request shape without ADDING breakpoints (stays within Anthropic's 4-breakpoint
 * cap — OpenCode already placed and capped it). Mutates in place.
 */
export function stripMessageCacheControlPreservingTail(
  messages: Array<{ content?: unknown }>,
): void {
  const tailIndex = messages.length - 1;
  for (let index = 0; index < messages.length; index++) {
    if (index === tailIndex) continue; // preserve the tail message's breakpoint
    const content = messages[index]?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === "text" && "cache_control" in block) {
        delete block.cache_control;
      }
    }
  }
}

export function shouldInjectClaudeTools(input: {
  model?: string;
  requestUrl?: string;
  tools?: unknown;
}): boolean {
  if (!shouldUseClaudeToolSchemas({ model: input.model, requestUrl: input.requestUrl })) {
    return false;
  }
  return Array.isArray(input.tools) && input.tools.length > 0;
}

function getToolName(tool: unknown): string | undefined {
  if (!tool || typeof tool !== "object") return undefined;
  const name = (tool as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

function getToolInputSchema(tool: unknown): Record<string, unknown> | undefined {
  if (!tool || typeof tool !== "object") return undefined;
  const inputSchema = (tool as { input_schema?: unknown }).input_schema;
  if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) return undefined;
  return inputSchema as Record<string, unknown>;
}

export function getClaudeToolsForActiveOpenCodeTools(
  tools: unknown,
): ToolDefinition[] {
  if (!Array.isArray(tools)) return [];
  const claudeToolsByName = new Map(getClaudeTools().map((tool) => [tool.name, tool]));
  const selectedToolsByName = new Map<string, ToolDefinition>();

  for (const tool of tools) {
    const name = getToolName(tool);
    if (!name) continue;

    const claudeName = ACTIVE_TOOL_SCHEMA_NAME_MAP[name];
    if (claudeName) {
      const claudeTool = claudeToolsByName.get(claudeName);
      if (!claudeTool) continue;
      selectedToolsByName.set(claudeName, claudeTool);
      continue;
    }

    const inputSchema = getToolInputSchema(tool);
    if (!inputSchema) {
      console.error(
        `[opencode-claude-bridge] Dropping active tool "${name}" — missing or invalid input_schema`,
      );
      continue;
    }

    const description = (tool as { description?: unknown }).description;
    selectedToolsByName.set(name, {
      name,
      description: typeof description === "string" ? description : "",
      input_schema: inputSchema,
    });
  }

  return Array.from(selectedToolsByName.values()).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

export function getInboundToolNameMapForActiveOpenCodeTools(
  tools: unknown,
): Record<string, string> {
  if (!Array.isArray(tools)) return {};
  const inboundToolNameMap: Record<string, string> = {};

  for (const tool of tools) {
    const name = getToolName(tool);
    if (!name) continue;
    const claudeName = ACTIVE_TOOL_SCHEMA_NAME_MAP[name];
    if (claudeName) inboundToolNameMap[claudeName] = name;
  }

  return inboundToolNameMap;
}

const oauthProfileCache = new Map<string, Promise<OAuthProfile | null>>();
const SYSTEM_PROMPT_CACHE_PATH = process.env.ANTHROPIC_SYSTEM_PROMPT_PATH
  || join(process.env.HOME || "", ".cache", "opencode-claude-bridge", "claude-system-prompt.json");

/**
 * Where failed API responses are recorded, next to opencode's own logs.
 * opencode only surfaces a one-line summary of a failed request; the full
 * error body and request id are what a bug report needs.
 */
function getApiErrorLogPath(): string {
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(dataHome, "opencode", "log", "claude-bridge-api-errors.log");
}

/** Record a failed API response on stderr and in the error log; never throws. */
async function logApiErrorResponse(response: Response, requestUrl: string): Promise<void> {
  try {
    const requestId = response.headers.get("request-id") || response.headers.get("x-request-id");
    const responseBody = await response.clone().text();
    const statusLine = `[opencode-claude-bridge] API error status=${response.status} url=${requestUrl}`
      + (requestId ? ` request-id=${requestId}` : "");

    console.error(statusLine);
    if (responseBody) {
      console.error(`[opencode-claude-bridge] API error response: ${responseBody.slice(0, 8000)}`);
    }

    try {
      const logPath = getApiErrorLogPath();
      mkdirSync(dirname(logPath), { recursive: true });
      const entry = [
        `time=${new Date().toISOString()}`,
        statusLine,
        responseBody ? `response: ${responseBody}` : "",
      ].filter(Boolean).join("\n");
      appendFileSync(logPath, `${entry}\n\n`, { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      console.error(`[opencode-claude-bridge] Failed to write the API error log: ${err}`);
    }
  } catch (err) {
    console.error(`[opencode-claude-bridge] Failed to read the API error response: ${err}`);
  }
}

function buildAuthFailureResponse(detail: string): Response {
  const message = [
    "Claude OAuth credentials are no longer valid.",
    detail,
    "Reconnect 'Claude Pro / Max (OAuth)' in OpenCode or run `claude login` again.",
  ].filter(Boolean).join(" ");

  return new Response(JSON.stringify({
    type: "error",
    error: {
      type: "authentication_error",
      message,
    },
  }), {
    status: 401,
    headers: {
      "content-type": "application/json",
    },
  });
}

/** Persist fresh tokens to OpenCode's auth store. */
async function storeAuth(
  client: PluginClient,
  tokens: { access: string; refresh: string; expires: number },
) {
  await client.auth.set({
    path: { id: "anthropic" },
    body: {
      type: "oauth",
      refresh: tokens.refresh,
      access: tokens.access,
      expires: tokens.expires,
    },
  });
}

/**
 * Layered token refresh WITHOUT persistence: valid keychain access → stored
 * refresh token → CLI refresh token. Returns the fresh token set, or null when
 * no layer produced one. Throws with the last error detail when a refresh was
 * attempted and failed. Persistence is the caller's job: the V1 plugin writes
 * to opencode's auth store via `refreshAuth`; the V2 plugin returns the tokens
 * from its integration `refresh` callback so opencode itself persists them.
 */
function refreshTokensLayered(
  auth: AuthType,
): { access: string; refresh: string; expires: number } | null {
  type Tokens = { access: string; refresh: string; expires: number };
  let fresh: Tokens | null = null;
  const errors: string[] = [];
  const attemptedRefreshTokens = new Set<string>();

  const tryRefresh = (refreshToken: string | undefined): Tokens | null => {
    if (!refreshToken || attemptedRefreshTokens.has(refreshToken)) return null;
    attemptedRefreshTokens.add(refreshToken);
    return refreshTokens(refreshToken);
  };

  // Layer 1: Claude CLI keychain, but only if the access token is already
  // valid. Expired keychain refresh tokens are often stale after re-login, so
  // do not try them before OpenCode's own stored OAuth refresh token.
  try {
    const kt = getClaudeTokens({ refreshExpired: false });
    if (kt && kt.expires > Date.now() + 60_000) fresh = kt;
  } catch (err) {
    errors.push(String(err));
  }

  // Layer 2: Stored refresh token
  if (!fresh && auth.refresh) {
    try { fresh = tryRefresh(auth.refresh); }
    catch (err) { errors.push(String(err)); }
  }

  // Layer 3: CLI refresh token, only if it differs from tokens already tried.
  if (!fresh) {
    try {
      const creds = readClaudeCredentials();
      if (creds?.claudeAiOauth?.refreshToken)
        fresh = tryRefresh(creds.claudeAiOauth.refreshToken);
    } catch (err) {
      errors.push(String(err));
    }
  }

  if (fresh) return fresh;

  if (errors.length > 0) {
    throw new Error(errors[errors.length - 1]);
  }

  return null;
}

/** Layered token refresh + persist to opencode's auth store (V1 loader path). */
async function refreshAuth(
  auth: AuthType,
  client: PluginClient,
): Promise<string | null> {
  const fresh = refreshTokensLayered(auth);
  if (fresh) {
    await storeAuth(client, fresh);
    auth.access = fresh.access;
    auth.refresh = fresh.refresh;
    auth.expires = fresh.expires;
    return fresh.access;
  }
  return null;
}

/** Best-effort browser open — tries multiple methods on each platform. */
function openBrowser(url: string): void {
  // Only open valid HTTPS URLs to prevent command/scheme injection.
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return;
  } catch {
    return;
  }

  (async () => {
    const { execFileSync } = await import("node:child_process");

    if (process.platform === "darwin") {
      const uid = String(process.getuid?.() ?? "");
      const attempts: Array<[string, () => void]> = [
        ["launchctl asuser", () => execFileSync("/bin/launchctl", ["asuser", uid, "/usr/bin/open", url], { timeout: 5000 })],
        ["open", () => execFileSync("/usr/bin/open", [url], { timeout: 3000 })],
        [
          "osascript",
          () =>
            execFileSync(
              "/usr/bin/osascript",
              ["-e", "on run argv", "-e", "open location (item 1 of argv)", "-e", "end run", "--", url],
              { timeout: 3000 },
            ),
        ],
      ];
      for (const [, attempt] of attempts) {
        try { attempt(); break; }
        catch {}
      }
    } else if (process.platform === "win32") {
      try { execFileSync("cmd", ["/c", "start", "", url], { timeout: 3000 }); }
      catch {}
    } else {
      const attempts: Array<[string, () => void]> = [
        ["xdg-open", () => execFileSync("/usr/bin/xdg-open", [url], { timeout: 3000 })],
        ["open", () => execFileSync("/usr/bin/open", [url], { timeout: 3000 })],
      ];
      for (const [, attempt] of attempts) {
        try { attempt(); break; }
        catch {}
      }
    }
  })().catch(() => {});
}

/** Merge HeadersInit (Headers | string[][] | Record) onto a Headers object. */
function mergeHeaders(target: Headers, source: HeadersInit) {
  if (source instanceof Headers) {
    source.forEach((v, k) => target.set(k, v));
  } else if (Array.isArray(source)) {
    for (const [k, v] of source) {
      if (v !== undefined) target.set(k, String(v));
    }
  } else {
    for (const [k, v] of Object.entries(source)) {
      if (v !== undefined) target.set(k, String(v));
    }
  }
}

/** Build deduplicated beta flags string. */
export function buildBetaFlags(existing: string): string {
  // Preserve SDK betas that enable fields already present in the request body.
  const flags = [
    "claude-code-20250219",
    OAUTH_BETA_FLAG,
    ...BETA_FLAGS.split(","),
    ...existing.split(","),
  ];
  return [...new Set(flags.map((flag) => flag.trim()).filter(Boolean))].join(",");
}

/** Deduplicate repeated Claude Code prefix in a text block. */
function deduplicatePrefix(text: string): string {
  const doubled = `${CLAUDE_PREFIX}\n\n${CLAUDE_PREFIX}`;
  while (text.includes(doubled)) {
    text = text.replace(doubled, CLAUDE_PREFIX);
  }
  return text;
}

export function mapOutboundToolName(name: string | undefined): string | undefined {
  if (!name) return name;
  return OUTBOUND_TOOL_NAME_MAP[name] || name;
}

function maybeUnquoteText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("\"")) return text;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === "string") return parsed;
  } catch {
    // Expected for non-JSON text — don't log.
  }
  return text;
}

/** opencode's synthetic continuation nudge — a content-free assistant turn, safe to drop. */
const OPENCODE_CONTINUATION_NUDGE = "Continue with your tasks.";
/**
 * Appended after any remaining assistant tail so the request ends on a user turn.
 * The Claude subscription endpoint rejects assistant-message prefill
 * ("does not support assistant message prefill. The conversation must end with a user message").
 */
const ASSISTANT_TAIL_USER_CONTINUATION = "Continue.";

// The Claude subscription endpoint (unlike the raw Anthropic API) does NOT support
// assistant-message prefill: the messages array must end with a user turn. Drop
// opencode's content-free continuation nudge, then guarantee a user tail for ANY
// other assistant-tailed request (e.g. a resumed session whose last saved turn was
// the assistant's) by appending a minimal user turn — preserving the assistant
// content instead of discarding it. Previously only the exact nudge string was
// handled, so every other assistant tail hit a 400.
export function stripAssistantPrefillForClaude(
  messages: Array<{ role?: string; content?: unknown }>,
): Array<{ role?: string; content?: unknown }> {
  if (messages.length === 0) return messages;
  let result = messages;
  const last = result[result.length - 1];
  if (
    last?.role === "assistant" &&
    typeof last.content === "string" &&
    last.content.trim() === OPENCODE_CONTINUATION_NUDGE
  ) {
    result = result.slice(0, -1);
  }
  const tail = result[result.length - 1];
  if (tail?.role === "assistant") {
    // Assumes the assistant tail is a final/text turn. A dangling tool_use tail
    // (a turn interrupted between the tool call and its result) would make this
    // appended user turn violate Anthropic's tool_use/tool_result pairing — but
    // that corrupted-resume shape already fails the endpoint's prefill rule too.
    result = [...result, { role: "user", content: ASSISTANT_TAIL_USER_CONTINUATION }];
  }
  return result;
}

function normalizeSystemBlocks(
  system: Array<{ type?: string; text?: string }>,
): Array<{ type?: string; text?: string }> {
  const normalized = system.map((item) => {
    if (item.type === "text" && item.text) {
      return {
        ...item,
        text: deduplicatePrefix(
          item.text
            .replace(/OpenCode/g, "Claude Code")
            .replace(/opencode/gi, "Claude"),
        ),
      };
    }
    return item;
  });

  const billing = normalized[0];
  const prompt = normalized[1];
  if (
    billing?.type === "text"
    && billing.text?.startsWith("x-anthropic-billing-header:")
    && prompt?.type === "text"
    && prompt.text?.startsWith(`${CLAUDE_PREFIX}\n\n`)
  ) {
    const rest = prompt.text.slice(`${CLAUDE_PREFIX}\n\n`.length);
    return [
      billing,
      { ...prompt, text: CLAUDE_PREFIX },
      { ...prompt, text: rest },
      ...normalized.slice(2),
    ];
  }

  return normalized;
}

function readCachedClaudePromptCache(): ClaudeSystemPromptCache | null {
  try {
    const raw = readFileSync(SYSTEM_PROMPT_CACHE_PATH, "utf8");
    const parsed = JSON.parse(raw) as ClaudeSystemPromptCache;
    if (!Array.isArray(parsed.system) || parsed.system.length === 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

function getStableDeviceId(): string {
  let who = "unknown";
  try {
    who = `${userInfo().username}@${hostname()}`;
  } catch {
    try {
      who = `${process.env.USER || process.env.USERNAME || "unknown"}@${hostname()}`;
    } catch {}
  }
  return createHash("sha256").update(who).digest("hex");
}

function buildBillingHeader(
  sessionId: string,
  cachedClaudePromptCache: ClaudeSystemPromptCache | null,
  dynamicFingerprint?: string,
): string {
  const cch = BILLING_CCH
    || createHash("sha256").update(sessionId).digest("hex").slice(0, 5);
  // Prefer dynamic fingerprint (computed per-request from first user message)
  // over static cached value, matching Claude Code's actual behavior.
  const suffix = dynamicFingerprint
    || cachedClaudePromptCache?.billing?.ccVersionSuffix
    || CLI_BUILD_ID;
  const ccVersion = cachedClaudePromptCache?.billing?.ccVersion
    || `${CLI_VERSION}.${suffix}`;
  const ccEntrypoint = cachedClaudePromptCache?.billing?.ccEntrypoint || ENTRYPOINT;
  return `x-anthropic-billing-header: cc_version=${ccVersion}; cc_entrypoint=${ccEntrypoint}; cch=${cch};`;
}

async function fetchOAuthProfile(accessToken: string): Promise<OAuthProfile | null> {
  const cached = oauthProfileCache.get(accessToken);
  if (cached) return cached;

  const pending = (async () => {
    try {
      const response = await globalThis.fetch(PROFILE_URL, {
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          "user-agent": USER_AGENT,
          "anthropic-beta": OAUTH_BETA_FLAG,
        },
      });
      if (!response.ok) return null;
      return await response.json() as OAuthProfile;
    } catch {
      return null;
    }
  })();

  oauthProfileCache.set(accessToken, pending);
  return pending;
}

// ── Plugin ─────────────────────────────────────────────────────────

// ── Shared request/response phases (used by both the V1 auth.loader fetch
// and the V2 http.request / http.response hooks) ────────────────────

type AnthropicRequestState = {
  sessionId: string;
  deviceId: string;
  cachedClaudePromptCache: ClaudeSystemPromptCache | null;
  cachedClaudeSystem: NonNullable<ClaudeSystemPromptCache["system"]> | null;
};

/** /messages → /v1/messages and ?beta=true, matching Claude Code's URLs. */
function normalizeAnthropicApiUrl(rawUrl: string): string {
  let requestUrl: URL | null = null;
  try {
    requestUrl = new URL(rawUrl);
  } catch {}

  if (requestUrl?.pathname === "/messages") {
    requestUrl.pathname = "/v1/messages";
  }
  if (requestUrl?.pathname === "/v1/messages" && !requestUrl.searchParams.has("beta")) {
    requestUrl.searchParams.set("beta", "true");
  }
  return requestUrl?.toString() ?? rawUrl;
}

/**
 * Mutate a parsed /v1/messages body in place to match Claude Code's wire
 * format: adaptive thinking, context management, billing metadata, system
 * prompt shaping, Claude tool schemas, and outbound tool-name/argument
 * translation. Returns the inbound tool-name map to use when translating the
 * response (differs from the static map when Claude schemas were injected).
 */
async function transformClaudeRequestBody(
  parsed: any,
  opts: {
    requestUrl: string;
    accessToken: string;
    sessionId: string;
    deviceId: string;
    cachedClaudePromptCache: ClaudeSystemPromptCache | null;
    cachedClaudeSystem: NonNullable<ClaudeSystemPromptCache["system"]> | null;
  },
): Promise<{ inboundToolNameMap: Record<string, string> }> {
  let inboundToolNameMap = INBOUND_TOOL_NAME_MAP;

  // Only inject adaptive thinking for models that support it.
  // Use an explicit allowlist — haiku and older sonnet variants
  // (e.g. claude-sonnet-4-5) reject the field entirely.
  // claude-sonnet-4-6 and claude-opus-4-x are confirmed to support
  // interleaved-thinking-2025-05-14.
  const THINKING_MODELS = [
    "claude-opus-4",
    "claude-sonnet-4-6",
  ];
  const supportsThinking = parsed.model &&
    THINKING_MODELS.some((m: string) => parsed.model.includes(m));
  if (!parsed.thinking && supportsThinking) {
    parsed.thinking = { type: "adaptive" };
  }

  // Anthropic requires temperature=1 when thinking is enabled/adaptive
  const thinkingType = parsed.thinking?.type;
  if (
    (thinkingType === "enabled" || thinkingType === "adaptive") &&
    parsed.temperature !== undefined &&
    parsed.temperature !== 1
  ) {
    parsed.temperature = 1;
  }

  parsed.system = toSystemBlocks(parsed.system);
  if (Array.isArray(parsed.messages)) {
    parsed.messages = stripAssistantPrefillForClaude(parsed.messages);
  }
  // context_management and output_config.effort are only
  // supported by thinking-capable models. Sending them to
  // haiku (used for title generation) produces a 400.
  if (supportsThinking) {
    if (!parsed.context_management) {
      parsed.context_management = {
        edits: [{ type: CLEAR_THINKING_TYPE, keep: "all" }],
      };
    }
    if (!parsed.output_config) {
      parsed.output_config = { effort: DEFAULT_EFFORT };
    }
  }

  const profile = opts.accessToken
    ? await fetchOAuthProfile(opts.accessToken)
    : null;
  if (!parsed.metadata) parsed.metadata = {};
  if (!parsed.metadata.user_id && profile?.account?.uuid) {
    parsed.metadata.user_id = JSON.stringify({
      device_id: opts.deviceId,
      account_uuid: profile.account.uuid,
      session_id: opts.sessionId,
    });
  }

  // Compute dynamic fingerprint from the first user message
  // (matches Claude Code's per-request fingerprint behavior).
  let dynamicFingerprint: string | undefined;
  if (parsed.messages && Array.isArray(parsed.messages)) {
    const firstText = extractFirstUserMessageText(parsed.messages);
    if (firstText) {
      dynamicFingerprint = computeFingerprint(firstText);
    }
  }

  // Inject billing header as first system block (required for OAuth).
  const hasBilling = parsed.system.some(
    (s: { text?: string }) =>
      s.text?.startsWith("x-anthropic-billing-header:"),
  );
  let billingHeader = buildBillingHeader(opts.sessionId, opts.cachedClaudePromptCache, dynamicFingerprint);
  if (!hasBilling) {
    parsed.system.unshift({
      type: "text",
      text: billingHeader,
    });
  } else {
    billingHeader = parsed.system[0]?.text || billingHeader;
  }

  // If we have a locally captured Claude Code system prompt, prefer it.
  if (opts.cachedClaudeSystem) {
    const rewritten = rewriteSystemBlocksForModel(
      opts.cachedClaudeSystem,
      typeof parsed.model === "string" ? parsed.model : undefined,
    );
    parsed.system = [
      { type: "text", text: billingHeader },
      ...rewritten,
    ];
  } else if (parsed.system && Array.isArray(parsed.system)) {
    // Otherwise keep the existing prompt but shape it closer to Claude Code.
    parsed.system = normalizeSystemBlocks(parsed.system);
  }
  parsed.system = stripSystemCacheControl(parsed.system);

  // Keep OpenCode's default tool schemas for non-Claude targets.
  // Claude wire schemas are only useful for Anthropic-native
  // requests or Claude-family models on Anthropic-compatible
  // routers such as OpenRouter.
  if (shouldInjectClaudeTools({ model: parsed.model, requestUrl: opts.requestUrl, tools: parsed.tools })) {
    inboundToolNameMap = getInboundToolNameMapForActiveOpenCodeTools(parsed.tools);
    parsed.tools = getClaudeToolsForActiveOpenCodeTools(parsed.tools);
  }
  delete parsed.tool_choice;

  // Normalize message content blocks:
  // - Translate tool names (OpenCode → Claude Code)
  // - Translate tool_use input arguments (camelCase → snake_case)
  // - Clean up text blocks
  if (parsed.messages && Array.isArray(parsed.messages)) {
    // Preserve the tail cache_control breakpoint so text-tailed
    // requests still cache on the subscription route (earlier text
    // blocks are still stripped). See the helper for the rationale.
    stripMessageCacheControlPreservingTail(parsed.messages);
    for (const msg of parsed.messages) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block.type === "text" && typeof block.text === "string") {
          block.text = maybeUnquoteText(block.text);
        }
        if (block.type === "tool_use" && block.name) {
          block.name = mapOutboundToolName(block.name);
          // Consolidated OpenCode → Claude argument translation:
          // key renames, Agent/AskUserQuestion/Skill/WebFetch/TodoWrite
          // field bridging. Mirrors translateToolArgsJsonString
          // (inbound) so round-trips preserve meaning. See
          // translateArgsOpencodeToClaude in claude-tools.ts.
          if (block.input && typeof block.input === "object") {
            block.input = translateArgsOpencodeToClaude(
              block.name,
              block.input as Record<string, unknown>,
            );
          }
        }
        // tool_result blocks reference tool names via tool_use_id,
        // no name translation needed here.
      }
    }
  }

  return { inboundToolNameMap };
}

/**
 * Stream a response through the SSE processor so Claude-style tool names and
 * arguments are translated back to OpenCode on assembled content_block_stop
 * payloads. Buffers input_json_delta fragments per content-block index, which
 * avoids chunk-boundary corruption that regex-on-raw-bytes can't handle.
 */
function wrapAnthropicResponseWithSse(
  response: Response,
  inboundToolNameMap: Record<string, string>,
): Response {
  if (!response.body) return response;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const processor = createSseProcessor({
    inboundToolNameMap,
    translateToolArgs: translateToolArgsJsonString,
  });

  return new Response(
    new ReadableStream({
      start(controller) {
        // Use start() with an async loop rather than pull():
        // Bun's ReadableStream doesn't reliably re-invoke pull()
        // when the handler resolves without enqueuing (which
        // happens while we're buffering input_json_delta
        // fragments), so pull() can stall the stream.
        (async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                const decodedTail = decoder.decode();
                if (decodedTail) {
                  const out = processor.feedChunk(decodedTail);
                  if (out) controller.enqueue(encoder.encode(out));
                }
                const tail = processor.flush();
                if (tail) controller.enqueue(encoder.encode(tail));
                controller.close();
                return;
              }
              const out = processor.feedChunk(decoder.decode(value, { stream: true }));
              if (out) controller.enqueue(encoder.encode(out));
            }
          } catch (e) {
            controller.error(e);
          }
        })();
      },
    }),
    { status: response.status, statusText: response.statusText, headers: response.headers },
  );
}

const OpenCodeClaudeBridge = async ({ client }: { client: PluginClient }) => {
  // Save and clear ANTHROPIC_API_KEY so SDK doesn't bypass our fetch.
  // Restored if OAuth isn't active (API key providers still work).
  const savedApiKey = process.env.ANTHROPIC_API_KEY;
  const sessionId = SESSION_ID || randomUUID();
  const deviceId = getStableDeviceId();
  const cachedClaudePromptCache = readCachedClaudePromptCache();
  const cachedClaudeSystem = cachedClaudePromptCache?.system || null;

  // Bootstrap auth from Claude CLI keychain at plugin init time — before
  // OpenCode builds its provider state. This ensures the loader runs on
  // startup so models appear immediately without requiring a restart.
  try {
    const tokens = getClaudeTokens({ refreshExpired: false });
    if (tokens) await storeAuth(client, tokens);
  } catch {}

  return {
    "experimental.chat.system.transform": (
      input: { model?: { providerID: string } },
      output: { system: string[] },
    ) => {
      if (input.model?.providerID !== "anthropic") return;
      if (output.system.some((s) => s.includes(CLAUDE_PREFIX))) return;
      if (output.system.length > 0) {
        output.system[0] = `${CLAUDE_PREFIX}\n\n${output.system[0]}`;
      } else {
        output.system.push(CLAUDE_PREFIX);
      }
    },

    auth: {
      provider: "anthropic",

      async loader(
        getAuth: () => Promise<AuthType>,
        provider: { models: Record<string, ProviderModel> },
      ) {
        // Always inject Claude models — runs before any auth check so models
        // appear in the selector even on a fresh install with no auth configured
        if (provider?.models !== undefined) {
          for (const [id, def] of Object.entries(ANTHROPIC_MODELS)) {
            if (!provider.models[id]) provider.models[id] = { ...def };
          }
        }

        let auth = await getAuth();

        // Auto-bootstrap from Claude CLI keychain if no OAuth tokens stored
        if (auth.type !== "oauth") {
          try {
            const tokens = getClaudeTokens({ refreshExpired: false });
            if (tokens) {
              await storeAuth(client, tokens);
              auth = { type: "oauth", ...tokens };
            }
          } catch {}
        }

        // API key mode — set the key in env and let the SDK handle everything
        if (auth.type === "apikey" && auth.access) {
          process.env.ANTHROPIC_API_KEY = auth.access;
          return {};
        }

        if (auth.type !== "oauth") {
          // Not configured — restore env API key if present so SDK can use it
          if (savedApiKey) process.env.ANTHROPIC_API_KEY = savedApiKey;
          return {};
        }

        // OAuth active — set a placeholder so the SDK doesn't error on missing key.
        // Our fetch wrapper sets the real Authorization: Bearer header and removes x-api-key.
        process.env.ANTHROPIC_API_KEY = "oauth-placeholder";

        return {
          // OpenCode 1.4.0 now rejects Anthropic provider config when both an
          // apiKey and authToken are present. Keep the placeholder apiKey for
          // provider init, and let the fetch wrapper supply the real bearer token.
          async fetch(input: string | URL | Request, init?: RequestInit) {
            const auth = await getAuth();
            if (auth.type !== "oauth") return fetch(input, init);

            let accessToken = auth.access || null;
            if (!accessToken || !auth.expires || auth.expires < Date.now()) {
              try {
                accessToken = await refreshAuth(auth, client);
              } catch (err) {
                const detail = err instanceof Error ? err.message : String(err);
                console.error(`[opencode-claude-bridge] OAuth refresh failed: ${detail}`);
                return buildAuthFailureResponse(detail);
              }
            }

            if (!accessToken) {
              return buildAuthFailureResponse("No usable OAuth access token is available.");
            }

            // ── Headers ──
            const headers = new Headers();
            if (input instanceof Request) mergeHeaders(headers, input.headers);
            if (init?.headers) mergeHeaders(headers, init.headers);

            headers.set("authorization", `Bearer ${accessToken}`);
            headers.delete("x-api-key");
            headers.delete("x-session-affinity");
            headers.delete("x-session-id");
            if (!headers.has("accept")) headers.set("accept", "application/json");
            headers.set("user-agent", USER_AGENT);
            headers.set("x-app", "cli");
            headers.set("x-claude-code-session-id", sessionId);
            headers.set("anthropic-version", ANTHROPIC_VERSION);
            headers.set("anthropic-dangerous-direct-browser-access", "true");
            for (const [k, v] of Object.entries(STAINLESS_HEADERS)) headers.set(k, v);
            if (!headers.has("x-stainless-retry-count")) headers.set("x-stainless-retry-count", "0");
            if (!headers.has("x-stainless-timeout")) headers.set("x-stainless-timeout", "600");
            headers.set("anthropic-beta", buildBetaFlags(headers.get("anthropic-beta") || ""));

            // ── Body ──
            let body = init?.body;
            let inboundToolNameMap = INBOUND_TOOL_NAME_MAP;
            if (body && typeof body === "string") {
              try {
                const parsed = JSON.parse(body);
                let requestUrl = "";
                try {
                  requestUrl = String(
                    new URL(
                      typeof input === "string" ? input
                      : input instanceof URL ? input.toString()
                      : input.url,
                    ),
                  );
                } catch {}

                const result = await transformClaudeRequestBody(parsed, {
                  requestUrl,
                  accessToken: accessToken || "",
                  sessionId,
                  deviceId,
                  cachedClaudePromptCache,
                  cachedClaudeSystem,
                });
                inboundToolNameMap = result.inboundToolNameMap;
                body = JSON.stringify(parsed);
              } catch {}
            }

            // ── URL: add ?beta=true ──
            const finalUrl = normalizeAnthropicApiUrl(
              typeof input === "string" ? input
                : input instanceof URL ? input.toString()
                : input.url,
            );

            // ── Request (with 429/529 retry) ──
            const outHeaders: Record<string, string> = {};
            headers.forEach((v, k) => { outHeaders[k] = v; });

            const doFetch = () => globalThis.fetch(finalUrl, {
              method: init?.method || "POST",
              body,
              headers: outHeaders,
              signal: init?.signal,
            });

            let response = await doFetch();

            // Retry rate-limited (429) and overloaded (529) responses, waiting
            // as long as Retry-After asks. A longer wait than the bridge absorbs
            // returns the response as-is so opencode's own retry takes over.
            for (
              let retry = 0;
              retry < MAX_RESPONSE_RETRIES && RETRYABLE_STATUSES.has(response.status);
              retry++
            ) {
              const delayMs = getResponseRetryDelayMs(response.headers, retry);
              if (delayMs === null) break;
              const attempt = `attempt ${retry + 1}/${MAX_RESPONSE_RETRIES}`;

              if (response.status === 429) {
                // 429 auto-refresh: rate limits are per-access-token, so
                // refreshing the token gives us a fresh rate limit bucket.
                console.error(`[opencode-claude-bridge] 429 rate limited (${attempt}), refreshing token...`);
                let freshToken: string | null = null;
                try {
                  freshToken = await refreshAuth(auth, client);
                } catch (err) {
                  const detail = err instanceof Error ? err.message : String(err);
                  console.error(`[opencode-claude-bridge] OAuth refresh failed after 429: ${detail}`);
                  return buildAuthFailureResponse(detail);
                }
                if (!freshToken) {
                  console.error("[opencode-claude-bridge] Token refresh failed, returning 429");
                  break;
                }
                outHeaders["authorization"] = `Bearer ${freshToken}`;
              } else {
                console.error(`[opencode-claude-bridge] ${response.status} overloaded (${attempt}), retrying in ${Math.ceil(delayMs / 1000)}s...`);
              }

              // Release the failed response's connection before reusing it.
              await response.body?.cancel().catch(() => {});
              await waitForRetry(delayMs, init?.signal);
              response = await doFetch();
            }

            if (!response.ok) await logApiErrorResponse(response, finalUrl);

            // ── Map Claude-style tool names and arguments back to OpenCode ──
            return wrapAnthropicResponseWithSse(response, inboundToolNameMap);
          },
        };
      },

      methods: [
        {
          label: "Claude Pro / Max (OAuth)",
          type: "oauth" as const,
          authorize: async () => {
            // First try: auto-bootstrap from Claude CLI keychain
            const tokens = getClaudeTokens({ refreshExpired: false });
            if (tokens) {
              await storeAuth(client, tokens);
              return {
                instructions: "Connected via Claude CLI — press Esc, then restart OpenCode if Anthropic models aren't visible",
                method: "code" as const,
                callback: async () => ({ type: "success" as const, ...tokens }),
              };
            }

            // Start a local HTTP server to capture the OAuth redirect.
            // This gives us an ephemeral port so the redirect_uri is
            // http://localhost:{port}/callback — matching Claude Code's flow.
            let callbackServer: Awaited<ReturnType<typeof startOAuthCallbackServer>> | null = null;
            try {
              callbackServer = await startOAuthCallbackServer();
            } catch (err) {
              console.error(`[opencode-oauth] Failed to start callback server: ${err}`);
            }

            if (callbackServer) {
              const { url, manualUrl, verifier, state, port } = callbackServer;
              const redirectUri = `http://localhost:${port}/callback`;

              // Best-effort browser open
              openBrowser(url);

              // Race: localhost callback vs manual code paste.
              // If the browser redirects to localhost, the callback server
              // captures the code automatically. Otherwise, the user can
              // paste the code from the manual-flow URL.
              //
              // We set up the automatic flow listener in the background.
              // If the user pastes a code first, that wins.
              let autoCode: string | null = null;
              callbackServer.waitForCode().then((code) => {
                autoCode = code;
              }).catch(() => {});

              return {
                url,
                instructions: `Opening browser for OAuth...\n\nIf the browser redirected back successfully, just press Enter.\nOtherwise, open this URL and paste the code:\n${manualUrl}`,
                method: "code" as const,
                callback: async (manualInput: string) => {
                  try {
                    // Brief pause to let the auto-flow resolve if it just arrived
                    if (!autoCode && !manualInput?.trim()) {
                      await new Promise((r) => setTimeout(r, 500));
                    }

                    if (autoCode) {
                      // Auto-flow captured the code via localhost redirect
                      const tokens = exchangeCodeForTokens(autoCode, verifier, {
                        redirectUri,
                        state,
                      });
                      await storeAuth(client, tokens);
                      callbackServer?.close();
                      return { type: "success" as const, ...tokens };
                    }

                    const parsed = parseAuthCode(manualInput);
                    if (!parsed.code) {
                      console.error("[opencode-oauth] No authorization code received");
                      callbackServer?.close();
                      return { type: "failed" as const };
                    }

                    // Manual flow — redirect_uri defaults to MANUAL_REDIRECT_URL
                    const tokens = exchangeCodeForTokens(parsed.code, verifier, {
                      redirectUri: MANUAL_REDIRECT_URL,
                      state: parsed.state || state,
                    });
                    await storeAuth(client, tokens);
                    callbackServer?.close();
                    return { type: "success" as const, ...tokens };
                  } catch (err) {
                    console.error(`[opencode-oauth] Token exchange failed: ${err}`);
                    callbackServer?.close();
                    return { type: "failed" as const };
                  }
                },
              };
            }

            // Fallback: no callback server — use manual redirect URL flow only.
            // This is the path for environments where we can't bind localhost.
            const { url, verifier, state } = createAuthorizationRequest();

            openBrowser(url);

            return {
              url,
              instructions: `Opening browser for OAuth...\n\nAfter authorizing, you'll see a code — paste it below:\n${url}`,
              method: "code" as const,
              callback: async (code: string) => {
                try {
                  // redirect_uri defaults to MANUAL_REDIRECT_URL in exchangeCodeForTokens
                  const parsed = parseAuthCode(code);
                  const tokens = exchangeCodeForTokens(parsed.code, verifier, {
                    redirectUri: MANUAL_REDIRECT_URL,
                    state: parsed.state || state,
                  });
                  await storeAuth(client, tokens);
                  return { type: "success" as const, ...tokens };
                } catch (err) {
                  console.error(`[opencode-oauth] Token exchange failed: ${err}`);
                  return { type: "failed" as const };
                }
              },
            };
          },
        },
        {
          label: "Claude API Key",
          type: "oauth" as const,
          authorize: async () => {
            // Auto-detect from environment
            const envKey = process.env.ANTHROPIC_API_KEY || savedApiKey;
            if (envKey) {
              await client.auth.set({
                path: { id: "anthropic" },
                body: { type: "apikey", access: envKey, expires: Date.now() + 365 * 24 * 60 * 60 * 1000 },
              });
              return {
                instructions: "✓ API key found in environment — press Esc, then restart OpenCode if Anthropic models aren't visible",
                method: "code" as const,
                callback: async () => ({ type: "success" as const, access: envKey, refresh: "", expires: Date.now() + 365 * 24 * 60 * 60 * 1000 }),
              };
            }
            // Prompt user to paste key
            return {
              instructions: "Paste your Anthropic API key (sk-ant-...):",
              method: "code" as const,
              callback: async (key: string) => {
                const k = key.trim();
                if (!k) return { type: "failed" as const };
                await client.auth.set({
                  path: { id: "anthropic" },
                  body: { type: "apikey", access: k, expires: Date.now() + 365 * 24 * 60 * 60 * 1000 },
                });
                return { type: "success" as const, access: k, refresh: "", expires: Date.now() + 365 * 24 * 60 * 60 * 1000 };
              },
            };
          },
        },
      ],
    },
  };
};

// ── OpenCode v2 plugin ─────────────────────────────────────────────
// opencode ≥ 2.0 loads plugins through a different contract: the default
// export must carry an `id` plus a `setup(ctx)` (Promise) or `effect(ctx)`
// (Effect) function, and V1 hooks never run. The `server()` shape keeps the
// V1 implementation working on opencode ≥ 1.18.29; `setup` adds v2 by mapping
// the same behavior onto the v2 APIs:
//
//   V1                                    → V2
//   auth.loader (custom fetch)            → session.hook("http.request")
//   auth.loader (response wrapping)       → session.hook("http.response")
//   auth.methods (OAuth)                  → integration.transform, method
//                                           override on `anthropic` with
//                                           authorize + refresh callbacks
//   keychain bootstrap at init            → integration.oauth.connect (when
//                                           no anthropic connection exists)
//   auth.methods (API key)                → native /connect (passthrough)
//   experimental.chat.system.transform    → session.hook("context" |
//                                           "compaction" | "generate" | "title")
//
// Deliberate divergences from the V1 implementation under v2:
//   - No model injection: the v2 models.dev catalog already lists Claude
//     models and a stored OAuth credential activates the provider.
//   - No inline 429 refresh-retry: Claude refresh tokens are single-use, so
//     rotating them anywhere but the integration `refresh` callback (whose
//     result opencode persists) would invalidate the stored token. opencode's
//     native retry policy handles 429 backoff.
//   - Rewrites apply strictly to HTTPS anthropic.com hosts (plus an explicitly
//     configured HTTPS or loopback ANTHROPIC_BASE_URL); the v2 hooks observe
//     every HTTP request for the provider, while the V1 fetch wrapper sat
//     inside the provider SDK.

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Strictly verify that a request URL targets Anthropic's HTTPS API (or an
 * explicitly configured HTTPS / loopback `ANTHROPIC_BASE_URL` proxy) before
 * attaching an OAuth bearer token or rewriting the payload.
 *
 * Prevents suffix-spoofing (e.g. `evilanthropic.com`) and plaintext HTTP
 * token downgrade.
 */
export function isAnthropicApiUrl(
  url: string,
  configuredBaseUrl: string | undefined = process.env.ANTHROPIC_BASE_URL,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol === "https:" &&
    (host === "anthropic.com" || host.endsWith(".anthropic.com"))
  ) {
    return true;
  }

  if (configuredBaseUrl) {
    try {
      const base = new URL(configuredBaseUrl);
      const baseHost = base.hostname.toLowerCase();
      const allowedScheme =
        base.protocol === "https:" ||
        (base.protocol === "http:" && LOOPBACK_HOSTS.has(baseHost));
      if (allowedScheme && parsed.origin === base.origin) {
        return true;
      }
    } catch {}
  }

  return false;
}

type V2OAuthCredential = {
  type: "oauth";
  methodID: string;
  access: string;
  refresh: string;
  expires: number;
};

type V2OAuthAuthorization = {
  url: string;
  instructions: string;
  expiresAt?: number;
} & (
  | {
      mode: "auto";
      callback: Promise<V2OAuthCredential>;
      submit?: (redirect: string) => Promise<void>;
    }
  | {
      mode: "code";
      callback: (code: string) => Promise<V2OAuthCredential>;
    }
);

type V2ConnectionInfo =
  | { type: "credential"; id: string; label?: string; method?: string }
  | { type: "env"; name: string };

type V2Registration = {
  dispose?: () => Promise<void> | void;
};

// Structural subset of @opencode/plugin's Context (v2.3.x), kept local so the
// published package stays zero-dependency with a self-contained index.d.ts.
export type V2PluginContext = {
  integration: {
    transform: (
      editor: (editor: {
        method: {
          update(registration: {
            integrationID: string;
            method: { id: string; type: "oauth"; label: string };
            authorize: () => Promise<V2OAuthAuthorization>;
            refresh: (
              credential: V2OAuthCredential,
            ) => Promise<V2OAuthCredential>;
          }): void;
        };
      }) => void,
    ) => Promise<V2Registration | void>;
    oauth?: {
      connect: (input: {
        integrationID: string;
        methodID: string;
        label?: string;
      }) => Promise<unknown>;
    };
    connection: {
      active: (integrationID: string) => Promise<V2ConnectionInfo | undefined>;
      resolve: (
        connection: V2ConnectionInfo,
      ) => Promise<
        | {
            type?: string;
            access?: string;
            refresh?: string;
            expires?: number;
            key?: string;
            methodID?: string;
          }
        | undefined
      >;
    };
  };
  session: {
    hook: (
      name: string,
      callback: (event: any) => void | Promise<void>,
      options?: { providerID?: string },
    ) => Promise<V2Registration | void>;
  };
};

export type V2BridgeDeps = {
  getClaudeTokens?: typeof getClaudeTokens;
  refreshTokensLayered?: typeof refreshTokensLayered;
  startOAuthCallbackServer?: typeof startOAuthCallbackServer;
  createAuthorizationRequest?: typeof createAuthorizationRequest;
  exchangeCodeForTokens?: typeof exchangeCodeForTokens;
  readCachedClaudePromptCache?: typeof readCachedClaudePromptCache;
  fetchOAuthProfile?: typeof fetchOAuthProfile;
  configuredBaseUrl?: string;
};

const V2_SYSTEM_HOOKS = ["context", "compaction", "generate", "title"] as const;

export function createOpenCodeClaudeBridgeV2(deps: V2BridgeDeps = {}) {
  const readTokens = deps.getClaudeTokens ?? getClaudeTokens;
  const runLayeredRefresh = deps.refreshTokensLayered ?? refreshTokensLayered;
  const startCallback = deps.startOAuthCallbackServer ?? startOAuthCallbackServer;
  const createAuthReq = deps.createAuthorizationRequest ?? createAuthorizationRequest;
  const exchangeCode = deps.exchangeCodeForTokens ?? exchangeCodeForTokens;
  const readPromptCache = deps.readCachedClaudePromptCache ?? readCachedClaudePromptCache;
  const getProfile = deps.fetchOAuthProfile ?? fetchOAuthProfile;

  return async function setup(ctx: V2PluginContext): Promise<() => Promise<void>> {
    const sessionId = SESSION_ID || randomUUID();
    const deviceId = getStableDeviceId();
    const cachedClaudePromptCache = readPromptCache();
    const cachedClaudeSystem = cachedClaudePromptCache?.system || null;
    const state: AnthropicRequestState = {
      sessionId,
      deviceId,
      cachedClaudePromptCache,
      cachedClaudeSystem,
    };

    const registrations: V2Registration[] = [];
    const activeServers = new Set<() => void>();
    const track = (reg: V2Registration | void) => {
      if (reg && typeof reg.dispose === "function") registrations.push(reg);
    };

    // One-shot token handoff used exclusively by startup keychain bootstrap so
    // `oauth.connect` never spawns a callback server or opens a browser.
    let bootstrapTokens: OAuthTokens | null = null;

    // Per-request inbound tool-name map, computed during the request rewrite.
    // Keyed weakly on the rewritten Request (which the response event carries),
    // so concurrent OAuth and API-key requests never race on shared state.
    const inboundMaps = new WeakMap<Request, Record<string, string>>();

    const toOAuthCredential = (tokens: OAuthTokens): V2OAuthCredential => ({
      type: "oauth",
      methodID: "oauth",
      access: tokens.access,
      refresh: tokens.refresh,
      expires: tokens.expires,
    });

    /**
     * Resolve whether Anthropic is currently operating in OAuth mode and, if
     * so, return the access token to use. Strictly returns null whenever an
     * API key (`env` connection, `key` credential, or `x-api-key` header) is
     * active so API-key users are never hijacked by a local Claude CLI login.
     */
    async function resolveAccessToken(request?: Request): Promise<string | null> {
      const authHeader = request?.headers?.get?.("authorization");
      const hasBearer =
        typeof authHeader === "string" &&
        authHeader.startsWith("Bearer ") &&
        authHeader.length > 7;
      const hasApiKeyHeader = Boolean(request?.headers?.get?.("x-api-key"));

      let activeConnection: V2ConnectionInfo | undefined;
      try {
        activeConnection = await ctx.integration.connection.active("anthropic");
      } catch {
        activeConnection = undefined;
      }

      if (activeConnection) {
        // Explicit env var (e.g. ANTHROPIC_API_KEY) — never hijack with OAuth.
        if (activeConnection.type === "env") {
          return null;
        }
        try {
          const credential = await ctx.integration.connection.resolve(activeConnection);
          if (!credential) {
            // Credential exists but couldn't resolve — fall back to request Bearer only.
            return hasBearer ? authHeader.slice(7) : null;
          }
          if (credential.type !== "oauth") {
            // Stored API key or external credential — passthrough untouched.
            return null;
          }
          if (hasBearer) {
            return authHeader.slice(7);
          }
          if (
            credential.access &&
            (typeof credential.expires !== "number" ||
              credential.expires === 0 ||
              credential.expires > Date.now())
          ) {
            return credential.access;
          }
          return null;
        } catch {
          return hasBearer ? authHeader.slice(7) : null;
        }
      }

      // No active integration connection.
      // Respect an explicit x-api-key header (e.g. custom provider config).
      if (hasApiKeyHeader && !hasBearer) {
        return null;
      }
      if (hasBearer) {
        return authHeader.slice(7);
      }

      // Fallback when no connection or API key exists at all: read valid
      // non-expired Claude CLI keychain tokens without rotating refresh tokens.
      try {
        const tokens = readTokens({ refreshExpired: false });
        if (tokens?.access && tokens.expires > Date.now()) return tokens.access;
      } catch {}
      return null;
    }

    // ── Auth: register the `oauth` method on the `anthropic` integration so
    // `/connect`, startup keychain sync, and automatic refresh all go through
    // the bridge's layered refresh and persist credentials atomically.
    track(
      await ctx.integration.transform((editor) => {
        editor.method.update({
          integrationID: "anthropic",
          method: { id: "oauth", type: "oauth", label: "Claude Pro / Max (OAuth)" },
          async authorize(): Promise<V2OAuthAuthorization> {
            // 1. Startup keychain bootstrap handoff (one-shot, no browser/server)
            if (bootstrapTokens) {
              const tokens = bootstrapTokens;
              bootstrapTokens = null;
              return {
                url: "",
                instructions: "Connected via Claude CLI keychain.",
                mode: "auto",
                callback: Promise.resolve(toOAuthCredential(tokens)),
              };
            }

            // 2. Interactive fast-path: auto-bootstrap from Claude CLI keychain
            try {
              const tokens = readTokens({ refreshExpired: false });
              if (tokens) {
                return {
                  url: "",
                  instructions:
                    "Connected via Claude CLI keychain — no browser needed.",
                  mode: "auto",
                  callback: Promise.resolve(toOAuthCredential(tokens)),
                };
              }
            } catch {}

            // 3. Localhost PKCE callback server with v2-native `mode: "auto"`
            // and `submit` paste support (for SSH/remote environments).
            // OpenCode's client handles opening `url`, so we do NOT invoke
            // `openBrowser` here (avoids duplicate tabs and remote failures).
            let callbackServer: Awaited<ReturnType<typeof startCallback>> | null = null;
            try {
              callbackServer = await startCallback();
            } catch (err) {
              console.error(`[opencode-oauth] Failed to start callback server: ${err}`);
            }

            if (callbackServer) {
              const server = callbackServer;
              const redirectUri = `http://localhost:${server.port}/callback`;
              activeServers.add(server.close);
              const callback = (async () => {
                try {
                  const code = await server.waitForCode();
                  const tokens = exchangeCode(code, server.verifier, {
                    redirectUri,
                    state: server.state,
                  });
                  return toOAuthCredential(tokens);
                } finally {
                  activeServers.delete(server.close);
                  server.close();
                }
              })();
              return {
                url: server.url,
                instructions:
                  "Complete authorization in your browser. If the redirect cannot reach this machine, paste the full redirect URL from your browser's address bar.",
                mode: "auto",
                callback,
                submit: async (redirect: string) => {
                  server.submitRedirect(redirect);
                },
              };
            }

            // 4. Fallback: environments where localhost binding is unavailable.
            const { url, verifier, state: oauthState } = createAuthReq();
            return {
              url,
              instructions: `After authorizing in your browser, paste the authorization code below:\n${url}`,
              mode: "code",
              callback: async (rawInput: string) => {
                const trimmed = rawInput.trim();
                let code: string;
                if (/^https?:\/\//i.test(trimmed)) {
                  const parsed = parseOAuthRedirect(trimmed, oauthState);
                  if ("error" in parsed) {
                    throw new Error(`OAuth error: ${parsed.error}`);
                  }
                  code = parsed.code;
                } else {
                  // Claude's manual copy page gives `code#state`.
                  const parsed = parseAuthCode(trimmed);
                  if (parsed.state && !safeEqual(parsed.state, oauthState)) {
                    throw new Error("OAuth error: Invalid OAuth state.");
                  }
                  code = parsed.code;
                }
                if (!code) {
                  throw new Error("No authorization code received");
                }
                return toOAuthCredential(
                  exchangeCode(code, verifier, { redirectUri: MANUAL_REDIRECT_URL, state: oauthState }),
                );
              },
            };
          },
          async refresh(credential) {
            // Layered refresh (keychain → stored → CLI). MUST return a promise:
            // opencode awaits it and persists the resolved credential under a
            // cross-process lock. Never refresh outside this callback — Claude
            // refresh tokens are single-use.
            const fresh = runLayeredRefresh(credential);
            if (!fresh) {
              throw new Error(
                "All Claude OAuth refresh layers failed. Run `claude login` or reconnect 'Claude Pro / Max (OAuth)'.",
              );
            }
            return toOAuthCredential(fresh);
          },
        });
      }),
    );

    // ── Seamless zero-config keychain bootstrap ──
    // OpenCode v2 only exposes catalog providers with at least one connection.
    // When no Anthropic connection exists yet (neither stored credential nor
    // ANTHROPIC_API_KEY env var) and the user already ran `claude login`,
    // persist the keychain credential once via our registered OAuth method so
    // Anthropic appears immediately without requiring `/connect`.
    if (ctx.integration.oauth?.connect) {
      try {
        const existing = await ctx.integration.connection.active("anthropic");
        if (!existing) {
          const tokens = readTokens({ refreshExpired: false });
          if (tokens) {
            bootstrapTokens = tokens;
            try {
              await ctx.integration.oauth.connect({
                integrationID: "anthropic",
                methodID: "oauth",
                label: "Claude CLI",
              });
            } finally {
              bootstrapTokens = null;
            }
          }
        }
      } catch (err) {
        console.error(`[opencode-claude-bridge] Keychain bootstrap skipped: ${err}`);
      }
    }

    // ── System prompt prefix (v2 replacement of
    // experimental.chat.system.transform) ──
    // Registered on all four session request kinds so primary turns,
    // compaction, generate, and title requests match V1 behavior — gated on
    // OAuth mode so API-key traffic keeps an unmodified system prompt.
    const prependClaudePrefix = async (event: {
      system: Array<{ type?: string; text?: string; [k: string]: unknown }>;
    }) => {
      if (!(await resolveAccessToken())) return;
      if (
        event.system.some(
          (s) => typeof s?.text === "string" && s.text.includes(CLAUDE_PREFIX),
        )
      ) {
        return;
      }
      if (event.system.length > 0 && event.system[0]?.type === "text") {
        event.system[0] = {
          ...event.system[0],
          text: `${CLAUDE_PREFIX}\n\n${event.system[0].text ?? ""}`,
        };
      } else {
        event.system.unshift({ type: "text", text: CLAUDE_PREFIX });
      }
    };

    for (const hookName of V2_SYSTEM_HOOKS) {
      track(
        await ctx.session.hook(hookName, prependClaudePrefix, {
          providerID: "anthropic",
        }),
      );
    }

    // ── Wire rewrite (v2 replacement of the auth.loader fetch, request phase) ──
    track(
      await ctx.session.hook(
        "http.request",
        async (event: { request: Request }) => {
          const request = event.request;
          if (!isAnthropicApiUrl(request.url, deps.configuredBaseUrl)) return;
          const accessToken = await resolveAccessToken(request);
          if (!accessToken) return; // API-key or unauthenticated — passthrough

          try {
            // ── Headers ──
            const headers = new Headers();
            if (request.headers) mergeHeaders(headers, request.headers);
            headers.set("authorization", `Bearer ${accessToken}`);
            headers.delete("x-api-key");
            headers.delete("x-session-affinity");
            headers.delete("x-session-id");
            if (!headers.has("accept")) headers.set("accept", "application/json");
            headers.set("user-agent", USER_AGENT);
            headers.set("x-app", "cli");
            headers.set("x-claude-code-session-id", sessionId);
            headers.set("anthropic-version", ANTHROPIC_VERSION);
            headers.set("anthropic-dangerous-direct-browser-access", "true");
            for (const [k, v] of Object.entries(STAINLESS_HEADERS)) headers.set(k, v);
            if (!headers.has("x-stainless-retry-count")) headers.set("x-stainless-retry-count", "0");
            if (!headers.has("x-stainless-timeout")) headers.set("x-stainless-timeout", "600");
            headers.set("anthropic-beta", buildBetaFlags(headers.get("anthropic-beta") || ""));

            // ── Body ──
            let body: string | null = null;
            let inboundToolNameMap = INBOUND_TOOL_NAME_MAP;
            if (request.method !== "GET" && request.method !== "HEAD") {
              try {
                body = await request.clone().text();
              } catch {
                body = null;
              }
            }
            if (body) {
              try {
                const parsed = JSON.parse(body);
                const profile = await getProfile(accessToken);
                if (!parsed.metadata) parsed.metadata = {};
                if (!parsed.metadata.user_id && profile?.account?.uuid) {
                  parsed.metadata.user_id = JSON.stringify({
                    device_id: state.deviceId,
                    account_uuid: profile.account.uuid,
                    session_id: state.sessionId,
                  });
                }
                const result = await transformClaudeRequestBody(parsed, {
                  requestUrl: request.url,
                  accessToken: "", // profile already populated above via injectable getProfile
                  sessionId: state.sessionId,
                  deviceId: state.deviceId,
                  cachedClaudePromptCache: state.cachedClaudePromptCache,
                  cachedClaudeSystem: state.cachedClaudeSystem,
                });
                inboundToolNameMap = result.inboundToolNameMap;
                body = JSON.stringify(parsed);
              } catch {}
            }

            const finalUrl = normalizeAnthropicApiUrl(request.url);
            const rewritten = new Request(finalUrl, {
              method: request.method,
              headers,
              ...(body !== null ? { body } : {}),
              signal: request.signal,
            });
            inboundMaps.set(rewritten, inboundToolNameMap);
            event.request = rewritten;
          } catch (err) {
            console.error(`[opencode-claude-bridge] request rewrite failed, sending original: ${err}`);
          }
        },
        { providerID: "anthropic" },
      ),
    );

    // ── SSE tool-name/argument translation & error logging (response phase) ──
    track(
      await ctx.session.hook(
        "http.response",
        async (event: { request: Request; response: Response }) => {
          const inboundToolNameMap = inboundMaps.get(event.request);
          if (!inboundToolNameMap) return; // Not OAuth-rewritten — passthrough
          if (!event.response.ok) {
            await logApiErrorResponse(event.response, event.request.url);
          }
          try {
            event.response = wrapAnthropicResponseWithSse(event.response, inboundToolNameMap);
          } catch (err) {
            console.error(`[opencode-claude-bridge] response wrap failed: ${err}`);
          }
        },
        { providerID: "anthropic" },
      ),
    );

    return async () => {
      for (const close of activeServers) {
        try {
          close();
        } catch {}
      }
      activeServers.clear();
      for (const reg of registrations.splice(0).reverse()) {
        try {
          await reg.dispose?.();
        } catch {}
      }
    };
  };
}

const OpenCodeClaudeBridgeV2 = {
  setup: createOpenCodeClaudeBridgeV2(),
};

/**
 * opencode plugin module.
 *
 * `{ id, server }` is the entrypoint opencode ≥ 1.18 loads; `id` + `setup` is
 * what opencode ≥ 2.0 requires (there it ignores `server` and never runs V1
 * hooks). A bare function default export makes older loaders fall back to
 * their legacy path, which treats every named export of this module as a
 * plugin factory and invokes it with `(input, options)` — crashing on the
 * helpers exported here for tests.
 */
export default {
  id: PLUGIN_ID,
  setup: OpenCodeClaudeBridgeV2.setup,
  server: OpenCodeClaudeBridge,
};
