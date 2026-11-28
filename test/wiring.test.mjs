// test/wiring.test.mjs — the event wiring commands.js exposes: wireFileRecall
// and wireSubagentLearnings, run against fake contexts and a real temp repo.
//
// Read-only w.r.t. plugin sources. Verifies:
//  [A] wireFileRecall with a SPY core — exact call contract (event name,
//      deps fields, args passed to core.fileRecall, nudge injection path).
//  [B] wireFileRecall with a REAL createSessionCore + fake post transport +
//      a real temp git repo — the real gating (knownSessions, trackedRepoPath,
//      per-session dedup) runs end to end.
//  [C] wireSubagentLearnings with a SPY core — event name, args, and that
//      the wire itself does NOT gate on the phrase (core does).
//  [D] wireSubagentLearnings with a REAL core — KEY_LEARNINGS_PHRASE gating,
//      <private> redaction-before-gate, learnings HTTP path.
//  [E] deps contract — every dep field the wire functions read is provided
//      by the deps object host.js builds in apply().

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createSessionCore } from "../session-core.js";
import { wireFileRecall, wireSubagentLearnings } from "../commands.js";

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await settle(10);
  }
  return fn();
}

// ---- fake DSH ctx: captures handlers so the test can fire events ------------

function makeFakeCtx() {
  const handlers = new Map();
  return {
    handlers,
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
      return () =>
        handlers.set(
          name,
          (handlers.get(name) ?? []).filter((f) => f !== fn),
        );
    },
    emit(name, ...args) {
      // oxlint-disable-next-line unicorn/no-useless-spread -- defensive copy: iteration stays safe if a handler mutates the handler list during emit
      for (const fn of [...(handlers.get(name) ?? [])]) fn(...args);
    },
  };
}

// ---- fake deps with access-recording Proxy ------------------------------------
// The deps object host.js builds in apply(); this list must match it. Ticket #36:
// commands read the Agent link itself (forAgent/forSession/call) plus the one
// host-owned lookup the file-recall inject needs (agentForSession).
const HOST_PROVIDES = [
  "forAgent",
  "forSession",
  "call",
  "agentForSession",
  "makeNudgeMessage",
  "warnOnce",
  "resolveToken",
  "saveToken",
  "checkConnection",
  "serverInfo",
  "relink",
];

function makeDeps(fields) {
  const accessed = new Set();
  const proxy = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key === "string") accessed.add(key);
        return fields[key];
      },
    },
  );
  return { proxy, accessed };
}

// ---- fake HTTP transport ------------------------------------------------------

function fakeResponse(json = {}, ok = true) {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => json,
    text: async () => JSON.stringify(json),
  };
}

function makeFakePost(handler) {
  const log = [];
  const post = async (path, body, timeoutMs) => {
    log.push({ path, body, timeoutMs });
    return handler(path, body) ?? fakeResponse({});
  };
  return { post, log };
}

// Captured by sections A and C for the deps-contract check in section E.
let fileRecallDepsRead = new Set();
let learningsDepsRead = new Set();

// ============================================================================
// [A] wireFileRecall — spy core: exact wiring contract
// ============================================================================
describe("[A] wireFileRecall — spy core (wiring contract)", () => {
  let ctx;
  let calls;
  let nudges;
  let injected;
  let deps;

  beforeAll(() => {
    ctx = makeFakeCtx();
    calls = { fileRecall: [] };
    nudges = [];
    injected = [];
    const spyCore = {
      fileRecall: (...a) => {
        calls.fileRecall.push(a);
        return Promise.resolve(["hint A", "hint B"]);
      },
    };
    const outcome = {
      kind: "connected",
      slug: "demo",
      slugSource: "rembric",
      tools: [],
      sessionId: "s1",
      cwd: "/repo",
      core: spyCore,
    };
    deps = makeDeps({
      forSession: (id) => (id === "s1" ? outcome : undefined),
      agentForSession: () => ({ inject: (m) => injected.push(m) }),
      makeNudgeMessage: (line) => {
        nudges.push(line);
        return { __nudge: line };
      },
    });
    wireFileRecall(ctx, deps.proxy);
  });

  it('subscribes to "session/event" and nothing else', () => {
    expect(ctx.handlers.has("session/event")).toBe(true);
    expect([...ctx.handlers.keys()]).toEqual(["session/event"]);
  });

  it("A1: read tool/call triggers exactly one core.fileRecall", async () => {
    ctx.emit(
      "session/event",
      { id: "s1" },
      {
        type: "tool/call",
        data: { name: "read", arguments: JSON.stringify({ file_path: "/some/path/file.ts" }) },
      },
    );
    await waitFor(() => calls.fileRecall.length >= 1);
    expect(calls.fileRecall.length).toBe(1);
  });

  it("A1: core.fileRecall receives session id, cwd, and candidate paths", () => {
    const [sidArg, cwdArg, candArg] = calls.fileRecall[0] ?? [];
    expect(sidArg).toBe("s1");
    expect(cwdArg).toBe("/repo");
    expect(candArg).toEqual(["/some/path/file.ts"]);
  });

  it("A2: recall lines are nudged through deps.makeNudgeMessage into agent.inject", async () => {
    await waitFor(() => injected.length >= 2);
    expect(nudges).toEqual(["hint A", "hint B"]);
    expect(injected.map((m) => m?.__nudge)).toEqual(["hint A", "hint B"]);
  });

  it("A3: non-file tool (web_search) triggers no fileRecall", async () => {
    ctx.emit(
      "session/event",
      { id: "s1" },
      { type: "tool/call", data: { name: "web_search", arguments: "{}" } },
    );
    await settle(80);
    expect(calls.fileRecall.length).toBe(1);
  });

  it("A4: event type other than tool/call triggers no fileRecall", async () => {
    ctx.emit(
      "session/event",
      { id: "s1" },
      { type: "assistant/message", data: { message: { content: [] } } },
    );
    await settle(80);
    expect(calls.fileRecall.length).toBe(1);
  });

  it('A5: namespaced tool name "builtin.read" matches and extracts args.path', async () => {
    ctx.emit(
      "session/event",
      { id: "s1" },
      {
        type: "tool/call",
        data: { name: "builtin.read", arguments: JSON.stringify({ path: "/x/y/z.ts" }) },
      },
    );
    await waitFor(() => calls.fileRecall.length >= 2);
    expect(calls.fileRecall.length).toBe(2);
    expect(calls.fileRecall[1][2][0]).toBe("/x/y/z.ts");
  });

  it("A6: bash tool/call extracts the absolute path from args.command", async () => {
    ctx.emit(
      "session/event",
      { id: "s1" },
      {
        type: "tool/call",
        data: {
          name: "bash",
          arguments: JSON.stringify({ command: "cat /some/path/file.ts | wc -l" }),
        },
      },
    );
    await waitFor(() => calls.fileRecall.length >= 3);
    expect(calls.fileRecall.length).toBe(3);
    expect(calls.fileRecall[2][2][0]).toBe("/some/path/file.ts");
  });

  it("A7: tool/call for an unmapped session triggers no fileRecall", async () => {
    ctx.emit(
      "session/event",
      { id: "unknown" },
      { type: "tool/call", data: { name: "read", arguments: '{"file_path":"/a/b.ts"}' } },
    );
    await settle(80);
    expect(calls.fileRecall.length).toBe(3);
  });

  it("A8: wireFileRecall reads deps.forSession + deps.agentForSession + deps.makeNudgeMessage", () => {
    expect(deps.accessed.has("forSession")).toBe(true);
    expect(deps.accessed.has("agentForSession")).toBe(true);
    expect(deps.accessed.has("makeNudgeMessage")).toBe(true);
    fileRecallDepsRead = new Set(deps.accessed);
  });
});

// ============================================================================
// [B] wireFileRecall — REAL createSessionCore + fake transport + temp git repo
// ============================================================================
describe("[B] wireFileRecall — real core + fake transport + real git repo (real gating)", () => {
  let repo;
  let log;
  let core;
  let injected;
  let ctx;

  beforeAll(async () => {
    repo = mkdtempSync(join(tmpdir(), "rembric-wire-"));
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "widget.ts"), "export const widget = 1;\n");
    const git = (...args) =>
      execFileSync(
        "git",
        ["-C", repo, "-c", "user.email=wiring@test.local", "-c", "user.name=wiring-test", ...args],
        { stdio: "pipe" },
      );
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "fixture");

    const { post, log: postLog } = makeFakePost((path) => {
      if (path.endsWith("/file-recall")) return fakeResponse({ lines: ["recall hint for widget"] });
      if (path === "/api/demo/sessions") return fakeResponse({ created: true });
      return fakeResponse({});
    });
    log = postLog;
    core = createSessionCore({
      agent: "rembric-dsh",
      baseUrl: "http://127.0.0.1:1",
      apiToken: "tok",
      slug: "demo",
      cwd: repo,
      post,
    });
    await core.ensureSession("s2");

    injected = [];
    ctx = makeFakeCtx();
    const outcome = {
      kind: "connected",
      slug: "demo",
      slugSource: "env",
      tools: [],
      sessionId: "s2",
      cwd: repo,
      core,
    };
    const deps = makeDeps({
      forSession: (id) => (id === "s2" ? outcome : undefined),
      agentForSession: () => ({ inject: (m) => injected.push(m) }),
      makeNudgeMessage: (line) => ({ __nudge: line }),
    });
    wireFileRecall(ctx, deps.proxy);
  });

  it("real core is enabled (baseUrl + apiToken + slug present)", () => {
    expect(core.disabled).toBe(false);
  });

  it("tracked file triggers real POST /api/demo/sessions/s2/file-recall", async () => {
    ctx.emit(
      "session/event",
      { id: "s2" },
      {
        type: "tool/call",
        data: {
          name: "read",
          arguments: JSON.stringify({ file_path: join(repo, "src", "widget.ts") }),
        },
      },
    );
    const gotPost = await waitFor(() =>
      log.some((e) => e.path === "/api/demo/sessions/s2/file-recall"),
    );
    expect(gotPost).toBe(true);
  });

  it("file-recall body.path is repo-relative", () => {
    const fr = log.find((e) => e.path === "/api/demo/sessions/s2/file-recall");
    expect(fr?.body?.path).toBe("src/widget.ts");
  });

  it("server recall line reaches agent.inject via deps.makeNudgeMessage", async () => {
    await waitFor(() => injected.length >= 1);
    expect(injected[0]?.__nudge).toBe("recall hint for widget");
  });

  it("second touch of the same path is de-duplicated by the core (no extra POST)", async () => {
    const before = log.filter((e) => e.path.endsWith("/file-recall")).length;
    ctx.emit(
      "session/event",
      { id: "s2" },
      {
        type: "tool/call",
        data: {
          name: "read",
          arguments: JSON.stringify({ file_path: join(repo, "src", "widget.ts") }),
        },
      },
    );
    await settle(200);
    expect(log.filter((e) => e.path.endsWith("/file-recall")).length).toBe(before);
  });

  it("untracked file is skipped by trackedRepoPath (no POST)", async () => {
    const before = log.filter((e) => e.path.endsWith("/file-recall")).length;
    writeFileSync(join(repo, "src", "ghost.ts"), "untracked\n");
    ctx.emit(
      "session/event",
      { id: "s2" },
      {
        type: "tool/call",
        data: {
          name: "read",
          arguments: JSON.stringify({ file_path: join(repo, "src", "ghost.ts") }),
        },
      },
    );
    await settle(200);
    expect(log.filter((e) => e.path.endsWith("/file-recall")).length).toBe(before);
  });
});

// ============================================================================
// [C] wireSubagentLearnings — spy core: wiring contract
// ============================================================================
describe("[C] wireSubagentLearnings — spy core (wiring contract)", () => {
  let ctx;
  let calls;
  let deps;

  beforeAll(() => {
    ctx = makeFakeCtx();
    calls = { postSubagentReport: [] };
    const spyCore = {
      postSubagentReport: (...a) => {
        calls.postSubagentReport.push(a);
        return Promise.resolve(true);
      },
    };
    const outcome = { kind: "connected", sessionId: "p1", core: spyCore };
    deps = makeDeps({
      forSession: (id) => (id === "p1" ? outcome : undefined),
    });
    wireSubagentLearnings(ctx, deps.proxy);
  });

  it('subscribes only to event "subagent/end"', () => {
    expect(ctx.handlers.size).toBe(1);
    expect(ctx.handlers.has("subagent/end")).toBe(true);
  });

  it("subagent/end with a report triggers exactly one core.postSubagentReport", async () => {
    ctx.emit("subagent/end", {
      parentSessionId: "p1",
      lastAssistantMessage: [
        { type: "text", text: "Task done." },
        { type: "text", text: "## Key Learnings\n- widget uses X" },
      ],
    });
    await waitFor(() => calls.postSubagentReport.length >= 1);
    expect(calls.postSubagentReport.length).toBe(1);
  });

  it("postSubagentReport args: parentSessionId, joined+trimmed report text, undefined agentType", () => {
    const [parentArg, reportArg, typeArg] = calls.postSubagentReport[0] ?? [];
    expect(parentArg).toBe("p1");
    expect(reportArg).toBe("Task done.\n## Key Learnings\n- widget uses X");
    expect(typeArg).toBeUndefined();
  });

  it("non-matching report is still forwarded to core (KEY_LEARNINGS gate lives in core, not the wire)", async () => {
    ctx.emit("subagent/end", {
      parentSessionId: "p1",
      lastAssistantMessage: [{ type: "text", text: "plain summary, no magic words" }],
    });
    await waitFor(() => calls.postSubagentReport.length >= 2);
    expect(calls.postSubagentReport.length).toBe(2);
  });

  it("no call when parentSessionId is missing or unmapped", async () => {
    ctx.emit("subagent/end", {
      lastAssistantMessage: [{ type: "text", text: "## Key Learnings x" }],
    });
    ctx.emit("subagent/end", {
      parentSessionId: "zz",
      lastAssistantMessage: [{ type: "text", text: "## Key Learnings x" }],
    });
    await settle(100);
    expect(calls.postSubagentReport.length).toBe(2);
  });

  it("empty lastAssistantMessage triggers no call", async () => {
    ctx.emit("subagent/end", { parentSessionId: "p1", lastAssistantMessage: [] });
    await settle(100);
    expect(calls.postSubagentReport.length).toBe(2);
  });

  it("wireSubagentLearnings reads only deps.forSession", () => {
    learningsDepsRead = new Set(deps.accessed);
    expect(learningsDepsRead.has("forSession")).toBe(true);
    expect(learningsDepsRead.has("forAgent")).toBe(false);
  });
});

// ============================================================================
// [D] wireSubagentLearnings — REAL core: KEY_LEARNINGS_PHRASE gating
// ============================================================================
describe("[D] wireSubagentLearnings — real core (KEY_LEARNINGS_PHRASE gating)", () => {
  let log;
  let ctx;

  beforeAll(async () => {
    const { post, log: postLog } = makeFakePost((path) =>
      path === "/api/demo/sessions" ? fakeResponse({ created: true }) : fakeResponse({}),
    );
    log = postLog;
    const core = createSessionCore({
      agent: "rembric-dsh",
      baseUrl: "http://127.0.0.1:1",
      apiToken: "tok",
      slug: "demo",
      cwd: "/repo",
      post,
    });
    await core.ensureSession("p2");
    const outcome = { kind: "connected", sessionId: "p2", core };
    ctx = makeFakeCtx();
    const deps = makeDeps({ forSession: (id) => (id === "p2" ? outcome : undefined) });
    wireSubagentLearnings(ctx, deps.proxy);
  });

  const learningsPosts = () => log.filter((e) => e.path.endsWith("/learnings")).length;

  it('report containing "Key Learnings" POSTs /api/demo/sessions/p2/learnings', async () => {
    ctx.emit("subagent/end", {
      parentSessionId: "p2",
      lastAssistantMessage: [{ type: "text", text: "## Key Learnings\n- shipped it" }],
    });
    const learned = await waitFor(() => learningsPosts() >= 1);
    expect(learned).toBe(true);
  });

  it("body.report carries the full report text", () => {
    const entry = log.find((e) => e.path.endsWith("/learnings"));
    expect(entry?.body?.report).toBe("## Key Learnings\n- shipped it");
  });

  it("body carries no agentType key when agentType is undefined", () => {
    const entry = log.find((e) => e.path.endsWith("/learnings"));
    expect(entry).toBeTruthy();
    expect("agentType" in entry.body).toBe(false);
  });

  it('report without the "key learnings" phrase is gated out (no POST)', async () => {
    ctx.emit("subagent/end", {
      parentSessionId: "p2",
      lastAssistantMessage: [{ type: "text", text: "plain summary, no magic words" }],
    });
    await settle(200);
    expect(learningsPosts()).toBe(1);
  });

  it("phrase hidden inside <private> is redacted before the gate (no POST)", async () => {
    ctx.emit("subagent/end", {
      parentSessionId: "p2",
      lastAssistantMessage: [{ type: "text", text: "<private>Key Learnings: secret</private>" }],
    });
    await settle(200);
    expect(learningsPosts()).toBe(1);
  });

  it("parent session unknown to the core -> no POST", async () => {
    ctx.emit("subagent/end", {
      parentSessionId: "ghost",
      lastAssistantMessage: [{ type: "text", text: "## Key Learnings x" }],
    });
    await settle(200);
    expect(learningsPosts()).toBe(1);
  });
});

// ============================================================================
// [E] deps contract vs the object host.js builds
// ============================================================================
describe("[E] deps contract vs the object host.js builds in apply()", () => {
  it("every dep read by the wire functions is provided by host.js", () => {
    // Guard against a vacuous pass: if sections A and C did not run (e.g. a
    // `.only`/skip/filter run targeting this test alone), both sets are empty
    // and `missing` would be trivially empty. E must fail in that case.
    expect(fileRecallDepsRead.size).toBeGreaterThan(0);
    expect(learningsDepsRead.size).toBeGreaterThan(0);
    const used = new Set([...fileRecallDepsRead, ...learningsDepsRead]);
    console.log(
      `  wire functions read : ${[...used].sort((a, b) => a.localeCompare(b)).join(", ")}`,
    );
    console.log(`  host.js apply() provides: ${HOST_PROVIDES.join(", ")}`);
    const missing = [...used].filter((k) => !HOST_PROVIDES.includes(k));
    expect(missing).toEqual([]);
  });
});

// ============================================================================
// [F] apply() wiring over the Agent link (ticket #35)
// ============================================================================
// The wiring suite at its highest seam: a fake DSH context plus a fake MCP
// endpoint. Every scenario starts agents through apply() and asserts what the
// fake DSH side actually sees — exactly one fiber per agent, which tools were
// registered, which notice reached the system prompt — plus the requests the
// fake server received. Fresh module per test (vi.resetModules) so the
// module-level discovery cache and warn-once set start empty.

const LINK_SERVER_URL = "http://rembric.test";
const LINK_GUARD =
  "Tell the user about this in your first reply. Do not create or edit a `.rembric` file yourself: " +
  "where a workspace's memories live is the user's decision. Only do it when the user explicitly asks, " +
  "and ask them for the project slug first.";

let linkedApply;
const createdDirs = [];
let savedFetch;
let savedSlug;

function linkTempDir(kind) {
  const dir = mkdtempSync(join(tmpdir(), `rembric-link-${kind}-`));
  createdDirs.push(dir);
  return dir;
}

function linkGitDir() {
  const dir = linkTempDir("git");
  linkGit(dir, "init", "-q");
  linkGit(dir, "commit", "-q", "--allow-empty", "-m", "one");
  return dir;
}

function linkGit(dir, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=T", "-C", dir, ...args],
    { encoding: "utf8" },
  ).trim();
}

// Agent whose own ctx.inject records an ORDERED event log: every inject fiber,
// every tool registration, every prompt section, every fiber disposal — each
// tagged with the fiber it happened on. `live` holds the fibers not yet
// disposed, so "two live fibers" is directly observable.
function makeLinkAgent(sid, log, live, opts = {}) {
  let seq = 0;
  return {
    id: sid,
    session: { id: sid, header: {} },
    ctx: {
      inject(names, cb) {
        // opts.attach: false simulates a host attach that fails (relink failure
        // scenario): nothing lands in the log, so live stays as the caller left it.
        if (opts.attach === false) {
          return { dispose: () => {} };
        }
        const fiber = { id: ++seq };
        log.push({ type: "inject", fiber: fiber.id, names: [...names] });
        live.set(fiber.id, fiber);
        cb({
          tools: { register: (def) => log.push({ type: "tool", fiber: fiber.id, name: def.name }) },
          systemPrompt: {
            section: (s) =>
              log.push({ type: "section", fiber: fiber.id, name: s.name, text: s.text }),
          },
        });
        return {
          dispose: () => {
            log.push({ type: "dispose", fiber: fiber.id });
            live.delete(fiber.id);
          },
        };
      },
    },
  };
}

// Fake apply-context: async emit awaits every handler so setup finishes before
// assertions; effects are stored so a test can run plugin-unload; commands are
// captured; credentials and working directories are served from the harness.
function makeLinkCtx({ agents, dirs, tokenValue }) {
  const handlers = new Map();
  const effects = [];
  const registered = new Map();
  const warnings = [];
  const credWrites = [];
  const credStore = {
    entries: new Map(),
    resolve: async (ref) => credStore.entries.get(ref) ?? tokenValueRef(ref),
    set: async (ref, value) => {
      credWrites.push({ ref, value });
      credStore.entries.set(ref, { value, source: "store" });
    },
  };
  const tokenValueRef = (_ref) => (tokenValue ? { value: tokenValue, source: "store" } : undefined);
  const emit = async (name, ...args) => {
    // oxlint-disable-next-line unicorn/no-useless-spread -- defensive copy: iteration stays safe if a handler mutates the handler list during emit
    for (const fn of [...(handlers.get(name) ?? [])]) await fn(...args);
  };
  const ctx = {
    get: () => undefined,
    on: (name, fn) => {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
      return () =>
        handlers.set(
          name,
          (handlers.get(name) ?? []).filter((f) => f !== fn),
        );
    },
    emit,
    effect: (fn) => {
      effects.push(fn);
      return () => {};
    },
    inject: () => ({ dispose: () => {} }),
    logger: { warn: (m) => warnings.push(String(m)) },
    credentials: credStore,
    agents: { list: () => agents },
    workingDirectory: { get: (session) => dirs.get(String(session?.id ?? "")) },
    commands: {
      register: (def) => {
        registered.set(def.name, def);
        return () => registered.delete(def.name);
      },
    },
  };
  return { ctx, emit, effects, registered, warnings, credStore, credWrites };
}

// Server spy: answers POST /api/repositories/resolve and JSON-RPC on /mcp
// endpoints; records every request with its pathname. Every response answers
// both json() and text() — project.js reads json(), mcp-client reads text().
function makeLinkFetch({ resolvePayload, resolveStatus = 200, tools, throwWhen } = {}) {
  const calls = [];
  const toolSet = tools ?? [{ name: "memory.remember" }, { name: "memory.search" }];
  let sessionSeq = 0;
  let attempt = 0;
  let resolveCount = 0;
  const reply = (status, payload, extraHeaders = {}) => {
    const headers = new Map(Object.entries(extraHeaders));
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => headers.get(String(k).toLowerCase()) ?? null },
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    };
  };
  const fetch = async (url, opts = {}) => {
    const u = String(url);
    const pathname = new URL(u).pathname;
    const body = opts.body ? JSON.parse(opts.body) : {};
    const lower = new Map(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (throwWhen?.({ pathname, body, method: opts.method ?? "POST", attempt: ++attempt })) {
      throw new Error("forced fetch failure");
    }
    calls.push({
      url: u,
      pathname,
      attempt,
      method: body.method ?? null,
      toolName: body.params?.name ?? null,
      toolArgs: body.params?.arguments ?? null,
      sessionId: lower.get("mcp-session-id") ?? null,
    });
    if (pathname === "/api/repositories/resolve") {
      // resolvePayload may be a function of the call index so a test can make
      // the server answer differently across a session's re-resolves.
      const payload =
        typeof resolvePayload === "function"
          ? resolvePayload({ body, index: resolveCount++ })
          : (resolvePayload ?? { ok: true, outcome: "unbound", reason: "not_bound" });
      return reply(resolveStatus, payload);
    }
    if (body.method === "initialize") {
      return reply(
        200,
        {
          jsonrpc: "2.0",
          id: body.id ?? null,
          result: {
            protocolVersion: "2025-06-18",
            instructions: "Use memory_remember to store facts.",
          },
        },
        { "mcp-session-id": `srv-${++sessionSeq}` },
      );
    }
    if (body.method === "notifications/initialized") return reply(202, {});
    if (body.method === "tools/list") {
      return reply(200, {
        jsonrpc: "2.0",
        id: body.id ?? null,
        result: { tools: toolSet },
      });
    }
    if (body.method === "tools/call") {
      return reply(200, {
        jsonrpc: "2.0",
        id: body.id ?? null,
        result: { content: [{ type: "text", text: "recall result" }], isError: false },
      });
    }
    return reply(200, { jsonrpc: "2.0", id: body.id ?? null, result: {} });
  };
  return { calls, fetch };
}

function startLinked({ agents, dirs, token = "tok", spy }) {
  globalThis.fetch = spy.fetch;
  const harness = makeLinkCtx({ agents, dirs, tokenValue: token });
  linkedApply(harness.ctx, { serverUrl: LINK_SERVER_URL });
  return harness;
}

async function linkStatus(registered, agent, want, ms = 2000) {
  const t0 = Date.now();
  let text = "";
  while (Date.now() - t0 < ms) {
    const res = await registered.get("rembric-status").handler({ agent });
    text = res?.text ?? "";
    if (!want || text.includes(want)) return text;
    await settle(20);
  }
  return text;
}

const linkInjects = (log) => log.filter((e) => e.type === "inject");
const linkTools = (log, fiber) => log.filter((e) => e.type === "tool" && e.fiber === fiber);
const linkSections = (log, fiber) => log.filter((e) => e.type === "section" && e.fiber === fiber);

beforeEach(async () => {
  vi.resetModules();
  savedFetch = globalThis.fetch;
  savedSlug = process.env.REMBRIC_PROJECT_SLUG;
  delete process.env.REMBRIC_PROJECT_SLUG;
  ({ apply: linkedApply } = await import("../host.js"));
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  if (savedSlug === undefined) delete process.env.REMBRIC_PROJECT_SLUG;
  else process.env.REMBRIC_PROJECT_SLUG = savedSlug;
});

afterAll(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
});

describe("[F] apply() builds every connection through the Agent link", () => {
  it("connected start attaches exactly one outcome, once", async () => {
    const dir = linkTempDir("plain");
    writeFileSync(join(dir, ".rembric"), "PROJECT_SLUG=alpha\n");
    const log = [];
    const live = new Map();
    const agent = makeLinkAgent("s-f1", log, live);
    const spy = makeLinkFetch();
    const { registered } = startLinked({
      agents: [agent],
      dirs: new Map([["s-f1", dir]]),
      spy,
    });
    const text = await linkStatus(registered, agent, "Mode: on");
    expect(text).toContain("Project: alpha (.rembric file)");
    expect(text).toContain("Mode: on (project)");
    expect(text).toContain("Tools: 2");
    const injects = linkInjects(log);
    expect(injects).toHaveLength(1);
    expect(injects[0].names).toEqual(["systemPrompt", "tools"]);
    expect(linkTools(log, injects[0].fiber).map((e) => e.name)).toEqual([
      "memory_remember",
      "memory_search",
    ]);
    const sections = linkSections(log, injects[0].fiber);
    expect(sections).toHaveLength(1);
    expect(sections[0].name).toBe("context:rembric");
    expect(sections[0].text).toContain("memory_remember");
    expect(live.size).toBe(1);
  });

  it("agent/created for an already-linked agent reuses the record — no second fiber", async () => {
    const dir = linkTempDir("plain");
    writeFileSync(join(dir, ".rembric"), "PROJECT_SLUG=alpha\n");
    const log = [];
    const live = new Map();
    const agent = makeLinkAgent("s-f1b", log, live);
    const spy = makeLinkFetch();
    const { registered, emit } = startLinked({
      agents: [agent],
      dirs: new Map([["s-f1b", dir]]),
      spy,
    });
    await linkStatus(registered, agent, "Mode: on");
    await emit("agent/created", { agent });
    expect(linkInjects(log)).toHaveLength(1);
    expect(live.size).toBe(1);
    // the second start made no new server request either — the record answered
    expect(spy.calls.filter((c) => c.method === "initialize")).toHaveLength(2); // discovery + own client
  });

  it("no_project start attaches one off outcome whose notice names both enable paths", async () => {
    const dir = linkTempDir("plain");
    const log = [];
    const live = new Map();
    const agent = makeLinkAgent("s-f2", log, live);
    const spy = makeLinkFetch();
    const { registered } = startLinked({ agents: [agent], dirs: new Map([["s-f2", dir]]), spy });
    const text = await linkStatus(registered, agent, "no_project");
    expect(text).toContain("Mode: off (no_project)");
    expect(text).toContain("Reason: no_choice");
    expect(text).not.toContain("Tools:");
    expect(spy.calls).toHaveLength(0);
    const injects = linkInjects(log);
    expect(injects).toHaveLength(1);
    expect(injects[0].names).toEqual(["systemPrompt"]);
    expect(linkTools(log, injects[0].fiber)).toHaveLength(0);
    const section = linkSections(log, injects[0].fiber)[0];
    expect(section.name).toBe("context:rembric");
    expect(section.text).toContain("REMBRIC_PROJECT_SLUG");
    expect(section.text).toContain(".rembric");
    expect(section.text.trimEnd().endsWith(LINK_GUARD)).toBe(true);
  });

  it("unbound start attaches one off outcome whose notice names the binding remedy", async () => {
    const dir = linkGitDir();
    const log = [];
    const live = new Map();
    const agent = makeLinkAgent("s-f3", log, live);
    const spy = makeLinkFetch({
      resolvePayload: { ok: true, outcome: "unbound", reason: "not_bound" },
    });
    const { registered } = startLinked({ agents: [agent], dirs: new Map([["s-f3", dir]]), spy });
    const text = await linkStatus(registered, agent, "unbound");
    expect(text).toContain("Mode: off (unbound)");
    expect(text).toContain("Reason: not_bound");
    expect(text).not.toContain("Tools:");
    const injects = linkInjects(log);
    expect(injects).toHaveLength(1);
    expect(injects[0].names).toEqual(["systemPrompt"]);
    const section = linkSections(log, injects[0].fiber)[0];
    expect(section.text).toContain("bind");
    expect(section.text).toContain(".rembric");
    // off means off: no MCP request was made for an unbound repository
    expect(spy.calls.filter((c) => c.pathname.startsWith("/mcp/"))).toHaveLength(0);
  });

  it("project without a token records refused/no_token, not an unresolved session", async () => {
    const dir = linkTempDir("plain");
    writeFileSync(join(dir, ".rembric"), "PROJECT_SLUG=alpha\n");
    const log = [];
    const live = new Map();
    const agent = makeLinkAgent("s-f4", log, live);
    const spy = makeLinkFetch();
    const { registered } = startLinked({
      agents: [agent],
      dirs: new Map([["s-f4", dir]]),
      token: null,
      spy,
    });
    const text = await linkStatus(registered, agent, "refused");
    expect(text).toContain("Mode: off (refused)");
    expect(text).toContain("Reason: no_token");
    expect(text).not.toContain("Tools:");
    expect(text).not.toContain("Project: not resolved");
    const injects = linkInjects(log);
    expect(injects).toHaveLength(1);
    const section = linkSections(log, injects[0].fiber)[0];
    expect(section.text).toContain("/rembric-login");
    // a project with no token must not knock on the server's door
    expect(spy.calls).toHaveLength(0);
  });

  it("server refusal (ambiguous binding) records refused and injects its remedy notice", async () => {
    const dir = linkGitDir();
    const log = [];
    const live = new Map();
    const agent = makeLinkAgent("s-f5", log, live);
    const spy = makeLinkFetch({
      resolveStatus: 409,
      resolvePayload: { code: "repository_ambiguous", slugs: ["alpha", "beta"] },
    });
    const { registered } = startLinked({ agents: [agent], dirs: new Map([["s-f5", dir]]), spy });
    const text = await linkStatus(registered, agent, "ambiguous");
    expect(text).toContain("Mode: off (refused)");
    expect(text).toContain("Reason: ambiguous");
    const injects = linkInjects(log);
    expect(injects).toHaveLength(1);
    const section = linkSections(log, injects[0].fiber)[0];
    expect(section.text).toContain("alpha, beta");
    expect(section.text).toContain(".rembric");
    expect(spy.calls.filter((c) => c.pathname.startsWith("/mcp/"))).toHaveLength(0);
  });

  it("agent/disposed removes the fiber and the record through the single removal path", async () => {
    const dir = linkTempDir("plain");
    writeFileSync(join(dir, ".rembric"), "PROJECT_SLUG=alpha\n");
    const log = [];
    const live = new Map();
    const agent = makeLinkAgent("s-f6", log, live);
    const spy = makeLinkFetch();
    const { registered, emit } = startLinked({
      agents: [agent],
      dirs: new Map([["s-f6", dir]]),
      spy,
    });
    await linkStatus(registered, agent, "Mode: on");
    await emit("agent/disposed", { agent });
    expect(log.some((e) => e.type === "dispose" && e.fiber === linkInjects(log)[0].fiber)).toBe(
      true,
    );
    expect(live.size).toBe(0);
    const text = await registered.get("rembric-status").handler({ agent });
    expect(text.text).toContain("Project: not resolved for this session");
  });

  it("relink ordering: the old fiber is disposed before the new one attaches", async () => {
    const dir = linkTempDir("plain");
    writeFileSync(join(dir, ".rembric"), "PROJECT_SLUG=alpha\n");
    const log = [];
    const live = new Map();
    const agent = makeLinkAgent("s-f7", log, live);
    const spy = makeLinkFetch();
    const { registered, emit } = startLinked({
      agents: [agent],
      dirs: new Map([["s-f7", dir]]),
      spy,
    });
    await linkStatus(registered, agent, "Mode: on");
    const firstInject = linkInjects(log)[0];
    await emit("agent/disposed", { agent });
    await settle(20);
    expect(live.size).toBe(0);
    await emit("agent/created", { agent });
    const text = await linkStatus(registered, agent, "Mode: on");
    expect(text).toContain("Tools: 2");
    const injects = linkInjects(log);
    expect(injects).toHaveLength(2);
    const disposeIndex = log.findIndex((e) => e.type === "dispose");
    const firstIndex = log.indexOf(firstInject);
    const secondIndex = log.indexOf(injects[1]);
    expect(disposeIndex).toBeGreaterThan(firstIndex);
    expect(disposeIndex).toBeLessThan(secondIndex);
    expect(live.size).toBe(1);
    expect(linkTools(log, injects[1].fiber).map((e) => e.name)).toEqual([
      "memory_remember",
      "memory_search",
    ]);
  });

  it("plugin unload disposes every fiber and clears every recorded outcome", async () => {
    const dirOn = linkTempDir("plain");
    writeFileSync(join(dirOn, ".rembric"), "PROJECT_SLUG=alpha\n");
    const dirOff = linkTempDir("plain");
    const log1 = [];
    const live1 = new Map();
    const log2 = [];
    const live2 = new Map();
    const agentOn = makeLinkAgent("s-f8a", log1, live1);
    const agentOff = makeLinkAgent("s-f8b", log2, live2);
    const spy = makeLinkFetch();
    const { registered, effects } = startLinked({
      agents: [agentOn, agentOff],
      dirs: new Map([
        ["s-f8a", dirOn],
        ["s-f8b", dirOff],
      ]),
      spy,
    });
    await linkStatus(registered, agentOn, "Mode: on");
    const statusHandler = registered.get("rembric-status").handler;
    for (const fn of effects) {
      const dispose = fn();
      if (typeof dispose === "function") dispose();
    }
    expect(log1.some((e) => e.type === "dispose")).toBe(true);
    expect(log2.some((e) => e.type === "dispose")).toBe(true);
    expect(live1.size).toBe(0);
    expect(live2.size).toBe(0);
    expect((await statusHandler({ agent: agentOn })).text).toContain(
      "Project: not resolved for this session",
    );
    expect((await statusHandler({ agent: agentOff })).text).toContain(
      "Project: not resolved for this session",
    );
  });
});

// ============================================================================
// [G] commands read the outcome (ticket #36)
// ============================================================================
// Same apply() seam as [F], but driving the registered command handlers: every
// command asks the Agent link for the session's outcome, connected sessions
// invoke tools through the link (name resolution happens inside it), and
// off/refused sessions answer with exactly the notice the prompt section shows.

function startCommandAgent(spy, { sid, withSlug = true, token = "tok" }) {
  const dir = linkTempDir("plain");
  if (withSlug) writeFileSync(join(dir, ".rembric"), "PROJECT_SLUG=alpha\n");
  const log = [];
  const live = new Map();
  const agent = makeLinkAgent(sid, log, live);
  const harness = startLinked({ agents: [agent], dirs: new Map([[sid, dir]]), token, spy });
  return { ...harness, agent, log, live };
}

async function readyConnected(spy, sid = "s-g1") {
  const h = startCommandAgent(spy, { sid });
  const text = await linkStatus(h.registered, h.agent, "Mode: on");
  if (!text.includes("Mode: on")) throw new Error(`agent never reached connected: ${text}`);
  return h;
}

const COMMAND_CASES = [
  ["recall", { rawInput: "anything" }],
  ["context", {}],
  ["remember", { rawInput: "note to save" }],
  ["summary", {}],
];

describe("[G] commands read the outcome", () => {
  it("/recall routes through the link: memory_search resolves to memory.search", async () => {
    const spy = makeLinkFetch();
    const h = await readyConnected(spy);
    const res = await h.registered.get("recall").handler({ agent: h.agent, rawInput: "widget" });
    expect(res.kind).toBe("success");
    expect(res.text).toBe("rembric: recall result");
    const call = spy.calls.find((c) => c.method === "tools/call");
    expect(call).toBeTruthy();
    expect(call.pathname).toBe("/mcp/alpha");
    expect(call.toolName).toBe("memory.search");
    expect(call.toolArgs).toEqual({ query: "widget", limit: 8 });
  });

  it("/context routes through the link and formats the reply", async () => {
    const spy = makeLinkFetch();
    const h = await readyConnected(spy);
    const res = await h.registered.get("context").handler({ agent: h.agent });
    expect(res.kind).toBe("success");
    expect(res.text).toBe("rembric: recall result");
    const call = spy.calls.find((c) => c.method === "tools/call");
    expect(call.toolName).toBe("memory_context");
  });

  it("/remember routes through the link: memory_save resolves to memory.save", async () => {
    const spy = makeLinkFetch({
      tools: [{ name: "memory.remember" }, { name: "memory.search" }, { name: "memory.save" }],
    });
    const h = await readyConnected(spy);
    const res = await h.registered
      .get("remember")
      .handler({ agent: h.agent, rawInput: "keep this rule" });
    expect(res.kind).toBe("success");
    expect(res.text).toBe("saved: keep this rule");
    const call = spy.calls.find((c) => c.method === "tools/call" && c.toolName === "memory.save");
    expect(call).toBeTruthy();
    expect(call.toolArgs.title).toBe("keep this rule");
    expect(call.toolArgs.type).toBe("reference");
    expect(call.toolArgs.tags).toEqual(["remember-command"]);
  });

  it("/summary before any human prompt reports the session as not registered", async () => {
    const spy = makeLinkFetch();
    const h = await readyConnected(spy);
    const res = await h.registered.get("summary").handler({ agent: h.agent });
    expect(res.kind).toBe("error");
    expect(res.text).toContain("session not registered with Rembric yet");
  });

  it("/summary flushes through the outcome's core once the session is registered", async () => {
    const spy = makeLinkFetch();
    const h = await readyConnected(spy);
    await h.emit("agent/inbox/inserted", {
      agent: h.agent,
      message: {
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text: "hi" }],
      },
    });
    const registered = await waitFor(() =>
      spy.calls.some((c) => c.pathname === "/api/alpha/sessions"),
    );
    expect(registered).toBe(true);
    const res = await h.registered.get("summary").handler({ agent: h.agent });
    expect(res.kind).toBe("success");
    expect(res.text).toBe("summary flushed");
    expect(spy.calls.some((c) => c.pathname === "/api/alpha/sessions/s-g1/summary")).toBe(true);
  });

  it("off session: every command replies with exactly the injected notice, no request sent", async () => {
    const spy = makeLinkFetch();
    const h = startCommandAgent(spy, { sid: "s-g4", withSlug: false });
    const text = await linkStatus(h.registered, h.agent, "no_project");
    const notice = linkSections(h.log, linkInjects(h.log)[0].fiber)[0].text;
    expect(text).toContain("Mode: off (no_project)");
    expect(text).toContain("Reason: no_choice");
    expect(text).toContain(notice);
    expect(text).not.toContain("Tools:");
    for (const [name, extra] of COMMAND_CASES) {
      const res = await h.registered.get(name).handler({ agent: h.agent, ...extra });
      expect(res.kind).toBe("error");
      expect(res.text).toBe(notice);
    }
    expect(spy.calls).toHaveLength(0);
  });

  it("refused session: commands print the no-token notice; status shows reason + remedy", async () => {
    const spy = makeLinkFetch();
    const h = startCommandAgent(spy, { sid: "s-g2", token: null });
    const text = await linkStatus(h.registered, h.agent, "refused");
    const notice = linkSections(h.log, linkInjects(h.log)[0].fiber)[0].text;
    expect(text).toContain("Mode: off (refused)");
    expect(text).toContain("Reason: no_token");
    expect(text).toContain("/rembric-login"); // remedy carried by the notice
    expect(text).toContain(notice);
    expect(text).not.toContain("Tools:");
    for (const [name, extra] of COMMAND_CASES) {
      const res = await h.registered.get(name).handler({ agent: h.agent, ...extra });
      expect(res.kind).toBe("error");
      expect(res.text).toBe(notice);
    }
    expect(spy.calls).toHaveLength(0);
  });
});

// ============================================================================
// [H] the legacy state record is gone (source scan)
// ============================================================================
describe("[H] legacy state record deleted (source scan)", () => {
  const commandsSrc = readFileSync(
    fileURLToPath(new URL("../commands.js", import.meta.url)),
    "utf8",
  );
  const hostSrc = readFileSync(fileURLToPath(new URL("../host.js", import.meta.url)), "utf8");

  it("no hardcoded not-connected string remains anywhere", () => {
    expect(commandsSrc).not.toMatch(/not connected/i);
    expect(hostSrc).not.toMatch(/not connected/i);
  });

  it("no command or host getter reads the removed compat surface", () => {
    for (const src of [commandsSrc, hostSrc]) {
      expect(src).not.toMatch(/getStateForAgent|getStateBySession|legacyView/);
    }
  });

  it("commands read outcomes via forAgent/forSession and call through the link", () => {
    expect(commandsSrc).toMatch(/deps\.forAgent/);
    expect(commandsSrc).toMatch(/deps\.forSession/);
    expect(commandsSrc).toMatch(/deps\.call\(/);
    expect(hostSrc).toMatch(/forAgent: \(agent\) => link\.forAgent\(agent\)/);
  });
});

// ============================================================================
// [I] login repairs the session it runs in (ticket #37)
// ============================================================================
// Same apply() seam as [F]/[G], driving the real /rembric-login handler:
// save token → Connection check → relink (and only when the check succeeded
// and the recorded outcome is not Connected). The credential-store write log,
// the request spy (with a per-request throw switch) and the ordered agent
// event log make every ruling observable end to end.

function startLoginAgent(spy, { sid, token = null, withSlug = true }) {
  const dir = linkTempDir("plain");
  if (withSlug) writeFileSync(join(dir, ".rembric"), "PROJECT_SLUG=alpha\n");
  const log = [];
  const live = new Map();
  const agent = makeLinkAgent(sid, log, live);
  const harness = startLinked({ agents: [agent], dirs: new Map([[sid, dir]]), token, spy });
  return { ...harness, agent, log, live };
}

const loginWith = (harness, agent, token) =>
  harness.registered.get("rembric-login").handler({ agent, rawInput: token });

describe("[I] login repairs the session it runs in", () => {
  it("refused (no_token) session + successful check relinks it into one live fiber", async () => {
    const spy = makeLinkFetch();
    const h = startLoginAgent(spy, { sid: "s-i1", token: null });
    const started = await linkStatus(h.registered, h.agent, "refused");
    expect(started).toContain("Mode: off (refused)");
    expect(started).toContain("Reason: no_token");
    expect(spy.calls).toHaveLength(0);
    const res = await loginWith(h, h.agent, "tok-new");
    expect(res.kind).toBe("success");
    expect(res.text).toContain("token saved — connected to alpha, 2 tools");
    expect(h.credWrites).toEqual([{ ref: "REMBRIC_API_TOKEN", value: "tok-new" }]);
    const injects = linkInjects(h.log);
    expect(injects).toHaveLength(2);
    expect(injects[0].names).toEqual(["systemPrompt"]);
    expect(injects[1].names).toEqual(["systemPrompt", "tools"]);
    expect(linkTools(h.log, injects[1].fiber).map((e) => e.name)).toEqual([
      "memory_remember",
      "memory_search",
    ]);
    expect(h.live.size).toBe(1);
    // the check probed the bare endpoint; the relink connected to the project
    // endpoint (its link does one discovery init plus its own client init)
    expect(spy.calls.some((c) => c.pathname === "/mcp" && c.method === "initialize")).toBe(true);
    expect(
      spy.calls.filter((c) => c.pathname === "/mcp/alpha" && c.method === "initialize"),
    ).toHaveLength(2);
  });

  it("connected session + successful check never re-registers: exactly one registration stays", async () => {
    const spy = makeLinkFetch();
    const h = startLoginAgent(spy, { sid: "s-i2", token: "tok-old" });
    await linkStatus(h.registered, h.agent, "Mode: on");
    const alphaBefore = spy.calls.filter((c) => c.pathname === "/mcp/alpha").length;
    const res = await loginWith(h, h.agent, "tok-new");
    expect(res.kind).toBe("success");
    expect(res.text).toContain("token saved — connected to alpha, 2 tools");
    expect(h.credWrites).toEqual([{ ref: "REMBRIC_API_TOKEN", value: "tok-new" }]);
    expect(linkInjects(h.log)).toHaveLength(1);
    expect(h.live.size).toBe(1);
    // no reconnect: only the bare-endpoint check reached the server
    expect(spy.calls.filter((c) => c.pathname === "/mcp/alpha")).toHaveLength(alphaBefore);
    expect(spy.calls.some((c) => c.pathname === "/mcp" && c.method === "initialize")).toBe(true);
  });

  it("off (no_project) session + successful check relinks it and still repeats the project reason", async () => {
    const spy = makeLinkFetch();
    const h = startLoginAgent(spy, { sid: "s-i3", token: null, withSlug: false });
    const started = await linkStatus(h.registered, h.agent, "no_project");
    expect(started).toContain("Mode: off (no_project)");
    const res = await loginWith(h, h.agent, "tok-new");
    expect(res.kind).toBe("success");
    expect(res.text).toContain("token saved — ");
    expect(res.text).toContain("REMBRIC_PROJECT_SLUG");
    expect(h.credWrites).toEqual([{ ref: "REMBRIC_API_TOKEN", value: "tok-new" }]);
    // the repair ran (off is not Connected): the old fiber was disposed and a
    // fresh off fiber re-attached — the re-resolved record still says no_project
    expect(h.log.some((e) => e.type === "dispose")).toBe(true);
    expect(linkInjects(h.log)).toHaveLength(2);
    expect(linkInjects(h.log)[1].names).toEqual(["systemPrompt"]);
    expect(h.live.size).toBe(1);
    expect(spy.calls.filter((c) => c.pathname === "/mcp/alpha")).toHaveLength(0);
  });

  it("off (unbound) session + successful check relinks it; the now-bound repo comes back Connected", async () => {
    const dir = linkGitDir();
    const log = [];
    const live = new Map();
    const agent = makeLinkAgent("s-i7", log, live);
    // first resolve answers unbound, the relink's re-resolve answers bound
    const spy = makeLinkFetch({
      resolvePayload: ({ index }) =>
        index === 0
          ? { ok: true, outcome: "unbound", reason: "not_bound" }
          : { ok: true, outcome: "bound", slug: "alpha" },
    });
    const h = {
      ...startLinked({ agents: [agent], dirs: new Map([["s-i7", dir]]), token: "tok-old", spy }),
      agent,
      log,
      live,
    };
    const started = await linkStatus(h.registered, agent, "unbound");
    expect(started).toContain("Mode: off (unbound)");
    expect(spy.calls.filter((c) => c.pathname === "/api/repositories/resolve")).toHaveLength(1);
    const res = await loginWith(h, agent, "tok-bind");
    expect(res.kind).toBe("success");
    expect(res.text).toContain("token saved — connected to alpha, 2 tools");
    expect(h.credWrites).toEqual([{ ref: "REMBRIC_API_TOKEN", value: "tok-bind" }]);
    // the relink re-resolved through the server and got the binding this time
    expect(spy.calls.filter((c) => c.pathname === "/api/repositories/resolve")).toHaveLength(2);
    const injects = linkInjects(log);
    expect(injects).toHaveLength(2);
    expect(injects[0].names).toEqual(["systemPrompt"]);
    expect(injects[1].names).toEqual(["systemPrompt", "tools"]);
    expect(live.size).toBe(1);
    // check probed bare /mcp; the relink connected to /mcp/alpha (fresh token
    // misses the discovery cache, so discovery + own client each init once)
    expect(spy.calls.some((c) => c.pathname === "/mcp" && c.method === "initialize")).toBe(true);
    expect(
      spy.calls.filter((c) => c.pathname === "/mcp/alpha" && c.method === "initialize"),
    ).toHaveLength(2);
  });

  it("failed check saves the token, reports the failure, and touches nothing", async () => {
    const spy = makeLinkFetch({ throwWhen: ({ pathname }) => pathname === "/mcp" });
    const h = startLoginAgent(spy, { sid: "s-i4", token: "tok" });
    await linkStatus(h.registered, h.agent, "Mode: on");
    const res = await loginWith(h, h.agent, "tok-bad");
    expect(res.kind).toBe("error");
    expect(res.text).toContain("token saved, but the connection check failed");
    expect(h.credWrites).toEqual([{ ref: "REMBRIC_API_TOKEN", value: "tok-bad" }]);
    expect(linkInjects(h.log)).toHaveLength(1);
    expect(h.live.size).toBe(1);
    const status = await linkStatus(h.registered, h.agent, "Mode: on");
    expect(status).toContain("Tools: 2");
  });

  it("failed relink restores the prior record: its notice still serves, nothing re-attached", async () => {
    // A connected session is never relinked (ADR-0004), so the failing
    // re-link must be driven from a refused record: startup had no token,
    // the check on the bare endpoint succeeds, but connecting to the
    // project endpoint fails — the link restores the prior refused record.
    const spy = makeLinkFetch({ throwWhen: ({ pathname }) => pathname === "/mcp/alpha" });
    const h = startLoginAgent(spy, { sid: "s-i5", token: null });
    const started = await linkStatus(h.registered, h.agent, "refused");
    expect(started).toContain("Reason: no_token");
    const res = await loginWith(h, h.agent, "tok-new");
    expect(res.kind).toBe("success");
    expect(res.text).toContain("token saved — ");
    expect(res.text).toContain("Nothing was connected");
    expect(h.credWrites).toEqual([{ ref: "REMBRIC_API_TOKEN", value: "tok-new" }]);
    // the restored refused record still answers status and the memory commands
    const status = await linkStatus(h.registered, h.agent, "refused");
    expect(status).toContain("Mode: off (refused)");
    expect(status).toContain("Reason: no_token");
    const recall = await h.registered.get("recall").handler({ agent: h.agent, rawInput: "widget" });
    expect(recall.kind).toBe("error");
    expect(recall.text).toContain("/rembric-login");
    // the failed relink detached the old fiber and attached nothing new
    expect(h.log.some((e) => e.type === "dispose")).toBe(true);
    expect(linkInjects(h.log)).toHaveLength(1);
    expect(h.live.size).toBe(0);
  });

  it("session identity survives the repair: same Session id after relink", async () => {
    const spy = makeLinkFetch();
    const h = startLoginAgent(spy, { sid: "s-i6", token: null });
    await linkStatus(h.registered, h.agent, "refused");
    await loginWith(h, h.agent, "tok-new");
    await h.emit("agent/inbox/inserted", {
      agent: h.agent,
      message: {
        role: "user",
        source: { kind: "user" },
        content: [{ type: "text", text: "hi" }],
      },
    });
    const registered = await waitFor(() =>
      spy.calls.some((c) => c.pathname === "/api/alpha/sessions"),
    );
    expect(registered).toBe(true);
    const res = await h.registered.get("summary").handler({ agent: h.agent });
    expect(res.kind).toBe("success");
    expect(spy.calls.some((c) => c.pathname === "/api/alpha/sessions/s-i6/summary")).toBe(true);
  });
});
