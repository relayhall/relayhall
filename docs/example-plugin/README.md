# Example plugin: `example-plugin`

The reference plugin for the [plugin host contract v1](../contracts/plugin-host-v1.md)
(`schema_version: "rh.plugin/1"`). It keeps short notes per Account and does
nothing else, so every line of it is about the contract. It replaces the
earlier legacy-manifest example; a legacy manifest still loads, but gets no
v1 assertion, bridge or host settings.

It uses Node built-ins only: no `npm install`, no dependencies to audit.

```
example-plugin/
├── plugin.json     # rh.plugin/1 manifest
├── server.js       # the plugin: assertion check, per-Account notes, settings read
├── Dockerfile      # non-root image, data under /data
└── package.json
```

## What it shows

| Contract rule | Where the example follows it |
|---|---|
| The core signs `X-RelayHall-Assertion` (HS256, issuer `relayhall`, audience = the plugin, 60 s) and drops any client copy | `verifyAssertion` refuses every request except `/health` without a valid one (`401 ASSERTION_REQUIRED`) |
| No board credential goes upstream | the plugin never reads `Authorization`, cookies or API keys, and holds no board credential of its own |
| Upstream MUST scope stored data by `sub` | notes are stored and read under the assertion's `sub`; an owner field in a request body is ignored |
| Upstream MUST check `capability` | `POST /notes` needs `generate`; a `view` assertion is refused (`403 CAPABILITY_REQUIRED`) |
| Writes declare a non-view capability | `api.allow` gives `POST /notes` the capability `generate`; reads fall under `view` |
| The deployment view default never writes | every active Account can read through `access.default: ["view"]`; only an Account whose `accounts` entry names `generate` can add a note |
| Host-stored settings | `ui.settings_schema` declares `greeting` (each person may override) and `note-limit` (`deliver: "backend"`, never sent to the browser) |
| The backend effective read | `GET /notes` reads the Account's effective settings with `GET /plugin-host/example-plugin/settings/effective` and the assertion it received; without `RELAYHALL_CORE_URL` it uses the schema defaults |
| The bridge | the page sends `relayhall-plugin-ready` and accepts `relayhall-plugin-data` only from its parent at the board's origin |
| Removal keeps data | notes live in `DATA_DIR/notes.json` on the plugin's own volume; removing or disabling the installation removes routes and navigation only |

The proof is `backend/src/__tests__/pluginExampleLive.test.ts`: it loads this
`plugin.json`, runs this `server.js` and drives it through the core's real
routers over a disposable PostgreSQL. `scripts/plugin-example-mutations.py`
withdraws each guard in turn and shows the suite goes red.

## Install

1. Build the image from this directory (`docker build -t example-plugin .`) and
   run it on the installation's private network under the container name
   `example-plugin` (the core reaches it at `http://example-plugin:3020`).
2. Generate one assertion key for this installation only (at least 32 bytes,
   for example `openssl rand -hex 32`) and give the SAME value to the backend
   and to the plugin container as `EXAMPLE_PLUGIN_ASSERTION_KEY`. Two
   installations that share a key variable or a key value are both refused.
3. Optionally set `RELAYHALL_CORE_URL` in the plugin container to the backend's
   internal origin (for example `http://relayhall-backend:3001`) so the plugin
   can read host settings.
4. Add the installation to `relayhall.plugins.json` and restart the backend:

```json
{
  "plugins": [
    {
      "name": "example-plugin",
      "source": "./plugins/example-plugin",
      "enabled": true,
      "access": {
        "default": ["view"],
        "accounts": { "<Account UUID>": ["view", "generate"] },
        "assertion_key_env": "EXAMPLE_PLUGIN_ASSERTION_KEY"
      }
    }
  ]
}
```

`source` is the directory holding this `plugin.json` as the backend sees it.
Every active Account can then read its own notes; the Account named under
`accounts` can also add them. Administrators can make the plugin required,
available on request or disabled in the dashboard (Settings, Plugin
administration) without a restart.

## Container hardening (installer guidance)

The host contract states that installed plugin code is trusted and that the
core is **not** a sandbox for hostile code: the core does not start, stop or
confine plugin containers, and it controls nothing about their network,
filesystem or database reach. What the core guarantees is listed in the
contract (no board credential upstream, a signed per-plugin assertion,
per-Account capability checks, availability, removal keeping data). The
settings below are what an installer should do on top of that; they are
guidance for your compose file, not a promise the core enforces.

```yaml
services:
  example-plugin:
    image: example-plugin
    container_name: example-plugin
    user: "1002:1002"
    read_only: true
    tmpfs:
      - /tmp
    volumes:
      - example-plugin-data:/data
    environment:
      EXAMPLE_PLUGIN_ASSERTION_KEY: ${EXAMPLE_PLUGIN_ASSERTION_KEY}
      RELAYHALL_CORE_URL: http://relayhall-backend:3001
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    pids_limit: 128
    mem_limit: 256m
    networks:
      - plugins
    # No `ports:` entry: the plugin is reached only through the core's proxy.

networks:
  plugins:
    internal: true   # no route out of the installation

volumes:
  example-plugin-data:
```

- **Network.** Put the plugin on a network shared only with the backend, mark
  it `internal` so the plugin has no outbound route, and publish no port. If a
  plugin must be reachable from elsewhere, enforce the assertion on that
  ingress too.
- **No database or board credentials.** Do not give a plugin the core's
  `DB_*` variables, `JWT_SECRET`, an API key or any `rh_` credential. The
  example needs none; a plugin that reports into the board uses its own
  Connector credential with only the scopes it needs.
- **Filesystem.** Run the root filesystem read-only, keep writable state on
  one named volume, and run as a non-root user.
- **Privileges.** Drop every Linux capability, forbid privilege escalation and
  bound processes and memory.
- **Keys.** One assertion key per installation, never reused across plugins or
  environments, kept out of images and out of the repository.
- **Review.** Only install code you have reviewed: a same-origin plugin page
  runs with the signed-in person's board authority in their browser.

## Run it standalone

```bash
EXAMPLE_PLUGIN_ASSERTION_KEY=<at least 32 bytes> PORT=3020 node server.js
curl http://localhost:3020/health    # {"status":"ok",...}
curl http://localhost:3020/notes     # 401: every other path needs the core's assertion
```

See the [plugin development guide](../plugin-development.md) for the manifest
reference.
