import { serve } from "@hono/node-server";
import { createApp } from "./app.mjs";
import { createAutoclose } from "./autoclose.mjs";
import {
  CDP_HTTP,
  HTTP_HOST,
  HTTP_PORT,
  STATE_FILE,
  WEBSOCKIFY_PORT,
} from "./config.mjs";
import { createEmulation } from "./emulation.mjs";
import { createEventWatcher } from "./events.mjs";
import { log } from "./log.mjs";
import { createPasskey } from "./passkey.mjs";
import { createRelay } from "./relay.mjs";
import { createState } from "./state.mjs";
import { createTargetWatcher } from "./targets.mjs";
import { createUserscripts } from "./userscripts.mjs";

const state = createState({ file: STATE_FILE, log });
const targets = new Map();

const emulation = createEmulation({ targets, log });
const userscripts = createUserscripts({ state, targets, log });
const autoclose = createAutoclose({ state, targets, cdpHttp: CDP_HTTP, log });
const events = createEventWatcher({ state, cdpHttp: CDP_HTTP, log });
const passkey = createPasskey({ targets, log });

const app = createApp({
  emulation,
  features: [userscripts, autoclose, events, passkey],
});

const server = serve(
  { fetch: app.fetch, hostname: HTTP_HOST, port: HTTP_PORT },
  () => log(`http on ${HTTP_HOST}:${HTTP_PORT}, ws proxy -> 127.0.0.1:${WEBSOCKIFY_PORT}`),
);

createRelay({ websockifyPort: WEBSOCKIFY_PORT, log }).attach(server);

createTargetWatcher({
  targets,
  cdpHttp: CDP_HTTP,
  hooks: [userscripts, passkey, emulation],
  onPoll: () => autoclose.pruneTabs(),
  log,
}).start();

autoclose.start();

process.on("uncaughtException", (e) => log("uncaught:", e.message));
process.on("unhandledRejection", (e) => log("unhandled:", String(e)));
