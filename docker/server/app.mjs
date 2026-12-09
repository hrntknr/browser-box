import { execFile } from "node:child_process";
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { WEB_ROOT } from "./config.mjs";

// A feature is any object with registerRoutes(app); createApp calls it
// for each feature in order and adds the viewer surface around them.
export function createApp({ emulation, features }) {
  const app = new Hono();

  app.get("/bb/pointer", (c) => new Promise((resolve) => {
    // Xvnc sends the cursor shape only after pointer motion in the viewer's own session
    execFile("xdotool", ["getmouselocation"],
      { env: { ...process.env, DISPLAY: process.env.DISPLAY || ":99" } },
      (err, stdout) => {
        const m = err ? null : /x:(\d+) y:(\d+)/.exec(stdout);
        resolve(m ? c.json({ x: +m[1], y: +m[2] }) : c.body(null, 502));
      });
  }));

  app.get("/bb/mode", (c) => c.text(emulation.mode + "\n"));

  app.post("/bb/mode", async (c) => {
    emulation.setMode((await c.req.text()).trim() === "touch" ? "touch" : "cursor");
    return c.body(null, 204);
  });

  for (const feature of features) feature.registerRoutes?.(app);

  // iOS Safari reuses a cached rfb.js module without revalidating; a stale one must not survive a deploy
  const noStore = (_path, c) => c.header("Cache-Control", "no-store");
  app.use(serveStatic({ root: WEB_ROOT, onFound: noStore }));

  return app;
}
