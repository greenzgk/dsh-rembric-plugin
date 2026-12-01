// test/agent-link.test.mjs — unit tests for the Agent link module (ticket #34,
// parent spec #33, ADR-0004). The module's own seam: createAgentLink(deps) is
// driven directly with every collaborator faked (project resolver, token
// resolver, discovery, client factory, core factory, attach/detach pair).
// No network, no DSH context: an "agent" here is a plain object carrying a
// session id, and nothing reaches past the injected fakes.
//
// What is asserted is external behaviour at this seam: the three outcomes and
// their fields, what the injected fakes received, what forAgent/forSession
// read back, and the failure/idempotence rules.

import { describe, it, expect } from "vite-plus/test";

import { createAgentLink } from "../agent-link.js";

const SERVER_URL = "https://srv.test";
const FINGERPRINT = "0123456789abcdef0123456789abcdef01234567";

// The session's own discovered tool set: dotted names the server knows.
const TOOLS = [
  { name: "memory.save", description: "Save a memory" },
  { name: "memory.search", description: "Search memories" },
  { name: "memory.session_start", description: "Open a session" },
];

// Resolution fixture builders mirroring project.js resolveProject shapes.
const projectResolution = (over = {}) => ({
  mode: "project",
  slug: "alpha",
  source: "rembric",
  header: FINGERPRINT,
  reason: null,
  message: null,
  ...over,
});
const noProject = (over = {}) => ({
  mode: "no_project",
  slug: null,
  source: null,
  header: null,
  reason: "no_choice",
  message:
    "This directory is not a git repository and no project was chosen — no .rembric file here and no REMBRIC_PROJECT_SLUG in the environment. Rembric memory is off for this session.",
  ...over,
});
const unboundResolution = (over = {}) => ({
  mode: "unbound",
  slug: null,
  source: null,
  header: FINGERPRINT,
  reason: "not_bound",
  message:
    "This repository (0123456789ab) has no Rembric project: it is not bound to a project. Memory is off for this session. Bind it from the dashboard, or add a .rembric file containing PROJECT_SLUG=<slug>.",
  ...over,
});
const refusedResolution = (over = {}) => ({
  mode: "refused",
  slug: null,
  source: null,
  header: FINGERPRINT,
  reason: "no_credentials",
  message:
    "REMBRIC_SERVER_URL or REMBRIC_API_TOKEN missing, so this repository cannot be resolved to a project. Not connecting.",
  ...over,
});

// Fresh harness per test. `behavior` holds replaceable fake implementations;
// `log` counts every dependency invocation so "computed once per agent" and
// "off makes no request" are observable.
function makeHarness() {
  const log = {
    project: [],
    token: 0,
    discover: [],
    clients: [],
    cores: [],
    attach: [],
    detach: 0,
    flushes: 0,
    forgot: [],
    toolCalls: [],
  };
  const behavior = {
    serverInfo: () => ({ url: SERVER_URL, origin: "config" }),
    project: async () => projectResolution(),
    token: async () => ({ value: "tok-1", source: "store" }),
    discover: async () => ({ tools: TOOLS, instructions: "the crib sheet" }),
    client: () => ({
      initialize: async () => ({ serverInfo: { name: "rembric" } }),
      callTool: async (name, args, signal) => {
        log.toolCalls.push({ name, args, signal });
        return { text: "server-text", isError: false };
      },
    }),
    core: () => ({
      flushAllFireAndForget() {
        log.flushes += 1;
      },
      forgetSession(sid) {
        log.forgot.push(sid);
      },
    }),
  };
  const link = createAgentLink({
    serverInfo: () => behavior.serverInfo(),
    resolveProject: (opts) => {
      log.project.push(opts);
      return behavior.project(opts);
    },
    resolveToken: () => {
      log.token += 1;
      return behavior.token();
    },
    discover: (opts) => {
      log.discover.push(opts);
      return behavior.discover(opts);
    },
    clientFactory: (endpoint, token, fingerprint) => {
      const client = behavior.client();
      Object.assign(client, { endpoint, token, fingerprint });
      log.clients.push(client);
      return client;
    },
    coreFactory: (cfg) => {
      log.cores.push(cfg);
      return behavior.core();
    },
    attach: (agent, outcome) => {
      log.attach.push({ agent, outcome });
    },
    detach: () => {
      log.detach += 1;
    },
    resolveCwd: () => "/work/alpha",
  });
  return { link, log, behavior };
}

// An agent, exactly as the module sees it: a plain object with a session id.
// No DSH object ever crosses this seam.
const makeAgent = (sid = "s-1") => ({ session: { id: sid } });

// ============================================================================
// [1] The outcome matrix
// ============================================================================
describe("[1] outcome matrix", () => {
  it("connected: slug, slug source, tools, instructions, session id, cwd, core, call", async () => {
    const { link, log } = makeHarness();
    const agent = makeAgent();
    const outcome = await link.link(agent);
    expect(outcome.kind).toBe("connected");
    expect(outcome.slug).toBe("alpha");
    expect(outcome.slugSource).toBe("rembric");
    expect(outcome.tools).toEqual(TOOLS);
    expect(outcome.instructions).toBe("the crib sheet");
    expect(outcome.sessionId).toBe("s-1");
    expect(outcome.cwd).toBe("/work/alpha");
    expect(outcome.core).toBeTruthy();
    expect(typeof outcome.call).toBe("function");
    // Connection built against this session's own project endpoint, carrying
    // the resolution's fingerprint header.
    expect(log.discover[0]).toEqual({ serverUrl: SERVER_URL, slug: "alpha", token: "tok-1" });
    expect(log.clients).toHaveLength(1);
    expect(log.clients[0].endpoint).toBe(`${SERVER_URL}/mcp/alpha`);
    // Project resolution sees the token and the starting directory.
    expect(log.project[0]).toMatchObject({
      startDir: "/work/alpha",
      serverUrl: SERVER_URL,
      apiToken: "tok-1",
    });
    // Session core built from the connection's facts.
    expect(log.cores[0]).toMatchObject({
      agent: "rembric-dsh",
      baseUrl: SERVER_URL,
      apiToken: "tok-1",
      slug: "alpha",
      cwd: "/work/alpha",
    });
    // Every outcome is attached exactly once, and recorded for both readers.
    expect(log.attach).toHaveLength(1);
    expect(log.attach[0]).toEqual({ agent, outcome });
    expect(link.forAgent(agent)).toBe(outcome);
    expect(link.forSession("s-1")).toBe(outcome);
  });

  it("off no_project: resolver reason, notice carries the resolver message plus the standing rule", async () => {
    const { link, behavior, log } = makeHarness();
    const message = noProject().message;
    behavior.project = async () => noProject({ message });
    const agent = makeAgent();
    const outcome = await link.link(agent);
    expect(outcome.kind).toBe("off");
    expect(outcome.mode).toBe("no_project");
    expect(outcome.reason).toBe("no_choice");
    expect(outcome.notice.startsWith(message)).toBe(true);
    // The standing rule that ends every off notice.
    expect(outcome.notice).toContain("Do not create or edit a `.rembric` file yourself");
    // Off means no request: discovery and the client factory were never touched.
    expect(log.discover).toHaveLength(0);
    expect(log.clients).toHaveLength(0);
    // Still recorded (commands must report it) and attached.
    expect(link.forAgent(agent)).toBe(outcome);
    expect(log.attach).toHaveLength(1);
  });

  it("off no_project with no resolver message: fallback notice still names both enable paths", async () => {
    const { link, behavior } = makeHarness();
    behavior.project = async () => noProject({ message: null });
    const outcome = await link.link(makeAgent());
    expect(outcome.kind).toBe("off");
    expect(outcome.notice).toContain("no project was chosen");
    expect(outcome.notice).toContain(".rembric");
    expect(outcome.notice).toContain("REMBRIC_PROJECT_SLUG");
  });

  it("off unbound: mode unbound with its own reason and the resolver's remedy text verbatim", async () => {
    const { link, behavior, log } = makeHarness();
    const message = unboundResolution().message;
    behavior.project = async () => unboundResolution({ message });
    const outcome = await link.link(makeAgent());
    expect(outcome.kind).toBe("off");
    expect(outcome.mode).toBe("unbound");
    expect(outcome.reason).toBe("not_bound");
    // Unbound carries the binding remedy only — no "choose a project" rule.
    expect(outcome.notice).toBe(message);
    expect(outcome.notice).not.toContain("Do not create or edit");
    expect(log.discover).toHaveLength(0);
    expect(link.forSession("s-1")).toBe(outcome);
  });

  it("refused from resolution: reason and notice pass through", async () => {
    const { link, behavior, log } = makeHarness();
    const message = refusedResolution().message;
    behavior.project = async () => refusedResolution({ message });
    const outcome = await link.link(makeAgent());
    expect(outcome.kind).toBe("refused");
    expect(outcome.reason).toBe("no_credentials");
    expect(outcome.notice).toBe(message);
    expect(log.discover).toHaveLength(0);
    expect(link.forAgent(makeAgent())).toBe(outcome);
  });

  it("refused ambiguous: several bound projects is a refusal with its own reason", async () => {
    const { link, behavior } = makeHarness();
    behavior.project = async () =>
      refusedResolution({
        reason: "ambiguous",
        message:
          "This repository is bound to several projects you can access (alpha, beta); add a .rembric file naming one of them. Not connecting.",
      });
    const outcome = await link.link(makeAgent());
    expect(outcome.kind).toBe("refused");
    expect(outcome.reason).toBe("ambiguous");
    expect(outcome.notice).toContain("alpha, beta");
  });

  it("no_token: a resolved project with no stored token is refused, not a fourth state", async () => {
    const { link, behavior, log } = makeHarness();
    behavior.token = async () => ({ value: null, source: "none" });
    const agent = makeAgent();
    const outcome = await link.link(agent);
    expect(outcome.kind).toBe("refused");
    expect(outcome.reason).toBe("no_token");
    // The refusal names the remedy: the login.
    expect(outcome.notice).toContain("/rembric-login");
    // Asked the token BEFORE touching the server: discovery never ran.
    expect(log.token).toBe(1);
    expect(log.discover).toHaveLength(0);
    expect(log.clients).toHaveLength(0);
    // Recorded: /rembric-status must show the refusal, not "unresolved".
    expect(link.forAgent(agent)).toBe(outcome);
    expect(link.forSession("s-1")).toBe(outcome);
    expect(log.attach).toHaveLength(1);
  });

  it("no_token: a stored value of only whitespace counts as absent", async () => {
    const { link, behavior } = makeHarness();
    behavior.token = async () => ({ value: "   ", source: "store" });
    const outcome = await link.link(makeAgent());
    expect(outcome.kind).toBe("refused");
    expect(outcome.reason).toBe("no_token");
  });
});

// ============================================================================
// [2] Computed once per agent — forAgent never re-resolves
// ============================================================================
describe("[2] caching", () => {
  it("forAgent reads the recorded outcome without re-resolving", async () => {
    const { link, log, behavior } = makeHarness();
    const agent = makeAgent();
    const outcome = await link.link(agent);
    const projectCalls = log.project.length;
    behavior.project = async () => {
      throw new Error("resolver must not run again");
    };
    expect(link.forAgent(agent)).toBe(outcome);
    expect(link.forSession("s-1")).toBe(outcome);
    expect(log.project).toHaveLength(projectCalls);
  });

  it("link on an already-linked agent answers with the recorded outcome", async () => {
    const { link, log } = makeHarness();
    const agent = makeAgent();
    const first = await link.link(agent);
    const second = await link.link(agent);
    expect(second).toBe(first);
    expect(log.project).toHaveLength(1);
    expect(log.attach).toHaveLength(1);
  });

  it("forSession reads by session id; an unknown session answers undefined", async () => {
    const { link } = makeHarness();
    const outcome = await link.link(makeAgent("s-9"));
    expect(link.forSession("s-9")).toBe(outcome);
    expect(link.forSession("other")).toBeUndefined();
  });

  it("forAgent also accepts the bare-id shape commands carry", async () => {
    const { link } = makeHarness();
    const outcome = await link.link(makeAgent("s-3"));
    expect(link.forAgent({ id: "s-3" })).toBe(outcome);
  });

  it("an agent without any session id is rejected", async () => {
    const { link } = makeHarness();
    await expect(link.link({})).rejects.toThrow(/session id/i);
  });
});

// ============================================================================
// [3] Link failures answer refused without recording
// ============================================================================
describe("[3] link failures", () => {
  it("project resolver throws → refused resolution_failed, nothing recorded", async () => {
    const { link, log, behavior } = makeHarness();
    behavior.project = async () => {
      throw new Error("resolver exploded");
    };
    const outcome = await link.link(makeAgent());
    expect(outcome.kind).toBe("refused");
    expect(outcome.reason).toBe("resolution_failed");
    expect(outcome.notice).toContain("resolver exploded");
    expect(link.forAgent(makeAgent())).toBeUndefined();
    expect(log.attach).toHaveLength(0);
  });

  it("discovery fails → refused discovery_failed, no client, nothing recorded", async () => {
    const { link, log, behavior } = makeHarness();
    behavior.discover = async () => {
      throw new Error("socket hang up");
    };
    const outcome = await link.link(makeAgent());
    expect(outcome.kind).toBe("refused");
    expect(outcome.reason).toBe("discovery_failed");
    expect(outcome.notice).toContain("socket hang up");
    expect(log.clients).toHaveLength(0);
    expect(log.cores).toHaveLength(0);
    expect(link.forAgent(makeAgent())).toBeUndefined();
    expect(log.attach).toHaveLength(0);
  });

  it("client handshake fails (rejected token) → refused connect_failed, no core, nothing recorded", async () => {
    const { link, log, behavior } = makeHarness();
    behavior.client = () => ({
      initialize: async () => {
        const error = new Error("Rembric MCP request failed: HTTP 401");
        error.status = 401;
        throw error;
      },
      callTool: async () => ({ text: "", isError: false }),
    });
    const outcome = await link.link(makeAgent());
    expect(outcome.kind).toBe("refused");
    expect(outcome.reason).toBe("connect_failed");
    expect(outcome.notice).toContain("401");
    expect(log.cores).toHaveLength(0);
    expect(link.forAgent(makeAgent())).toBeUndefined();
    expect(log.attach).toHaveLength(0);
  });

  it("core factory throws → refused core_failed, nothing recorded", async () => {
    const { link, log, behavior } = makeHarness();
    behavior.core = () => {
      throw new Error("core down");
    };
    const outcome = await link.link(makeAgent());
    expect(outcome.kind).toBe("refused");
    expect(outcome.reason).toBe("core_failed");
    expect(link.forAgent(makeAgent())).toBeUndefined();
    expect(log.attach).toHaveLength(0);
  });

  it("a failed link passes an abort signal to the client handshake", async () => {
    const { link, behavior } = makeHarness();
    let seen = null;
    behavior.client = () => ({
      initialize: async (signal) => {
        seen = signal;
        return {};
      },
      callTool: async () => ({ text: "", isError: false }),
    });
    await link.link(makeAgent());
    expect(seen).toBeInstanceOf(AbortSignal);
  });
});

// ============================================================================
// [4] call — invokes against the link's own tool set
// ============================================================================
describe("[4] call", () => {
  it("underscored name resolves to this session's dotted server name", async () => {
    const { link, log } = makeHarness();
    const outcome = await link.link(makeAgent());
    const text = await outcome.call("memory_save", { type: "reference" });
    expect(text).toBe("server-text");
    expect(log.toolCalls.at(-1).name).toBe("memory.save");
    expect(log.toolCalls.at(-1).args).toEqual({ type: "reference" });
  });

  it("dotted name is used as-is; an unknown name passes through unchanged", async () => {
    const { link, log } = makeHarness();
    const outcome = await link.link(makeAgent());
    await outcome.call("memory.search", { q: "x" });
    expect(log.toolCalls.at(-1).name).toBe("memory.search");
    await outcome.call("project_get", {});
    expect(log.toolCalls.at(-1).name).toBe("project_get");
  });

  it("missing args become an empty object; the caller's signal is passed through", async () => {
    const { link, log } = makeHarness();
    const outcome = await link.link(makeAgent());
    const controller = new AbortController();
    await outcome.call("memory_context", undefined, controller.signal);
    expect(log.toolCalls.at(-1).args).toEqual({});
    expect(log.toolCalls.at(-1).signal).toBe(controller.signal);
  });

  it("a server error result rejects with the server's own text", async () => {
    const { link, behavior } = makeHarness();
    behavior.client = () => ({
      initialize: async () => ({}),
      callTool: async (name) => ({ text: `bad ${name}`, isError: true }),
    });
    const outcome = await link.link(makeAgent());
    await expect(outcome.call("memory_save", {})).rejects.toThrow("bad memory.save");
  });

  it("module-level call(agent, name, args, signal) routes to the recorded outcome", async () => {
    const { link, log } = makeHarness();
    await link.link(makeAgent());
    const text = await link.call(makeAgent(), "memory_search", { query: "q" });
    expect(text).toBe("server-text");
    expect(log.toolCalls.at(-1).name).toBe("memory.search");
  });

  it("module-level call on an off or refused session rejects with that outcome's notice", async () => {
    const { link, behavior } = makeHarness();
    behavior.token = async () => ({ value: null, source: "none" });
    const agent = makeAgent();
    const outcome = await link.link(agent); // refused no_token
    await expect(link.call(agent, "memory_save", {})).rejects.toThrow(outcome.notice);
  });

  it("module-level call on a never-linked agent rejects", async () => {
    const { link } = makeHarness();
    await expect(link.call(makeAgent("s-404"), "memory_save", {})).rejects.toThrow(/not linked/i);
  });
});

// ============================================================================
// [5] unlink — the single removal path, idempotent
// ============================================================================
describe("[5] unlink", () => {
  it("connected: flushes and forgets the session, detaches, drops both readers", async () => {
    const { link, log } = makeHarness();
    const agent = makeAgent();
    await link.link(agent);
    expect(link.unlink(agent)).toBe(true);
    expect(log.flushes).toBe(1);
    expect(log.forgot).toEqual(["s-1"]);
    expect(log.detach).toBe(1);
    expect(link.forAgent(agent)).toBeUndefined();
    expect(link.forSession("s-1")).toBeUndefined();
  });

  it("idempotent: a second unlink changes nothing", async () => {
    const { link, log } = makeHarness();
    const agent = makeAgent();
    await link.link(agent);
    expect(link.unlink(agent)).toBe(true);
    expect(link.unlink(agent)).toBe(false);
    expect(log.flushes).toBe(1);
    expect(log.forgot).toEqual(["s-1"]);
    expect(log.detach).toBe(1);
  });

  it("unlink of an off outcome answers true without touching a core (it has none)", async () => {
    const { link, log, behavior } = makeHarness();
    behavior.project = async () => noProject();
    const agent = makeAgent();
    await link.link(agent);
    expect(link.unlink(agent)).toBe(true);
    expect(log.flushes).toBe(0);
    expect(log.forgot).toEqual([]);
    expect(log.detach).toBe(1);
    expect(link.forAgent(agent)).toBeUndefined();
  });

  it("unlink of a never-linked agent answers false", async () => {
    const { link, log } = makeHarness();
    expect(link.unlink(makeAgent("s-none"))).toBe(false);
    expect(log.detach).toBe(0);
    expect(log.flushes).toBe(0);
  });

  it("unlink through the bare-id shape removes the recorded outcome", async () => {
    const { link } = makeHarness();
    await link.link(makeAgent("s-7"));
    expect(link.unlink({ id: "s-7" })).toBe(true);
    expect(link.forSession("s-7")).toBeUndefined();
  });
});

// ============================================================================
// [6] relink — the repair composition
// ============================================================================
describe("[6] relink", () => {
  it("off + repaired credentials → connected, re-attached, old record replaced", async () => {
    const { link, log, behavior } = makeHarness();
    const agent = makeAgent();
    behavior.project = async () => noProject();
    behavior.token = async () => ({ value: null, source: "none" });
    await link.link(agent);
    // The user ran /rembric-login; the connection check passed; repair now.
    behavior.project = async () => projectResolution();
    behavior.token = async () => ({ value: "tok-new", source: "store" });
    const outcome = await link.relink(agent);
    expect(outcome.kind).toBe("connected");
    expect(outcome.slug).toBe("alpha");
    expect(link.forAgent(agent)).toBe(outcome);
    // Old link detached, new link attached — exactly one live attachment.
    expect(log.detach).toBe(1);
    expect(log.attach).toHaveLength(2);
    expect(log.attach[1].outcome).toBe(outcome);
  });

  it("a failed relink leaves the previously recorded outcome exactly as it was", async () => {
    const { link, log, behavior } = makeHarness();
    const agent = makeAgent();
    const first = await link.link(agent); // connected alpha
    behavior.discover = async () => {
      throw new Error("server restarted mid-flight");
    };
    const outcome = await link.relink(agent);
    // The caller sees the truth about the attempt...
    expect(outcome.kind).toBe("refused");
    expect(outcome.reason).toBe("discovery_failed");
    // ...but the recorded outcome is the old one, unchanged.
    expect(link.forAgent(agent)).toBe(first);
    expect(link.forSession("s-1")).toBe(first);
    // No new attachment happened; the old fiber was detached.
    expect(log.attach).toHaveLength(1);
    expect(log.detach).toBe(1);
  });

  it("a relink that legitimately answers off replaces the record with the off outcome", async () => {
    const { link, log, behavior } = makeHarness();
    const agent = makeAgent();
    await link.link(agent); // connected
    behavior.project = async () => noProject();
    behavior.token = async () => ({ value: "tok-1", source: "store" });
    const outcome = await link.relink(agent);
    expect(outcome.kind).toBe("off");
    expect(link.forAgent(agent)).toBe(outcome);
    expect(log.attach).toHaveLength(2);
  });

  it("relink of a never-linked agent simply links it", async () => {
    const { link, log } = makeHarness();
    const agent = makeAgent("s-fresh");
    const outcome = await link.relink(agent);
    expect(outcome.kind).toBe("connected");
    expect(link.forSession("s-fresh")).toBe(outcome);
    expect(log.detach).toBe(0);
    expect(log.attach).toHaveLength(1);
  });
});

// ============================================================================
// [7] interface surface
// ============================================================================
describe("[7] interface surface", () => {
  it("exposes link, forAgent, forSession, call, unlink and relink as functions", () => {
    const { link } = makeHarness();
    for (const member of ["link", "forAgent", "forSession", "call", "unlink", "relink"]) {
      expect(typeof link[member]).toBe("function");
    }
  });
});
