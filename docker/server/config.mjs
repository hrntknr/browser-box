export const WEB_ROOT = "/usr/share/novnc";
export const HTTP_HOST = process.env.NOVNC_BIND || "127.0.0.1";
export const HTTP_PORT = 6080;
export const WEBSOCKIFY_PORT = 6081;
export const CDP_HTTP = "http://127.0.0.1:9223";
export const STATE_FILE =
  process.env.BB_STATE_FILE || "/data/profile/bb-state.json";
