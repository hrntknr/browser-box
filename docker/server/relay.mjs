import { execFile } from "node:child_process";
import net from "node:net";

const IDLE_WIDTH = 1920;
const IDLE_HEIGHT = 1080;
const IDLE_GRACE_MS = 5000;

// Relays the viewer's WebSocket to websockify. While nobody is watching
// the desktop size is pinned back to the idle size, because a viewer may
// leave it at whatever size its own screen requested.
export function createRelay({ websockifyPort, log }) {
  let viewers = 0;
  let idleTimer = 0;

  function restoreDesktopSize() {
    if (viewers > 0) return;
    const env = { ...process.env, DISPLAY: process.env.DISPLAY || ":99" };
    const mode = `BB${IDLE_WIDTH}x${IDLE_HEIGHT}`;
    // creating the mode again on later runs just fails and is ignored
    const modeline = ["173.00", "1920", "2048", "2248", "2576",
                      "1080", "1083", "1088", "1120"];
    execFile("xrandr", ["--newmode", mode, ...modeline], { env }, () => {
      execFile("xrandr", ["--addmode", "VNC-0", mode], { env }, () => {
        execFile("xrandr", ["--output", "VNC-0", "--mode", mode], { env },
          (err) => log(err ? "idle restore failed: " + err.message
                           : `idle restore -> ${IDLE_WIDTH}x${IDLE_HEIGHT}`));
      });
    });
  }

  function viewerGone() {
    if (viewers > 0) viewers--;
    if (viewers === 0) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(restoreDesktopSize, IDLE_GRACE_MS);
    }
  }

  return {
    attach(server) {
      server.on("upgrade", (req, socket, head) => {
        viewers++;
        clearTimeout(idleTimer);
        let gone = false;
        const down = () => { if (!gone) { gone = true; viewerGone(); } };
        const up = net.connect(websockifyPort, "127.0.0.1", () => {
          const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
          for (let i = 0; i < req.rawHeaders.length; i += 2)
            lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
          up.write(lines.join("\r\n") + "\r\n\r\n");
          if (head && head.length) up.write(head);
          up.pipe(socket);
          socket.pipe(up);
        });
        up.on("error", () => { socket.destroy(); down(); });
        socket.on("error", () => { up.destroy(); down(); });
        up.on("close", down);
        socket.on("close", down);
      });
    },
  };
}
