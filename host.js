// Rembric memory plugin for DeepSeek Harness.
//
// Mirrors the upstream Rembric Pi plugin: discovers the Rembric MCP tool set on the
// session's own project endpoint (cached per endpoint, never the bare /mcp), registers
// every tool under an underscored name on each agent, and forwards the
// server's usage crib-sheet into the system prompt. Project selection follows the
// working directory (.rembric file / env / git binding), exactly like the Pi client.
//
// The token is a credential reference: set it from the chat with
// /rembric-login <token> — it lands in DSH's credential store under
// REMBRIC_API_TOKEN. An exported REMBRIC_API_TOKEN works as an ambient fallback;
// the store wins when both exist. The server URL comes from plugin config, then
// REMBRIC_SERVER_URL, then the local default.

import { createAgentLink } from "./agent-link.js";
import { createMcpClient } from "./mcp-client.js";
import { resolveProject, buildEndpoint } from "./project.js";
import { createSessionCore, underscoreToolNames } from "./session-core.js";
import { registerRembricCommands, wireFileRecall, wireSubagentLearnings } from "./commands.js";
import { registerVerifyRoute } from "./verify-route.js";
import { registerConfigRoute } from "./config-route.js";

// Re-exported so the rewrite helpers are reachable from the host module;
// session-core.js holds the single implementation.
export { underscoreToolNames };

export const name = "dsh-rembric-plugin";
export const inject = [
  "tools",
  "systemPrompt",
  "credentials",
  "workingDirectory",
  "agents",
  "commands",
];

const CREDENTIAL_REF = "REMBRIC_API_TOKEN";

// Ambient credential layers named by the credentials provider: the process
// environment and the dotenv files. Anything else the provider reports as a
// source — "file" (the local provider's writable store) or a future
// "keychain" — is treated as the store. The assumption is documented here
// rather than hard-coded to "file" so a new store backend still reads as
// "store" instead of silently degrading to "env".
const AMBIENT_CREDENTIAL_SOURCES = new Set(["env", "project-env", "user-env"]);
const DISCOVERY_TIMEOUT_MS = 10_000;
const DEFAULT_SERVER_URL = "http://127.0.0.1:8790";

// Recursively rewrite every "description" string in a JSON Schema so the model
// only ever sees underscored tool names.
export function renameToolsInDescriptions(node) {
  if (Array.isArray(node)) return node.map(renameToolsInDescriptions);
  if (node && typeof node === "object") {
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      out[key] =
        key === "description" && typeof value === "string"
          ? underscoreToolNames(value)
          : renameToolsInDescriptions(value);
    }
    return out;
  }
  return node;
}

function declaresSessionId(schema) {
  return Boolean(
    schema &&
    schema.type === "object" &&
    schema.properties &&
    Object.prototype.hasOwnProperty.call(schema.properties, "sessionId"),
  );
}

// When the agent's session is registered with Rembric and the model did not supply
// a sessionId, inject the DSH session id so the server attaches the call correctly.
function withHostSessionId(params, core, sessionId) {
  if (!core || !sessionId || !core.isRegistered(sessionId)) return params;
  if (params && typeof params === "object" && params.sessionId) return params;
  return { ...params, sessionId };
}

// Session id of an Agent as a plain string. The plugin keys its indexes on
// `agent.session.id`; the CommandInvocation contract exposes the bare
// `agent.id`, so accept either and normalize for Map lookups.
function sessionIdOf(agent) {
  const sid = agent?.session?.id ?? agent?.id;
  return sid ? String(sid) : "";
}

// Plain-fetch transport for the session core (same Bearer style as mcp-client).
// Returns the Response on arrival, null on any network/abort failure so the
// core's `if (!res)` guards treat it as a failed call.
function makePostTransport(baseUrl, apiToken) {
  return async function post(path, body, timeoutMs = 3000) {
    try {
      return await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return null;
    }
  };
}

// Join the text blocks of a message content array.
function extractText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

// Build the synthetic UserMessage that carries one nudge line.
// `createUserMessage` from @deepseek-ai/dsh-llm is not importable from this
// plugin's module graph (the Cordis loader resolves bare specifiers natively
// from the plugin's install dir, which has no dsh-llm), so the message is
// constructed as a literal matching the UserMessage shape:
//   { id, role: 'user', content: ContentBlock[], source: MessageSource }
// The source kind is the custom producer kind 'rembric'. The MessageSourceMap
// is merge-extensible ("each producer declares its own kind in its own
// module... consumers fall through unknown kinds"), and crucially it is NOT
// 'user', so injected nudges never re-trigger the human-prompt capture path.
let nudgeSeq = 0;
function makeNudgeMessage(nudgeText) {
  const id =
    (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `rembric-${Date.now().toString(36)}-${(nudgeSeq++).toString(36)}`) + "";
  return {
    id,
    role: "user",
    content: [{ type: "text", text: underscoreToolNames(nudgeText) }],
    source: { kind: "rembric" },
  };
}

// The token is a credential reference (ADR 0001): a named slot in DSH's
// credential store, resolved through ctx.credentials with the ambient
// environment as the fallback. The store is authoritative when it has a
// value; an empty stored value counts as absent. The plugin never writes the
// token back into the environment.
export async function resolveToken(ctx, env = process.env) {
  try {
    const resolved = await ctx.credentials.resolve(CREDENTIAL_REF);
    if (resolved && typeof resolved.value === "string" && resolved.value.trim()) {
      return {
        value: resolved.value.trim(),
        source: AMBIENT_CREDENTIAL_SOURCES.has(resolved.source) ? "env" : "store",
      };
    }
  } catch {
    // Provider failure: treat as absent and fall through to the ambient fallback.
  }
  const fromEnv =
    env && typeof env.REMBRIC_API_TOKEN === "string" ? env.REMBRIC_API_TOKEN.trim() : "";
  if (fromEnv) return { value: fromEnv, source: "env" };
  return { value: null, source: "none" };
}

// Read one plugin config field that may arrive as a plain value or wrapped in a
// live settings value (Volatile<T> exposes .get()). Never caches: a volatile
// field must reflect the current setting on every read.
export function readConfigValue(value) {
  if (value && typeof value === "object" && typeof value.get === "function") return value.get();
  return value;
}

// Effective server URL and where it came from: plugin config (volatile-aware)
// > REMBRIC_SERVER_URL > local default. Trailing slashes are stripped.
export function resolveServerUrl(config, env = process.env) {
  const fromConfig = String(readConfigValue(config?.serverUrl) ?? "").trim();
  if (fromConfig) return { url: fromConfig.replace(/\/+$/, ""), origin: "config" };
  const fromEnv = String(env?.REMBRIC_SERVER_URL ?? "").trim();
  if (fromEnv) return { url: fromEnv.replace(/\/+$/, ""), origin: "env" };
  return { url: DEFAULT_SERVER_URL, origin: "default" };
}

// Map any error thrown by a connection attempt onto one honest message.
// The single shared connection check and the settings card both
// classify through here so the user always sees the same wording per failure
// mode: rejected token / no project access / no MCP at the address / timeout /
// unreachable host.
export function classifyConnectionFailure(error) {
  const status = error && typeof error === "object" ? error.status : undefined;
  if (status === 401)
    return { kind: "rejected-token", message: "the server rejected the token (HTTP 401)" };
  if (status === 403)
    return {
      kind: "no-project-access",
      message: "the token has no access to this project (HTTP 403)",
    };
  if (status === 404)
    return { kind: "no-mcp", message: "no MCP endpoint at this address (HTTP 404)" };
  const name = error && typeof error === "object" ? String(error.name ?? "") : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return { kind: "timeout", message: "the server did not answer in time" };
  }
  return { kind: "unreachable", message: "the host could not be reached" };
}

// The single shared connection check (CONTEXT.md "Connection check"): an
// authentication probe — does the server accept this token. /rembric-login and
// the settings card probe through here so every probing surface reports the
// same verdicts: authentication rejection → invalid, project-access rejection
// → accepted without tool count, success → accepted with the discovered tool
// count and server name. /rembric-status deliberately does NOT probe — it
// reports cached session state (toolCount captured at setup). fetchImpl is
// injectable so tests run without a network.
export async function checkConnection({
  serverUrl,
  token,
  slug = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
} = {}) {
  const trimmed = token == null ? "" : String(token).trim();
  if (!trimmed) {
    return { ok: false, kind: "no-token", message: "no token is configured" };
  }
  const client = createMcpClient(buildEndpoint(serverUrl, slug), trimmed, null, fetchImpl);
  const signal = AbortSignal.timeout(timeoutMs);
  let initResult = null;
  try {
    initResult = await client.initialize(signal);
    const tools = await client.listTools(signal);
    return { ok: true, toolCount: tools.length, serverName: initResult?.serverInfo?.name ?? null };
  } catch (error) {
    const failure = classifyConnectionFailure(error);
    // Spec #26 T5: this check answers "is the token valid", not "can it see
    // the default project". A project-access rejection proves the token
    // authenticated — only access was refused — so it counts as accepted,
    // with the server name from the handshake when there was one.
    if (failure.kind === "no-project-access") {
      return { ok: true, toolCount: null, serverName: initResult?.serverInfo?.name ?? null };
    }
    return { ok: false, ...failure };
  }
}

// ---- per-endpoint discovery cache --------------------------------------------
// Discovery belongs to the session's resolved project (spec #26 T4): tools and
// crib-sheet are fetched from the session's own project endpoint, never from the
// bare /mcp endpoint (the implicit `default`). Entries are keyed by endpoint and
// shared by sessions resolving to the same project; concurrent sessions on one
// endpoint share the in-flight promise. A failed discovery is NOT cached — the
// next session retries immediately (the old global failure cooldown is gone).

const discoveryCache = new Map(); // endpoint -> Promise<{ tools, instructions }>

function ensureDiscovery(serverUrl, token, slug) {
  const endpoint = buildEndpoint(serverUrl, slug);
  let pending = discoveryCache.get(endpoint);
  if (!pending) {
    pending = (async () => {
      // Session-agnostic request: no fingerprint header — a shared discovery must
      // not carry one session's repository identity.
      const client = createMcpClient(endpoint, token, null);
      const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
      await client.initialize(signal);
      const tools = await client.listTools(signal);
      return { tools, instructions: client.instructions() };
    })();
    discoveryCache.set(endpoint, pending);
    pending.catch(() => {
      if (discoveryCache.get(endpoint) === pending) discoveryCache.delete(endpoint);
    });
  }
  return pending;
}

// Resolve a tool name for a direct client.callTool(). Commands are written with
// the underscored names DSH registers the tools under (how the model sees them),
// but the MCP server only knows the name it advertised at discovery — dotted for
// Rembric (`memory.search`). Try the given name, then its dotted form, then its
// underscored form, so the call works whichever convention the server uses.
// The candidate set is the CALLING session's own discovered tools (spec #26 T4):
// one project's tool set must never rename another project's calls.
function resolveToolName(preferred, state) {
  const name = String(preferred ?? "");
  const tools = state?.tools ?? [];
  if (tools.length === 0) return name;
  const names = new Set(tools.map((tool) => tool?.name).filter(Boolean));
  if (names.has(name)) return name;
  const dotted = name.replace(/_/g, ".");
  if (names.has(dotted)) return dotted;
  const underscored = name.replace(/\./g, "_");
  if (names.has(underscored)) return underscored;
  return name;
}

const warned = new Set(); // de-duplicate one-line warnings

function warnOnce(ctx, message) {
  if (warned.has(message)) return;
  warned.add(message);
  try {
    ctx.logger.warn(`rembric: ${message}`);
  } catch {
    // logger unavailable; nothing else to do.
  }
}

function buildToolDef(tool, client, stateRef) {
  const attaches = declaresSessionId(tool.inputSchema);
  const underscored = tool.name.replace(/\./g, "_");
  return {
    name: underscored,
    description: underscoreToolNames(tool.description ?? tool.name),
    parameters: renameToolsInDescriptions(tool.inputSchema ?? { type: "object", properties: {} }),
    output: {
      schema: { type: "string" },
      render: (_args, value) => [{ type: "text", text: String(value ?? "") }],
    },
    execute: async (args, exec) => {
      let finalArgs = args ?? {};
      if (attaches) {
        const core = stateRef?.core;
        const sid = exec?.agent?.session?.id;
        finalArgs = withHostSessionId(finalArgs, core, sid);
      }
      const { text, isError } = await client.callTool(tool.name, finalArgs, exec.signal);
      if (isError) throw new Error(text || "Rembric tool returned an error");
      return text;
    },
  };
}

// apply() wires one plugin activation. Per ADR-0004 the Agent link owns every
// connection (resolution, discovery, client, core, the session index); the
// Host owns only DSH resources — the inject fiber, tool definitions, notice
// sections, event wiring — and supplies the link its attach/detach pair.
export function apply(ctx, config) {
  // The Host's agent-to-fiber map: what attach put on each agent, so detach
  // can take it down. The link's own index owns the connection; this map owns
  // nothing but the fiber.
  const attached = new Map(); // session id -> { agent, fiber }

  // Commands and tool definitions keep using a client-shaped object; every
  // call routes through the outcome's own call (compat shim, spec #33).
  function shimClient(outcome) {
    return {
      callTool: async (name, args, signal) => ({
        text: await outcome.call(name, args, signal),
        isError: false,
      }),
    };
  }

  // Attach: put the outcome onto the agent as DSH resources — exactly one
  // fiber per agent. Connected registers the tool set plus the crib-sheet;
  // off/refused register their remedy notice as a prompt section. A failed
  // inject leaves the link's record in place with a warning, never a silent
  // half-state.
  function attach(agent, outcome) {
    const sid = sessionIdOf(agent);
    const connected = outcome.kind === "connected";
    const names = connected ? ["systemPrompt", "tools"] : ["systemPrompt"];
    try {
      const fiber = agent.ctx.inject(names, (scope) => {
        if (connected) {
          const client = shimClient(outcome);
          for (const tool of outcome.tools) {
            try {
              scope.tools.register(buildToolDef(tool, client, outcome));
            } catch (error) {
              // A name collision or schema rejection must not break the whole set.
              try {
                ctx.logger.warn(
                  `rembric: skipped tool ${tool.name}: ${error instanceof Error ? error.message : String(error)}`,
                );
              } catch {
                // ignore
              }
            }
          }
          if (outcome.instructions) {
            scope.systemPrompt.section({
              name: "context:rembric",
              order: 1000,
              text: underscoreToolNames(outcome.instructions),
              interpolate: false,
            });
          }
        } else {
          scope.systemPrompt.section({
            name: "context:rembric",
            order: 1000,
            text: outcome.notice,
            interpolate: false,
          });
        }
      });
      attached.set(sid, { agent, fiber });
    } catch (error) {
      const where = outcome.slug ?? outcome.mode ?? outcome.reason ?? "agent";
      warnOnce(
        ctx,
        `off — could not register for '${where}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Detach: take the fiber down and forget it. unlink calls this as its single
  // removal step, so shutdown and a later relink dispose exactly the same way.
  function detach(agent) {
    const sid = sessionIdOf(agent);
    const entry = attached.get(sid);
    if (!entry) return;
    attached.delete(sid);
    Promise.resolve(entry.fiber.dispose()).catch((error) => {
      try {
        ctx.logger.warn(
          `rembric: cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } catch {
        // ignore
      }
    });
  }

  const link = createAgentLink({
    serverInfo: () => resolveServerUrl(config),
    resolveProject: (opts) => resolveProject(opts),
    resolveToken: () => resolveToken(ctx),
    // Discovery stays shared per endpoint (spec #26 T4): the result, not the
    // connection, is shared — link owns its own client on top of it.
    discover: ({ serverUrl, slug, token }) => ensureDiscovery(serverUrl, token, slug),
    clientFactory: (endpoint, token, fingerprint) => createMcpClient(endpoint, token, fingerprint),
    coreFactory: (cfg) =>
      createSessionCore({
        ...cfg,
        post: makePostTransport(cfg.baseUrl, cfg.apiToken),
      }),
    attach,
    detach,
    resolveCwd: (agent) => {
      try {
        return ctx.workingDirectory.get(agent.session) ?? process.cwd();
      } catch {
        return process.cwd();
      }
    },
  });

  // Every non-connected answer gets one diagnostic line (the old host logged
  // exactly this set): reason words plus the notice the user must see.
  function logOutcome(outcome) {
    if (outcome.kind === "connected") return;
    warnOnce(ctx, `off — ${String(outcome.reason ?? "").replace(/_/g, " ")}: ${outcome.notice}`);
  }

  // Subagent children never own a Rembric session of their own — skip before
  // linking so nothing is recorded for them.
  async function setupAgent(agent) {
    if (agent.session && agent.session.header && agent.session.header.origin === "subagent") {
      return;
    }
    const outcome = await link.link(agent);
    logOutcome(outcome);
    return outcome;
  }

  // Compat view for commands.js (next ticket retires it): turns a recorded
  // outcome into the legacy per-agent state object commands already read —
  // a projection, never a second source of truth.
  function legacyView(outcome, agent) {
    if (!outcome) return undefined;
    const sid = sessionIdOf(agent);
    if (outcome.kind === "connected") {
      return {
        client: shimClient(outcome),
        slug: outcome.slug,
        slugSource: outcome.slugSource,
        mode: "project",
        reason: null,
        message: null,
        tools: outcome.tools,
        toolCount: outcome.tools.length,
        core: outcome.core,
        sid: outcome.sessionId || sid,
        cwd: outcome.cwd,
        agent,
      };
    }
    return {
      client: null,
      slug: null,
      slugSource: null,
      mode: outcome.kind === "off" ? outcome.mode : "refused",
      reason: outcome.reason ?? null,
      message: outcome.notice ?? null,
      tools: [],
      toolCount: 0,
      core: null,
      sid,
      cwd: "",
      agent,
    };
  }

  // The command surface: slash commands, file-linked recall, subagent
  // learnings. Registered once on the plugin context (commands are global);
  // the wiring reaches per-agent state through these getters rather than
  // importing host internals, which keeps commands.js free of the module cycle.
  const wiring = {
    getStateForAgent: (agent) => legacyView(link.forAgent(agent), agent),
    getStateBySession: (sessionId) => {
      const sid = String(sessionId ?? "");
      return legacyView(link.forSession(sid), attached.get(sid)?.agent);
    },
    makeNudgeMessage,
    resolveToolName,
    warnOnce: (message) => warnOnce(ctx, message),
    resolveToken: () => resolveToken(ctx),
    saveToken: (token) => ctx.credentials.set(CREDENTIAL_REF, token),
    checkConnection,
    serverInfo: () => resolveServerUrl(config),
  };

  const disposeCommands = registerRembricCommands(ctx, wiring);
  wireFileRecall(ctx, wiring);
  wireSubagentLearnings(ctx, wiring);
  // saveToken is the same closure /rembric-login writes through, so the
  // card's verify persists the token via the identical credential path.
  registerVerifyRoute(ctx, {
    checkConnection,
    resolveToken: wiring.resolveToken,
    saveToken: wiring.saveToken,
  });
  // The card's server address is read from and saved through the config
  // route; its POST answers before the config editor restarts the plugin.
  registerConfigRoute(ctx, {
    serverInfo: wiring.serverInfo,
    resolveToken: wiring.resolveToken,
  });

  ctx.effect(
    () => () => {
      try {
        disposeCommands();
      } catch {
        // ignore
      }
    },
    "rembric: slash commands",
  );

  // Adopt agents that already exist when the plugin loads. link dedupes by
  // session id, so a later agent/created for an adopted agent changes nothing.
  for (const agent of ctx.agents.list()) {
    setupAgent(agent).catch(() => {});
  }

  ctx.on("agent/created", async ({ agent }) => {
    await setupAgent(agent);
  });

  // Removal goes through unlink — the single removal path shared by shutdown
  // teardown and any later relink: flush, detach, drop the record.
  ctx.on("agent/disposed", ({ agent }) => {
    link.unlink(agent);
  });

  // Branch B: capture real human prompts and deliver nudges before the next step.
  // Only source.kind === 'user' counts as a human prompt; synthetic injects
  // (nudges we inject ourselves, goal continuations, runtime-context) carry
  // other kinds and must never re-enter this path (feedback-loop guard).
  ctx.on("agent/inbox/inserted", ({ agent, message }) => {
    const outcome = link.forAgent(agent);
    if (!outcome || outcome.kind !== "connected") return;
    if (!message || message.role !== "user") return;
    if (!message.source || message.source.kind !== "user") return;
    const text = extractText(message.content);
    if (!text) return;
    const core = outcome.core;
    const sid = outcome.sessionId;
    void (async () => {
      try {
        core.appendUserMessage(sid, text);
        await core.ensureSession(sid);
        const nudges = core.nudgesForTurn(sid, text);
        for (const nudge of nudges) {
          try {
            agent.inject(makeNudgeMessage(nudge));
          } catch {
            // inject failure must not break the agent
          }
        }
      } catch (error) {
        warnOnce(
          ctx,
          `prompt capture failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    })();
  });

  // Branch C: durable post-commit session feed.
  // 'assistant/message' data: { turn, step, message: AssistantMessage, ... }
  // 'tool/call' data: { turn, step, callId, name, arguments }
  ctx.on("session/event", (session, event) => {
    const outcome = link.forSession(String(session.id ?? ""));
    if (!outcome || outcome.kind !== "connected") return;
    try {
      if (event.type === "assistant/message") {
        const text = extractText(event.data?.message?.content);
        if (text) outcome.core.appendAssistantMessage(outcome.sessionId, text);
      } else if (event.type === "tool/call") {
        outcome.core.markToolUsed(outcome.sessionId);
      }
    } catch {
      // capture failure must not break the session feed
    }
  });

  // Branch D: turn close. reportTurn caches server-returned lines into the core's
  // pendingLines; they are delivered at the NEXT human prompt via nudgesForTurn
  // (takePendingLines is not exported, so there is nothing to inject here).
  // scheduleIdleFlush is independent of reportTurn's outcome.
  ctx.on("agent/turn-stopping", ({ agent }) => {
    const outcome = link.forAgent(agent);
    if (!outcome || outcome.kind !== "connected") return;
    try {
      outcome.core.reportTurn(outcome.sessionId).catch(() => {});
    } catch {
      // ignore
    }
    try {
      outcome.core.scheduleIdleFlush(outcome.sessionId);
    } catch {
      // ignore
    }
  });

  ctx.effect(
    () => () => {
      for (const entry of attached.values()) {
        try {
          link.unlink(entry.agent);
        } catch {
          // ignore
        }
      }
      attached.clear();
    },
    "rembric: agent state",
  );
}
