const FG_EXPR = "(() => { try { return document.visibilityState === \"visible\" || document.hasFocus(); } catch { return false; } })()";
const SWEEP_MS = 15000;

export function createAutoclose({ state, targets, cdpHttp, log }) {
  const isPaused = (ac, now) =>
    !!(ac.paused || (ac.pausedUntil && ac.pausedUntil > now));

  function view() {
    const ac = state.autoclose;
    const now = Date.now();
    return {
      idleMinutes: ac.idleMinutes,
      paused: isPaused(ac, now),
      pausedUntil: ac.pausedUntil ? new Date(ac.pausedUntil).toISOString() : null,
      tabs: [...targets.entries()].map(([id, t]) => ({
        id,
        url: t.url || "",
        title: t.title || "",
        foreground: !!t.foreground,
        neverClose: !!state.autoclose.tabs[id],
        lastForegroundAt: t.lastForegroundAt
          ? new Date(t.lastForegroundAt).toISOString() : null,
      })),
    };
  }

  function pruneTabs() {
    let pruned = false;
    for (const id of Object.keys(state.autoclose.tabs)) {
      if (!targets.has(id)) {
        delete state.autoclose.tabs[id];
        pruned = true;
      }
    }
    if (pruned) state.save();
  }

  async function sweep() {
    const ac = state.autoclose;
    const now = Date.now();
    if (ac.pausedUntil && ac.pausedUntil <= now) {
      ac.pausedUntil = 0;
      state.save();
      log("autoclose: pause expired, resumed");
    }
    for (const t of targets.values()) {
      if (!t.cdp) continue;
      try {
        const r = await t.cdp.send("Runtime.evaluate",
          { expression: FG_EXPR, returnByValue: true });
        const fg = !!(r && r.result && r.result.value);
        t.foreground = fg;
        if (fg) t.lastForegroundAt = now;
      } catch {}
    }
    if (!ac.idleMinutes || ac.idleMinutes <= 0) return;
    if (isPaused(ac, now)) return;
    const pages = [...targets.entries()];
    if (pages.length <= 1) return;
    const stale = pages
      .filter(([id, t]) => !ac.tabs[id] && !t.foreground
        && now - (t.lastForegroundAt || now) > ac.idleMinutes * 60000)
      .sort((a, b) => (a[1].lastForegroundAt || 0) - (b[1].lastForegroundAt || 0));
    let remaining = pages.length;
    for (const [id, t] of stale) {
      if (remaining <= 1) break;
      try {
        await fetch(`${cdpHttp}/json/close/${id}`);
        log("autoclose: closed", t.url || id);
        remaining--;
      } catch (e) {
        log("autoclose close failed:", e.message);
      }
    }
  }

  return {
    pruneTabs,
    start() {
      setInterval(() => {
        sweep().catch(() => {});
      }, SWEEP_MS);
    },
    registerRoutes(app) {
      app.get("/bb/autoclose", (c) => c.json(view()));

      app.post("/bb/autoclose", async (c) => {
        let body;
        try {
          body = await c.req.json();
        } catch {
          return c.json({ error: "JSON body required" }, 400);
        }
        const ac = state.autoclose;
        if (typeof body.idleMinutes === "number" && body.idleMinutes >= 0)
          ac.idleMinutes = body.idleMinutes;
        if (body.resume === true) {
          ac.paused = false;
          ac.pausedUntil = 0;
        } else if (typeof body.pauseMinutes === "number" && body.pauseMinutes > 0) {
          ac.paused = false;
          ac.pausedUntil = Date.now() + body.pauseMinutes * 60000;
        } else if (body.paused === true) {
          ac.paused = true;
          ac.pausedUntil = 0;
        } else if (body.paused === false) {
          ac.paused = false;
          ac.pausedUntil = 0;
        }
        state.save();
        log("autoclose updated:", JSON.stringify(state.autoclose));
        return c.json(view());
      });

      // per-tab exclusion: an excluded tab is never closed by autoclose,
      // regardless of the global rule. The global rule itself stays in effect.
      app.get("/bb/autoclose/tabs", (c) => c.json({
        tabs: Object.keys(state.autoclose.tabs).map((id) => {
          const t = targets.get(id);
          return { id, neverClose: true, url: t ? t.url || "" : "", title: t ? t.title || "" : "" };
        }),
      }));

      app.post("/bb/autoclose/tabs/:id", async (c) => {
        const id = c.req.param("id");
        const body = await c.req.json().catch(() => ({}));
        if (body && body.neverClose === false) delete state.autoclose.tabs[id];
        else state.autoclose.tabs[id] = true;
        state.save();
        log("autoclose tab exclusion:", id, !!state.autoclose.tabs[id]);
        return c.json({ id, neverClose: !!state.autoclose.tabs[id] });
      });

      app.delete("/bb/autoclose/tabs/:id", (c) => {
        const id = c.req.param("id");
        if (!(id in state.autoclose.tabs)) return c.json({ error: "not found" }, 404);
        delete state.autoclose.tabs[id];
        state.save();
        log("autoclose tab exclusion removed:", id);
        return c.body(null, 204);
      });
    },
  };
}
