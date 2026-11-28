// agent-link.js — the Agent link (spec #33, ticket #34, ADR-0004).
//
// A deep module that owns one agent's connection end to end: project slug
// resolution, credential resolution, discovery, the MCP client, the session
// core, and the agent/session indexes. Nothing about DSH is visible inside it:
// no fiber, no tool definition, no event handler — the Host supplies the
// attach/detach pair that puts an outcome onto the agent, and every other
// collaborator is injected at construction.
//
// link(agent) answers with one of three outcomes — Connected, Off, or Refused —
// and the answer is computed once per agent: forAgent/forSession read the
// recorded outcome and never re-resolve. unlink is the single removal path;
// relink is the repair composition (detach, then unlink, then link, then
// attach) and a failed relink leaves the previously recorded outcome intact.

import { buildEndpoint } from "./project.js";

const CLIENT_NAME = "rembric-dsh";
const DEFAULT_TIMEOUT_MS = 10_000;

// The standing rule that ends every off notice (spec #26, carried over from
// host.js): the model must surface the off state but never pick the project
// itself.
const OFF_NOTICE_GUARD =
  "Tell the user about this in your first reply. Do not create or edit a `.rembric` file yourself: " +
  "where a workspace's memories live is the user's decision. Only do it when the user explicitly asks, " +
  "and ask them for the project slug first.";

// Fallback off notice naming both enable paths, used if the resolver omits its
// own message.
const OFF_NOTICE_FALLBACK =
  "Rembric memory is off for this session: no project was chosen — add a `.rembric` file " +
  "containing PROJECT_SLUG=<slug> in this session's starting directory, or set " +
  "REMBRIC_PROJECT_SLUG=<slug> in the environment.";

// A project that resolves but has no stored token is Refused — not a fourth
// state (spec #33). The notice names the remedy: the login.
const NO_TOKEN_NOTICE =
  "Rembric resolved a project but this session has no stored token, so the connection was refused. " +
  "Run /rembric-login <token> (or export REMBRIC_API_TOKEN) and link again.";

const REQUIRED_DEPS = [
  "serverInfo",
  "resolveProject",
  "resolveToken",
  "discover",
  "clientFactory",
  "coreFactory",
  "attach",
  "detach",
  "resolveCwd",
];

/**
 * @typedef {Object} McpClientLike
 * @property {(signal?: AbortSignal) => Promise<unknown>} initialize
 * @property {(name: string, args: unknown, signal?: AbortSignal) => Promise<{ text: string, isError: boolean }>} callTool
 */

/**
 * @typedef {Object} LinkDeps
 * @property {() => { url: string }} serverInfo — where to connect (Host-supplied config read)
 * @property {(opts: { startDir: string, env: NodeJS.ProcessEnv, serverUrl: string, apiToken: string|null }) => Promise<object>} resolveProject
 * @property {() => Promise<{ value: string|null, source: string }>} resolveToken
 * @property {(opts: { serverUrl: string, slug: string|null, token: string }) => Promise<{ tools: Array<{ name: string }>, instructions: string|null }>} discover
 * @property {(endpoint: string, token: string, fingerprint: string|null) => McpClientLike} clientFactory
 * @property {(cfg: { agent: string, baseUrl: string, apiToken: string, slug: string|null, cwd: string }) => object} coreFactory
 * @property {(agent: unknown, outcome: LinkOutcome) => void} attach — Host puts the outcome on the agent
 * @property {(agent: unknown) => void} detach — Host disposes what attach created
 * @property {(agent: unknown) => string} resolveCwd — starting directory for project resolution
 */

/**
 * @typedef {{ kind: "connected", slug: string|null, slugSource: string|null, tools: Array<{ name: string }>, instructions: string|null, sessionId: string, cwd: string, core: object, call: (name: string, args?: unknown, signal?: AbortSignal) => Promise<string> }
 *   | { kind: "off", mode: "no_project" | "unbound", reason: string, notice: string }
 *   | { kind: "refused", reason: string, notice: string }} LinkOutcome
 */

function sessionIdOf(agent) {
  return String(agent?.session?.id ?? agent?.id ?? "");
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

// Resolve a tool name against THIS link's own discovered tool set (spec #26 T4):
// commands carry the underscored names DSH registers, the server knows its own
// convention. Try the given name, then its dotted form, then its underscored
// form; an unknown name passes through unchanged.
function resolveToolName(preferred, tools) {
  const name = String(preferred ?? "");
  if (tools.length === 0) return name;
  const names = new Set(tools.map((tool) => tool?.name).filter(Boolean));
  if (names.has(name)) return name;
  const dotted = name.replace(/_/g, ".");
  if (names.has(dotted)) return dotted;
  const underscored = name.replace(/\./g, "_");
  if (names.has(underscored)) return underscored;
  return name;
}

/**
 * Create an Agent link over injected collaborators. Every answer about one
 * agent's connection comes from this object: link computes and records the
 * outcome, forAgent/forSession read it back, call routes tool invocations
 * through it, unlink removes it, relink rebuilds it.
 *
 * @param {LinkDeps} deps
 */
export function createAgentLink(deps) {
  const missing = REQUIRED_DEPS.filter((name) => typeof deps?.[name] !== "function");
  if (missing.length > 0) {
    throw new TypeError(`rembric: createAgentLink missing deps: ${missing.join(", ")}`);
  }
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // The index: session id -> recorded outcome. Both readers (forAgent,
  // forSession) resolve to the same session id, so one map answers both and
  // unlink always removes every view of a link in one step.
  const links = new Map();

  function offNoticeFor(resolution) {
    const message = resolution.message ?? OFF_NOTICE_FALLBACK;
    // Only no_project carries the "choose a project" standing rule; unbound and
    // refused are repository-binding states with their own remedy wording.
    if (resolution.mode !== "no_project") return message;
    return `${message}\n\n${OFF_NOTICE_GUARD}`;
  }

  // A transient failure (resolver/discovery/handshake/core blew up) answers
  // Refused but records nothing: the next link retries from scratch.
  function transientRefusal(reason, notice) {
    return { kind: "refused", reason, notice };
  }

  // Recording a genuine outcome and attaching it to the agent are one step:
  // whatever is in the index is exactly what the Host put on the agent.
  function remember(agent, sid, outcome) {
    links.set(sid, outcome);
    deps.attach(agent, outcome);
    return outcome;
  }

  async function link(agent) {
    const sid = sessionIdOf(agent);
    if (!sid) throw new TypeError("rembric: cannot link an agent without a session id");
    const existing = links.get(sid);
    if (existing) return existing; // computed once per agent — never re-resolve

    const { url: serverUrl } = deps.serverInfo();
    const token = await deps.resolveToken();
    const tokenValue = String(token?.value ?? "").trim();
    const cwd = deps.resolveCwd(agent) || process.cwd();

    // Resolve the project BEFORE touching the server: an off session must make
    // no request at all, so discovery and the token gate both sit behind this.
    let resolution;
    try {
      resolution = await deps.resolveProject({
        startDir: cwd,
        env: deps.env ?? process.env,
        serverUrl,
        apiToken: tokenValue || null,
      });
    } catch (error) {
      return transientRefusal(
        "resolution_failed",
        `Rembric could not resolve this session's project: ${errorText(error)}. Nothing was connected.`,
      );
    }

    if (resolution.mode === "no_project" || resolution.mode === "unbound") {
      return remember(agent, sid, {
        kind: "off",
        mode: resolution.mode,
        reason: resolution.reason ?? (resolution.mode === "unbound" ? "not_bound" : "no_choice"),
        notice: offNoticeFor(resolution),
      });
    }
    if (resolution.mode === "refused") {
      return remember(agent, sid, {
        kind: "refused",
        reason: resolution.reason ?? "refused",
        notice:
          resolution.message ??
          `Rembric refused to resolve this repository (${resolution.reason ?? "refused"}). Not connecting.`,
      });
    }

    // mode === "project": without a token there is nothing to connect with —
    // Refused, and the record means /rembric-status reports it next time.
    if (!tokenValue) {
      return remember(agent, sid, { kind: "refused", reason: "no_token", notice: NO_TOKEN_NOTICE });
    }

    const slug = resolution.slug ?? null;
    const where = slug ? `project '${slug}'` : "the default project";

    let discovery;
    try {
      discovery = await deps.discover({ serverUrl, slug, token: tokenValue });
    } catch (error) {
      return transientRefusal(
        "discovery_failed",
        `Rembric discovery for ${where} failed: ${errorText(error)}. Nothing was connected.`,
      );
    }

    const client = deps.clientFactory(
      buildEndpoint(serverUrl, slug),
      tokenValue,
      resolution.header ?? null,
    );
    try {
      await client.initialize(AbortSignal.timeout(timeoutMs));
    } catch (error) {
      return transientRefusal(
        "connect_failed",
        `Rembric connect to ${where} failed: ${errorText(error)}. Nothing was connected.`,
      );
    }

    let core;
    try {
      core = deps.coreFactory({
        agent: CLIENT_NAME,
        baseUrl: serverUrl,
        apiToken: tokenValue,
        slug,
        cwd,
      });
    } catch (error) {
      return transientRefusal(
        "core_failed",
        `Rembric session core for ${where} could not start: ${errorText(error)}. Nothing was connected.`,
      );
    }

    const tools = discovery.tools ?? [];
    const invoke = async (name, args, signal) => {
      const resolvedName = resolveToolName(name, tools);
      const { text, isError } = await client.callTool(resolvedName, args ?? {}, signal);
      if (isError) throw new Error(text || `${resolvedName} returned an error`);
      return text ?? "";
    };

    return remember(agent, sid, {
      kind: "connected",
      slug,
      slugSource: resolution.source ?? null,
      tools,
      instructions: discovery.instructions ?? null,
      sessionId: sid,
      cwd,
      core,
      call: invoke,
    });
  }

  function forAgent(agent) {
    const sid = sessionIdOf(agent);
    return sid ? links.get(sid) : undefined;
  }

  function forSession(sessionId) {
    const sid = String(sessionId ?? "");
    return sid ? links.get(sid) : undefined;
  }

  // The single removal path: flush and forget the session core, hand the agent
  // back to the Host, drop the record. Idempotent — a link that isn't there
  // answers false without touching anything.
  function unlink(agent) {
    const sid = sessionIdOf(agent);
    if (!sid) return false;
    const outcome = links.get(sid);
    if (!outcome) return false;
    if (outcome.kind === "connected" && outcome.core) {
      try {
        outcome.core.flushAllFireAndForget();
      } catch {
        // A flush that fails must not strand the record; removal continues.
      }
      try {
        outcome.core.forgetSession(sid);
      } catch {
        // Same: the core is going away either way.
      }
    }
    try {
      deps.detach(agent);
    } catch {
      // Detach failing still drops the record — nothing may outlive its link.
    }
    links.delete(sid);
    return true;
  }

  // The repair composition: detach, then unlink, then link, then attach.
  // A failed attempt (nothing recorded) restores the previous outcome — minus
  // the live attachment, which relink already gave up — so the caller sees the
  // truth about the attempt while the recorded state stays exactly as it was.
  async function relink(agent) {
    const sid = sessionIdOf(agent);
    if (!sid) throw new TypeError("rembric: cannot relink an agent without a session id");
    const prior = links.get(sid);
    unlink(agent);
    const outcome = await link(agent);
    if (prior && !links.has(sid)) links.set(sid, prior);
    return outcome;
  }

  // Route a tool call through the agent's recorded outcome. Off and refused
  // links are recorded too: their tools are unreachable, and the error the
  // caller gets is the notice the user should see — not a generic
  // "not connected".
  async function call(agent, name, args, signal) {
    const outcome = forAgent(agent);
    if (!outcome) throw new Error("rembric: this agent is not linked");
    if (outcome.kind !== "connected") throw new Error(outcome.notice);
    return outcome.call(name, args, signal);
  }

  return { link, forAgent, forSession, call, unlink, relink };
}
