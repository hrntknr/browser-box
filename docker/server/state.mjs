import fs from "node:fs";
import path from "node:path";

export function createState({ file, log }) {
  const state = {
    scripts: [],
    autoclose: { idleMinutes: 360, paused: false, pausedUntil: 0, tabs: {} },
    subscriptions: [],
    save() {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
        fs.renameSync(tmp, file);
      } catch (e) {
        log("state save failed:", e.message);
      }
    },
  };
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(saved.scripts)) state.scripts = saved.scripts;
    if (saved.autoclose) Object.assign(state.autoclose, saved.autoclose);
    if (Array.isArray(saved.subscriptions))
      state.subscriptions = saved.subscriptions;
    log(`state loaded: ${state.scripts.length} userscript(s)`);
  } catch {}
  if (!state.autoclose.tabs || typeof state.autoclose.tabs !== "object")
    state.autoclose.tabs = {};
  return state;
}
