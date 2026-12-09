import { connectCDP } from "./cdp.mjs";

const POLL_MS = 1500;

// A target hook is any feature object with optional methods:
//   attach(target)            after the target's CDP session is up
//   detach(target)            when the target's session closes
//   event(target, method, params)  for every CDP event on the session
export function createTargetWatcher({ targets, cdpHttp, hooks, onPoll, log }) {
  async function watchTarget(info) {
    const target = {
      id: info.id,
      cdp: null,
      url: info.url || "",
      title: info.title || "",
      foreground: false,
      lastForegroundAt: Date.now(),
    };
    targets.set(target.id, target);
    const cdp = await connectCDP(info.webSocketDebuggerUrl);
    target.cdp = cdp;
    cdp.onEvent = (m) => {
      for (const hook of hooks) hook.event?.(target, m.method, m.params);
    };
    cdp.ws.addEventListener("close", () => {
      for (const hook of hooks) hook.detach?.(target);
      if (targets.get(target.id) === target) targets.delete(target.id);
    });
    await cdp.send("Page.enable");
    for (const hook of hooks) await hook.attach?.(target);
  }

  async function poll() {
    let list;
    try {
      const res = await fetch(cdpHttp + "/json/list");
      if (!res.ok) return;
      list = await res.json();
    } catch {
      return;
    }
    const pages = list.filter(
      (t) => t.type === "page" && t.webSocketDebuggerUrl,
    );
    const seen = new Set(pages.map((t) => t.id));
    for (const [id, target] of targets) {
      if (!seen.has(id)) {
        try {
          target.cdp?.ws.close();
        } catch {}
        targets.delete(id);
      }
    }
    for (const info of pages) {
      const target = targets.get(info.id);
      if (target) {
        target.url = info.url || "";
        target.title = info.title || "";
      } else {
        try {
          await watchTarget(info);
        } catch (e) {
          log("watch failed:", e.message);
          targets.delete(info.id);
        }
      }
    }
    onPoll?.();
  }

  return {
    start() {
      setInterval(() => {
        poll().catch(() => {});
      }, POLL_MS);
      poll().catch(() => {});
    },
  };
}
