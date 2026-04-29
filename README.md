# thunderbird-work-buddy

[![Read-only v1](https://img.shields.io/badge/v1-read--only-orange.svg)](#what-it-exposes)
[![Localhost only](https://img.shields.io/badge/Privacy-localhost_only-green.svg)](#trust-and-security)
[![Thunderbird](https://img.shields.io/badge/Thunderbird-115%2B-0a84ff.svg)](https://www.thunderbird.net/)
[![License: MIT](https://img.shields.io/badge/License-MIT-grey.svg)](LICENSE)

> A companion Thunderbird extension for the [work-buddy](https://github.com/KadenMc/work-buddy)
> agent framework. **Does nothing on its own** — it exposes a narrow,
> authenticated, read-first HTTP bridge on `127.0.0.1` so work-buddy Python
> can feed email into its existing triage / review pipeline.

This is **not** an MCP server. The agent-facing surface lives inside work-buddy
(via its MCP gateway and capability registry); this extension is a thin local
adapter, modeled after the
[obsidian-work-buddy](https://github.com/KadenMc/obsidian-work-buddy)
companion plugin.

## Architecture

```
work-buddy agents
    │  MCP
    ▼
work-buddy Python (capabilities, triage, review, consent)
    │  HTTP  (Authorization: Bearer …) on 127.0.0.1:<dynamic_port>
    ▼
thunderbird-work-buddy (this extension)
    │  Mail API (MailServices, MimeMessage, MailUtils)
    ▼
Thunderbird
```

## What it exposes (v1)

A narrow REST surface — only **read** + **display in Thunderbird UI**:

| Method | Path                  | Purpose                                                |
|-------:|-----------------------|--------------------------------------------------------|
| GET    | `/health`             | Plugin liveness, version, allow-list size              |
| GET    | `/accounts`           | Visible accounts (allowed-only, plus identities)       |
| POST   | `/folders`            | List folders for an account or under a folder URI      |
| POST   | `/messages/recent`    | Recent messages (windowed by `days_back`)              |
| POST   | `/messages/search`    | Token search across subject / author / preview / recipients |
| POST   | `/messages/get`       | Read one message (body, headers, plain text only)      |
| POST   | `/messages/display`   | Open a message in Thunderbird's UI (3pane / tab / window) |

Routes that are **explicitly absent** in v1 — and asserted absent by tests:

- compose / reply / forward / send (no `compose` permission requested)
- delete / move / empty trash / empty junk
- create / update / reorder / delete filters
- contacts read / write
- calendar read / write
- raw RFC 2822 source dump
- attachment download to disk

These are intentional. The triage substrate inside work-buddy is read-first; v1
proves the loop. Mutations come later, gated by work-buddy consent.

## Trust and security

- **Localhost only.** The HTTP server binds `127.0.0.1` via Mozilla's
  `httpd.sys.mjs`. No external network access.
- **Per-startup bearer token.** A 256-bit token is generated each start and
  written to `<tmpdir>/thunderbird-work-buddy/connection.json` with mode `0600`.
  Constant-time comparison on every request.
- **Default-deny account access.** Empty allow-list = no accounts exposed.
  This intentionally differs from the upstream project's "empty = all".
- **Read-only Thunderbird permissions.** The manifest requests
  `accountsRead`, `messagesRead`, `accountsFolders` — and **not**
  `compose`, `messagesMove`, `addressBooks`.

## Connection file format

```json
{
  "plugin": "thunderbird-work-buddy",
  "version": "0.1.0",
  "port": 27127,
  "token": "<64 hex chars>",
  "pid": 12345,
  "profile_dir": "/path/to/thunderbird/profile"
}
```

`profile_dir` lets the Python client verify it's talking to the right profile
when the user has multiple Thunderbird profiles.

## Build, install, run

```bash
# Build the XPI (no node deps required — only stdlib)
node scripts/build-xpi.cjs

# Install into the local Thunderbird profile
node scripts/install.cjs

# Then in Thunderbird:
#  Add-ons Manager → cog → Install Add-on From File…
#  pick dist/thunderbird-work-buddy.xpi
#  open the add-on's options page
#  TICK the accounts you want exposed (default = none)
```

## Tests

The extension itself can only be exercised inside Thunderbird, but the *contract*
the Python client relies on is asserted by static tests:

```bash
node --test test/*.test.cjs
```

These check:

- the route table is exactly the v1 read-only set
- no mutating routes are present
- `manifest.json`'s `experiment_apis` matches `wb_bridge/schema.json`
- the manifest does not request compose / move / address-book permissions
- the connection-file shape is stable

## Development

After editing `extension/wb_bridge/api.js`:

1. Disable the add-on in Thunderbird's Add-ons Manager.
2. `node scripts/build-xpi.cjs && node scripts/install.cjs`
3. Re-enable the add-on. (Thunderbird's startup-cache invalidation in
   `onShutdown` does the right thing here.)

If `getServerInfo()` returns `running: false` after restart, check
*Tools → Developer → Error Console* for the `[work-buddy]` startup messages.

## License & acknowledgments

MIT — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

This project is a fork of [TKasperczyk/thunderbird-mcp](https://github.com/TKasperczyk/thunderbird-mcp).
The Experiment API plumbing, auth-token / connection-file pattern, and several
Mail-API helpers are adapted from upstream under the MIT license; the HTTP
surface (REST routes, narrow read-only contract, default-deny) is novel here.

`extension/httpd.sys.mjs` is the unmodified Mozilla
[httpd.js port](https://searchfox.org/mozilla-central/source/netwerk/test/httpserver/httpd.js)
(MPL-2.0).
