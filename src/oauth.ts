import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, appendFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import {
  CLIENT_ID,
  CLIENT_SECRET,
  TOKEN_URL,
  AUTHORIZE_URL,
  MANUAL_REDIRECT_URL,
  SCOPES,
  USER_AGENT,
} from "./constants.js";
import { RETRYABLE_STATUSES, getTokenRetryDelayMs } from "./retry.js";

/** Write debug info for token endpoint requests/responses to a file. */
function logTokenDebug(label: string, data: string): void {
  try {
    const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
    const logPath = join(dataHome, "opencode", "log", "claude-bridge-oauth-debug.log");
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(
      logPath,
      `[${new Date().toISOString()}] ${label}\n${data}\n\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    // Debug logging must never break the auth flow.
  }
}

export interface OAuthTokens {
  access: string;
  refresh: string;
  expires: number;
}

export interface OAuthCallbackServer {
  /** The URL the user should open to authorize. */
  url: string;
  /** A manual-flow URL the user can paste a code from if localhost redirect doesn't work. */
  manualUrl: string;
  /** The PKCE code verifier (needed for token exchange). */
  verifier: string;
  /** The state parameter (used for CSRF validation). */
  state: string;
  /** The port the local server is listening on. */
  port: number;
  /** Wait for the authorization code to arrive via localhost redirect. Resolves with the code. */
  waitForCode: () => Promise<string>;
  /**
   * Accept a pasted redirect URL (for remote/SSH environments where the
   * browser cannot reach localhost). Validates `state` identically to the
   * browser callback; throws on invalid paste without aborting the attempt.
   */
  submitRedirect: (redirectUrl: string) => void;
  /** Stop the callback server. */
  close: () => void;
}

function base64url(buf: Buffer): string {
  return buf.toString("base64url").replace(/=+$/, "");
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Validate and extract the authorization code (or OAuth error) from a pasted
 * redirect URL, enforcing CSRF `state` equality. Throws a user-facing error
 * if the paste is malformed, belongs to a different sign-in, or lacks a code.
 */
export function parseOAuthRedirect(
  raw: string,
  expectedState: string,
): { code: string } | { error: string } {
  const value = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Paste the full URL from the browser's address bar");
  }
  const receivedState = parsed.searchParams.get("state");
  if (!receivedState || !safeEqual(receivedState, expectedState)) {
    throw new Error("This URL belongs to a different sign-in");
  }
  const error =
    parsed.searchParams.get("error_description") || parsed.searchParams.get("error");
  if (error) {
    return { error };
  }
  const code = parsed.searchParams.get("code");
  if (!code) {
    throw new Error("The URL does not contain an authorization code");
  }
  return { code };
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function buildTokenCurlArgs(payload: string): string[] {
  return [
    "-s",
    "-w",
    "\n__HTTP_STATUS__%{http_code}",
    "-X",
    "POST",
    TOKEN_URL,
    "-H",
    "Content-Type: application/x-www-form-urlencoded",
    "-H",
    `User-Agent: ${USER_AGENT}`,
    "-d",
    payload,
  ];
}

/**
 * curl-based token exchange to avoid Bun/runtime fetch injecting
 * forbidden headers (Origin, Referer, Sec-Fetch-*) that trigger 429s.
 *
 * OAuth 2.0 token endpoints (RFC 6749) require
 * `application/x-www-form-urlencoded`, not JSON. Anthropic's token endpoint
 * returns `400 Invalid request format` when it receives JSON.
 */
function curlPost(
  body: Record<string, string>,
  retries = 3,
): { status: number; body: string } {
  const payload = Object.entries(body)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");

  // Debug: log the request being sent (redacting secrets)
  const redacted = Object.entries(body)
    .map(([k, v]) =>
      k.toLowerCase().includes("secret") || k.toLowerCase().includes("code")
        ? `${k}=***REDACTED***`
        : `${k}=${encodeURIComponent(v)}`,
    )
    .join("&");
  logTokenDebug("token request", `POST ${TOKEN_URL}\n${redacted}`);

  for (let attempt = 0; attempt < retries; attempt++) {
    let retryDelayMs: number;
    try {
      const result = execFileSync(
        "curl",
        buildTokenCurlArgs(payload),
        {
          timeout: 30000,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      const parts = result.split("\n__HTTP_STATUS__");
      const status = parseInt(parts[parts.length - 1], 10);
      const responseBody = parts.slice(0, -1).join("\n__HTTP_STATUS__");

      // Debug: log the full response body on non-200
      if (status !== 200) {
        logTokenDebug(
          "token response",
          `HTTP ${status}\n${responseBody.slice(0, 2000)}`,
        );
      }

      if (!RETRYABLE_STATUSES.has(status) || attempt === retries - 1) {
        return { status, body: responseBody };
      }
      // Null when the endpoint asks for a longer wait than this blocking call
      // should sit through: hand its real answer back instead.
      const delayMs = getTokenRetryDelayMs(status, responseBody, attempt);
      if (delayMs === null) return { status, body: responseBody };
      retryDelayMs = delayMs;

      console.error(
        `[opencode-oauth] Token endpoint ${status} (attempt ${attempt + 1}/${retries}), retrying...`,
      );
    } catch (err) {
      if (attempt === retries - 1) throw err;
      retryDelayMs = 1000 * Math.pow(2, attempt) + Math.random() * 1000;
    }
    sleep(retryDelayMs);
  }

  // Unreachable: the last attempt always returns or throws.
  throw new Error("Token endpoint request was not attempted");
}

export function extractOAuthErrorDetail(body: string): string {
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string; type?: string } | string;
      error_description?: string;
      message?: string;
    };
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
    if (parsed.error && typeof parsed.error === "object" && parsed.error.message?.trim()) {
      return parsed.error.message.trim();
    }
    if (parsed.error_description?.trim()) return parsed.error_description.trim();
    if (parsed.message?.trim()) return parsed.message.trim();
  } catch {}
  return body.trim();
}

function parseTokenResponse(status: number, body: string, label: string): OAuthTokens {
  if (status !== 200) {
    throw new Error(`${label} failed (${status}): ${extractOAuthErrorDetail(body)}`);
  }
  const data = JSON.parse(body) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };
  return {
    access: data.access_token,
    refresh: data.refresh_token,
    expires: Date.now() + data.expires_in * 1000,
  };
}

/**
 * Build PKCE challenge and state, then construct both automatic (localhost
 * redirect) and manual (platform.claude.com redirect) authorization URLs.
 */
function buildAuthUrls(
  port: number,
  pkce?: { verifier: string; challenge: string; state: string },
): { automaticUrl: string; manualUrl: string; verifier: string; state: string } {
  const verifier = pkce?.verifier ?? base64url(randomBytes(64));
  const challenge = pkce?.challenge ?? base64url(createHash("sha256").update(verifier).digest());
  const state = pkce?.state ?? base64url(randomBytes(32));

  const automaticRedirectUri = `http://localhost:${port}/callback`;

  const buildUrl = (redirectUri: string): string => {
    const params = new URLSearchParams({
      code: "true",
      client_id: CLIENT_ID,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: SCOPES,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    });
    return `${AUTHORIZE_URL}?${params}`;
  };

  return {
    automaticUrl: buildUrl(automaticRedirectUri),
    manualUrl: buildUrl(MANUAL_REDIRECT_URL),
    verifier,
    state,
  };
}

/**
 * Start a local HTTP server to receive the OAuth callback redirect.
 * Returns a server handle with the authorization URLs, a promise that
 * resolves when the auth code arrives, and a close() method.
 *
 * This matches Claude Code's approach: an ephemeral port on localhost
 * captures the redirect. The redirect_uri includes the real port.
 */
export function startOAuthCallbackServer(): Promise<OAuthCallbackServer> {
  return new Promise((resolve, reject) => {
    const verifier = base64url(randomBytes(64));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const state = base64url(randomBytes(32));

    let settled = false;
    let codeResolve: ((code: string) => void) | null = null;
    let codeReject: ((err: Error) => void) | null = null;
    const codePromise = new Promise<string>((res, rej) => {
      codeResolve = res;
      codeReject = rej;
    });

    const settleCode = (code: string): boolean => {
      if (settled) return false;
      settled = true;
      codeResolve?.(code);
      return true;
    };

    const settleError = (err: Error): boolean => {
      if (settled) return false;
      settled = true;
      codeReject?.(err);
      return true;
    };

    const escapeHtml = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url || "/", "http://localhost");

      if (url.pathname === "/callback") {
        const receivedState = url.searchParams.get("state");
        if (!receivedState || !safeEqual(receivedState, state)) {
          // Reject forged/mismatched-state requests without aborting the
          // legitimate in-flight authorization attempt.
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end("<html><body><h2>Authorization failed</h2><p>Invalid OAuth state.</p></body></html>");
          return;
        }

        if (settled) {
          res.writeHead(409, { "Content-Type": "text/plain" });
          res.end("OAuth callback already received");
          return;
        }

        const code = url.searchParams.get("code");
        const error = url.searchParams.get("error");

        if (error) {
          const desc = url.searchParams.get("error_description") || error;
          res.writeHead(400, { "Content-Type": "text/html" });
          res.end(`<html><body><h2>Authorization failed</h2><p>${escapeHtml(desc)}</p><p>You can close this window.</p></body></html>`);
          settleError(new Error(`OAuth error: ${desc}`));
          return;
        }

        if (code) {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end("<html><body><h2>Authorization successful</h2><p>You can close this window and return to OpenCode.</p></body></html>");
          settleCode(code);
          return;
        }

        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Missing authorization code");
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    });

    // Timeout: close the server after 5 minutes if no code arrives
    const timeout = setTimeout(() => {
      settleError(new Error("OAuth callback timed out after 5 minutes"));
      server.close();
    }, 5 * 60 * 1000);
    timeout.unref?.();

    // Listen on port 0 = OS assigns an ephemeral port
    server.listen(0, "localhost", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        clearTimeout(timeout);
        reject(new Error("Failed to get server address"));
        return;
      }

      const port = addr.port;
      const { automaticUrl, manualUrl } = buildAuthUrls(port, { verifier, challenge, state });

      resolve({
        url: automaticUrl,
        manualUrl,
        verifier,
        state,
        port,
        waitForCode: () => codePromise,
        submitRedirect: (redirectUrl: string) => {
          const parsed = parseOAuthRedirect(redirectUrl, state);
          if ("error" in parsed) {
            settleError(new Error(`OAuth error: ${parsed.error}`));
            return;
          }
          settleCode(parsed.code);
        },
        close: () => {
          clearTimeout(timeout);
          server.close();
        },
      });
    });

    server.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

/**
 * Legacy createAuthorizationRequest for backward compatibility.
 * Uses MANUAL_REDIRECT_URL since there's no local server.
 */
export function createAuthorizationRequest(
  redirectUri?: string,
): { url: string; verifier: string; state: string } {
  const verifier = base64url(randomBytes(64));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(32));

  const params = new URLSearchParams({
    code: "true",
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: redirectUri || MANUAL_REDIRECT_URL,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });

  return { url: `${AUTHORIZE_URL}?${params}`, verifier, state };
}

export function parseAuthCode(raw: string): { code: string; state?: string } {
  let text = raw.trim();
  let state: string | undefined;

  // Handle URL form: http://localhost:PORT/callback?code=...&state=...
  if (text.includes("?")) {
    try {
      const url = new URL(text);
      const c = url.searchParams.get("code");
      const s = url.searchParams.get("state");
      if (c) text = c;
      if (s) state = s;
    } catch {
      const codeMatch = text.match(/[?&]code=([^&#]+)/);
      const stateMatch = text.match(/[?&]state=([^&#]+)/);
      if (codeMatch) text = codeMatch[1];
      if (stateMatch) state = stateMatch[1];
    }
  }

  // Handle code#state form (as provided by Claude's manual copy page)
  if (text.includes("#")) {
    const parts = text.split("#");
    text = parts[0];
    if (parts[1]) state = parts[1];
  }

  return { code: text.trim(), state };
}

export function exchangeCodeForTokens(
  code: string,
  verifier: string,
  options?: {
    redirectUri?: string;
    state?: string;
  },
): OAuthTokens {
  // If the raw code was passed directly with a #state fragment
  let resolvedCode = code;
  let resolvedState = options?.state;

  if (resolvedCode.includes("#")) {
    const parsed = parseAuthCode(resolvedCode);
    resolvedCode = parsed.code;
    if (parsed.state) {
      resolvedState = parsed.state;
    }
  }

  const payload: Record<string, string> = {
    grant_type: "authorization_code",
    code: resolvedCode,
    redirect_uri: options?.redirectUri || MANUAL_REDIRECT_URL,
    client_id: CLIENT_ID,
    code_verifier: verifier,
  };

  if (resolvedState) {
    payload.state = resolvedState;
  }
  if (CLIENT_SECRET) payload.client_secret = CLIENT_SECRET;

  const { status, body } = curlPost(payload);
  return parseTokenResponse(status, body, "Token exchange");
}

export function refreshTokens(refreshToken: string): OAuthTokens {
  const body: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: CLIENT_ID,
  };
  if (CLIENT_SECRET) body.client_secret = CLIENT_SECRET;
  const { status, body: responseBody } = curlPost(body);
  return parseTokenResponse(status, responseBody, "Token refresh");
}
