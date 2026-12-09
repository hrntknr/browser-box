export function createEmulation({ targets, log }) {
  let mode = "cursor";
  const applied = new WeakMap();

  async function applyTo(target, on) {
    if (!target.cdp || applied.get(target) === on) return;
    // setTouchEmulationEnabled alone does not translate input;
    // setEmitTouchEventsForMouse is what turns the mouse events arriving
    // over VNC into touch events (verified on Chrome 158)
    if (on) {
      await target.cdp.send("Emulation.setTouchEmulationEnabled", {
        enabled: true,
        maxTouchPoints: 1,
      });
      await target.cdp.send("Emulation.setEmitTouchEventsForMouse", {
        enabled: true,
        configuration: "mobile",
      });
    } else {
      await target.cdp.send("Emulation.setEmitTouchEventsForMouse", {
        enabled: false,
      });
      await target.cdp.send("Emulation.setTouchEmulationEnabled", {
        enabled: false,
      });
    }
    applied.set(target, on);
  }

  async function applyToAll() {
    const on = mode === "touch";
    for (const target of targets.values()) {
      try {
        await applyTo(target, on);
      } catch (e) {
        log("apply failed:", e.message);
      }
    }
  }

  return {
    get mode() {
      return mode;
    },
    setMode(next) {
      if (next === mode) return;
      mode = next;
      log("mode ->", mode);
      applyToAll().catch(() => {});
    },
    async attach(target) {
      await applyTo(target, mode === "touch");
    },
    event(target, method) {
      if (method !== "Page.frameNavigated") return;
      // emulation does not reliably survive a navigation; re-apply on each one
      applied.delete(target);
      applyTo(target, mode === "touch").catch(() => {});
    },
  };
}
