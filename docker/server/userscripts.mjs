import { createHash } from "node:crypto";

const MULTI_KEYS = new Set(["match", "include", "exclude", "require", "grant"]);

function parseMetadata(source) {
  const block = source.match(/\/\/ ==UserScript==[^\S\r\n]*\r?\n([\s\S]*?)\/\/ ==\/UserScript==/);
  if (!block) throw new Error("missing ==UserScript== metadata block");
  const meta = { match: [], include: [], exclude: [], require: [], grant: [], noframes: false };
  for (const line of block[1].split(/\r?\n/)) {
    const m = line.match(/^\s*\/\/\s*@(\S+)(?:\s+(.*?))?\s*$/);
    if (!m) continue;
    const key = m[1];
    const value = m[2] ?? "";
    if (key === "noframes") meta.noframes = true;
    else if (MULTI_KEYS.has(key)) meta[key].push(value);
    else if (!(key in meta)) meta[key] = value;
  }
  return meta;
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function matchPatternToRegExp(pattern) {
  if (pattern === "<all_urls>") return /^https?:\/\/[^/]+(?:\/.*)?$/;
  const m = pattern.match(/^(\*|http|https|file|ftp):\/\/([^/]*)(\/.*)?$/);
  if (!m) return null;
  const scheme = m[1] === "*" ? "https?" : m[1];
  let host;
  if (m[2] === "*") host = "[^/]*";
  else if (m[2].startsWith("*.")) host = "(?:[^/]+\\.)*" + escapeRegExp(m[2].slice(2));
  else host = escapeRegExp(m[2]);
  const p = (m[3] ?? "/*").split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${scheme}://${host}${p}$`);
}

function globToRegExp(glob) {
  if (glob.length > 2 && glob.startsWith("/") && glob.endsWith("/")) {
    try {
      return new RegExp(glob.slice(1, -1));
    } catch {
      return null;
    }
  }
  return new RegExp("^" + glob.split("*").map(escapeRegExp).join(".*") + "$");
}

function buildInjectedSource(meta, code) {
  const sources = (list) => list.map((r) => r && r.source).filter(Boolean);
  const cfg = JSON.stringify({
    match: sources(meta.match.map(matchPatternToRegExp)),
    include: sources(meta.include.map(globToRegExp)),
    exclude: sources(meta.exclude.map(globToRegExp)),
    noframes: meta.noframes,
    runAt: meta["run-at"] || "document-idle",
  });
  return `(function () {
var cfg = ${cfg};
var hit = function (list) { return list.some(function (s) { return new RegExp(s).test(location.href); }); };
if ((cfg.match.length || cfg.include.length) && !hit(cfg.match) && !hit(cfg.include)) return;
if (hit(cfg.exclude)) return;
if (cfg.noframes && window !== window.top) return;
var main = function () {
${code}
};
if (cfg.runAt === "document-start") {
  if (document.documentElement) main();
  else {
    var done = false;
    var go = function () { if (done) return; done = true; main(); };
    new MutationObserver(function (records, ob) {
      if (document.documentElement) { ob.disconnect(); go(); }
    }).observe(document, { childList: true });
    document.addEventListener("DOMContentLoaded", go, { once: true });
  }
} else if (cfg.runAt === "document-end") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", main, { once: true });
  else main();
} else {
  var idle = function () {
    if (window.requestIdleCallback) window.requestIdleCallback(function () { main(); }, { timeout: 3000 });
    else setTimeout(main, 0);
  };
  if (document.readyState === "complete") idle();
  else window.addEventListener("load", idle, { once: true });
}
})();`;
}

async function assembleScript(source) {
  const meta = parseMetadata(source);
  let code = source;
  if (meta.require.length) {
    const parts = [];
    for (const url of meta.require) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`@require ${url}: HTTP ${res.status}`);
      parts.push(await res.text());
    }
    code = parts.join("\n") + "\n" + source;
  }
  return {
    id: createHash("sha256").update(source).digest("hex").slice(0, 12),
    name: meta.name ?? "unnamed",
    version: meta.version ?? "",
    description: meta.description ?? "",
    runAt: meta["run-at"] || "document-idle",
    match: meta.match,
    include: meta.include,
    exclude: meta.exclude,
    source,
    injected: buildInjectedSource(meta, code),
    addedAt: new Date().toISOString(),
  };
}

const scriptSummary = (s) => ({
  id: s.id, name: s.name, version: s.version, description: s.description,
  runAt: s.runAt, match: s.match, include: s.include, exclude: s.exclude,
  addedAt: s.addedAt,
});

export function createUserscripts({ state, targets, log }) {
  const applied = new Map();

  async function applyToTarget(target) {
    if (!target.cdp) return;
    let mine = applied.get(target);
    if (!mine) {
      mine = new Map();
      applied.set(target, mine);
    }
    for (const s of state.scripts) {
      if (mine.has(s.id)) continue;
      const { identifier } = await target.cdp.send(
        "Page.addScriptToEvaluateOnNewDocument", { source: s.injected });
      mine.set(s.id, identifier);
    }
  }

  async function applyToAllTargets() {
    for (const target of targets.values()) {
      try { await applyToTarget(target); } catch {}
    }
  }

  async function removeFromTarget(target, scriptId) {
    const mine = applied.get(target);
    const identifier = mine?.get(scriptId);
    if (!identifier) return;
    mine.delete(scriptId);
    await target.cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }

  async function add(source) {
    const rec = await assembleScript(source);
    const existing = state.scripts.find((x) => x.id === rec.id);
    if (!existing) {
      state.scripts.push(rec);
      state.save();
      log("userscript added:", rec.name, rec.id);
    }
    return { rec: existing || rec, created: !existing };
  }

  return {
    async attach(target) {
      await applyToTarget(target);
    },
    detach(target) {
      applied.delete(target);
    },
    registerRoutes(app) {
      app.get("/bb/userscripts", (c) => c.json(state.scripts.map(scriptSummary)));

      app.get("/bb/userscripts/:id", (c) => {
        const s = state.scripts.find((x) => x.id === c.req.param("id"));
        return s ? c.json({ ...scriptSummary(s), source: s.source })
                 : c.json({ error: "not found" }, 404);
      });

      app.post("/bb/userscripts", async (c) => {
        if ((c.req.header("content-type") || "").startsWith("multipart/form-data")) {
          const body = await c.req.parseBody({ all: true }).catch(() => null);
          const files = [];
          for (const v of Object.values(body || {})) {
            for (const item of Array.isArray(v) ? v : [v]) {
              // file parts arrive as File objects; text fields are plain strings
              if (item && typeof item === "object" && typeof item.text === "function")
                files.push(item);
            }
          }
          if (!files.length)
            return c.json({ error: "no file part in multipart body" }, 400);
          const results = [];
          for (const f of files) {
            try {
              const { rec, created } = await add(await f.text());
              results.push({ file: f.name, ok: true, status: created ? 201 : 200, ...scriptSummary(rec) });
            } catch (e) {
              results.push({ file: f.name, ok: false, error: e.message });
            }
          }
          await applyToAllTargets();
          return c.json({ results }, results.some((r) => r.ok) ? 200 : 400);
        }
        let source = await c.req.text();
        try {
          const j = JSON.parse(source);
          if (j && typeof j.source === "string") source = j.source;
        } catch {}
        let added;
        try {
          added = await add(source);
        } catch (e) {
          return c.json({ error: e.message }, 400);
        }
        await applyToAllTargets();
        return c.json(scriptSummary(added.rec), added.created ? 201 : 200);
      });

      app.delete("/bb/userscripts/:id", async (c) => {
        const id = c.req.param("id");
        const i = state.scripts.findIndex((x) => x.id === id);
        if (i === -1) return c.json({ error: "not found" }, 404);
        state.scripts.splice(i, 1);
        state.save();
        log("userscript removed:", id);
        for (const target of targets.values()) {
          try { await removeFromTarget(target, id); } catch {}
        }
        return c.body(null, 204);
      });
    },
  };
}
