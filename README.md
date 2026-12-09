# browser-box

A resident Chrome in a container, driven over CDP and watched through a
noVNC viewer. `docker/server/` serves the viewer and a small HTTP API.

## Listeners

Caddy on 6088 is the only entrance. Everything else is an in-pod
upstream that only Caddy talks to:

| Port | What | Reach |
| --- | --- | --- |
| 6088 | Caddy entrance, split by path (see below) | The Service exposes only this port; reached directly or through sshmitm forwards |
| 6080 | the server (docker/server/): the viewer (noVNC static files, `GET /bb/pointer`, `GET/POST /bb/mode`) and the control API (`/bb/userscripts`, `/bb/autoclose`, `/bb/passkey`, `/bb/subscriptions`, `/bb/events`) on one listener | In-pod upstream for Caddy |
| 9223 | Chrome's own debugging port (CDP) | In-pod upstream for Caddy, loopback only |

The control API has no authentication of its own; it relies on only
being reachable from inside the cluster.

## Entrance (6088)

Caddy (`docker/Caddyfile`) splits one port three ways by path:

- CDP: `/json` and `/devtools` go to Chrome on 9223.
- Control API: `/bb/userscripts`, `/bb/autoclose`, `/bb/passkey`,
  `/bb/subscriptions`, `/bb/events` go to the server on 6080.
- Everything else goes to the viewer on 6080, including the
  WebSocket upgrade towards websockify.

A new control API route must also be added to the `@control`
matcher in the Caddyfile, or it falls through to the viewer route.
For CDP the Host header is passed through untouched: Chrome builds
the `webSocketDebuggerUrl` it returns from the request Host, so a
client coming through a forward to 127.0.0.1 gets a URL that points
back at its own forward.

Authentication is not enabled. The Caddyfile carries a commented-out
`forward_auth` block in the control API route showing where an auth
delegate would hook in later.

## Endpoints

### Viewer (6080)

- `GET /bb/pointer` — current pointer position in the desktop as
  `{"x": 0, "y": 0}`; 502 when the position cannot be read.
- `GET /bb/mode` — the input mode as plain text, `cursor` or `touch`.
- `POST /bb/mode` — body text `touch` enables touch emulation on every
  tab, anything else switches back to `cursor`. Returns 204.

### Userscripts

- `GET /bb/userscripts` — array of registered scripts:
  `{id, name, version, description, runAt, match, include, exclude, addedAt}`.
- `GET /bb/userscripts/:id` — the same summary plus the full `source`;
  404 when the id is unknown.
- `POST /bb/userscripts` — register a script, in any of three forms:
  - raw body: the userscript source as the request body;
  - JSON: `{"source": "..."}`;
  - `multipart/form-data`: every file part (any field name) is
    registered as one userscript, and several files can be uploaded in
    one request. The response is
    `{"results": [{"file": name, "ok": true, "status": 201, ...summary},
    {"file": name, "ok": false, "error": "..."}]}` with HTTP 200, or 400
    when no file could be registered (including a multipart body with
    no file part at all).
  - A single-script registration returns the summary with 201 when the
    script is new, 200 when the identical source was already
    registered. Registration is idempotent: the id is the first 12 hex
    characters of the sha256 of the source. An invalid script is a 400
    with `{"error": "..."}`.
- `DELETE /bb/userscripts/:id` — unregister and remove the script from
  every tab. Returns 204, 404 when the id is unknown.

Userscript semantics follow the usual userscript rules:

- A `// ==UserScript==` metadata block is required.
- `@match`, `@include` and `@exclude` decide where the script runs
  (`@include` also accepts a `/regex/` value). `@run-at` accepts
  `document-start`, `document-end` and `document-idle` (the default).
  `@noframes` restricts the script to the top frame. `@name`,
  `@version` and `@description` only feed the summary.
- `@require` URLs are fetched once at registration time and prepended
  to the script body.
- No `GM_*` APIs are provided.
- Scripts are injected with `Page.addScriptToEvaluateOnNewDocument`:
  a registered script takes effect from the next navigation, in tabs
  that are already open as well as in tabs opened later.
- Deleting a script stops it from running on future navigations, but
  whatever an already-executed copy changed in a loaded page stays
  until that page reloads.

### Passkey

On checkout the box installs the credential in a CDP virtual
authenticator on its own per-target CDP sessions, so a page driven
from any other session can use it; the driver never handles key
material or counters. The box watches `WebAuthn.credentialAsserted`
events on its sessions and writes the signature counter back through
the store as soon as it moves. Keys and store auth live in memory
only and are never written to the state file.

- `POST /bb/passkey/checkout` — start a lease. The body is
  `{"store": {"type", "ref", "auth"?}}`. The response is 201 with
  `{"leaseId", "credential", "expiresAt"}` (or `{"leases": [...]}`
  with one entry per credential when the store holds several).
  `credential` is metadata only - `{"id", "credentialId", "rpId",
  "userHandle"?, "signCount"}`; no response carries key material.
  A lease expires after 15 minutes; expiry removes the
  authenticator, as does a release. Two store types exist:
  - `ssm`: `ref` is `{"parameter", "region"}` and `auth` is a set of
    temporary AWS credentials (`{"accessKeyId", "secretAccessKey",
    "sessionToken"}`), passed explicitly to the SSM client; no
    ambient AWS credentials of the box are used. The parameter value
    is the credential JSON (a single credential, an array, or
    `{"credentials": [...]}`), in the auto-erp format with base64url
    values and the PKCS8 key.
  - `inline`: `ref` is the credential JSON itself, in the same
    shapes; no `auth`.

  Store inputs accept `id` in place of `credentialId`. Adding a
  store type is a matter of adding one module under
  `docker/stores/`.
- `POST /bb/passkey/checkout/:leaseId/release` — close a lease and
  remove its authenticator. Returns 204, or 404 when the lease is
  unknown. The counter does not depend on the release.
- `GET /bb/passkey` — the open leases as metadata only, never key
  material or store auth: `{"leases": [{"leaseId", "store",
  "rpId", "credentialId", "signCount", "authenticators",
  "checkedOutAt", "expiresAt", "expired"}]}`. `signCount` is the
  latest counter the box has observed.

### Autoclose

- `GET /bb/autoclose` — `{"idleMinutes", "paused", "pausedUntil",
  "tabs": [{"id", "url", "title", "foreground", "lastForegroundAt",
  "neverClose"}]}`.
- `POST /bb/autoclose` — JSON body; the fields combine:
  - `idleMinutes` (number, 0 or more): idle threshold in minutes.
    0 disables closing.
  - `pauseMinutes` (number): pause closing for that many minutes.
  - `paused: true` pauses indefinitely, `paused: false` resumes.
  - `resume: true` resumes.
  - The response is the same view as the GET.
- Per-tab exclusion — an excluded tab is never closed, regardless of
  the global rule (which otherwise always stays in effect):
  - `GET /bb/autoclose/tabs` — `{"tabs": [{"id", "neverClose", "url",
    "title"}]}`.
  - `POST /bb/autoclose/tabs/:id` — exclude the tab (`{"neverClose":
    false}` clears it again). Tab ids come from the GET view above.
  - `DELETE /bb/autoclose/tabs/:id` — clear the exclusion.
  - Exclusions persist in the state file; an exclusion for a tab that
    no longer exists is dropped automatically.

Every 15 seconds the server checks which tab is in front
(`document.visibilityState` / `document.hasFocus()`). A tab that has
not been in front for longer than `idleMinutes` — 360 minutes
(6 hours) by default — is closed, oldest first. The last remaining tab
is never closed. A timed pause expires on its own and closing resumes;
the pause state is persisted, so restarting the server does not
silently resume closing.

## State

The userscript registry and the autoclose settings persist in
`/data/profile/bb-state.json` on the profile volume (override the path
with the `BB_STATE_FILE` environment variable). Writes are atomic
(temp file + rename).

