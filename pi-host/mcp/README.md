# Pi Control connector

A remote MCP server so the owner's Claude app (claude.ai, phone, voice) can
check this Pi and hand jobs to Claude Code on it. Added in the Claude app as a
custom connector with the URL `https://<public host>/mcp`.

## Pieces

| Where | What |
|---|---|
| `server.mjs` | MCP server (Streamable HTTP, plain JSON replies) plus its own OAuth 2.1 authorization server. No dependencies. Listens on 127.0.0.1:5030 only. |
| `pi-mcp.service` | System unit, runs as the `pi-mcp` user. Stays off while `/opt/pi-mcp/state/OFF` exists. |
| `run-job`, `cancel-job`, `user-status` | Root-owned helpers the service may run as `peachview` (see `sudoers.pi-mcp`), and nothing else. |
| `job-settings.json`, `guard.mjs`, `job-prompt.md` | What a Claude Code job may do: an allowlist in `dontAsk` mode (anything else is refused), a PreToolUse hook that blocks protected areas, and the job's instructions. |
| `pi-mcp`, `admin.mjs` | Admin command, installed as `/usr/local/sbin/pi-mcp`. |
| `install.sh` | Installs or updates everything. On the protected (overlay) OS it writes system files to both the live layer and the read-only lower root. |
| `../public/Caddyfile.template` | Routes `/mcp`, `/oauth/*` and the two `/.well-known/oauth-*` documents to 127.0.0.1:5030, skipping the trusted-browser gate. |

Installed layout: `/opt/pi-mcp/app` and `/opt/pi-mcp/bin` (root), `/opt/pi-mcp/state`
(`pi-mcp`, 0700: passphrase hash, OAuth clients and hashed tokens, task
history, logs), `/opt/pi-mcp/secrets/claude-token` (`peachview`, 0600). Jobs run in
`~/pi-tasks` (sessions in `~/.claude/projects/-home-peachview-pi-tasks`).

## Security model

- OAuth 2.1 with PKCE (S256 only), dynamic client registration limited to
  Claude's callback `https://claude.ai/api/mcp/auth_callback`, codes valid for 2
  minutes and single use, access tokens for 1 hour, rotating refresh tokens for
  90 days. Tokens are stored as SHA-256 hashes and bound to the `/mcp` resource.
- The consent page asks for the owner passphrase (scrypt hash). Five wrong
  tries lock sign-in until `sudo pi-mcp unlock`.
- `/mcp`, `/oauth/token`, `/oauth/register` and `/oauth/revoke` only accept
  Anthropic's published outbound ranges (`PI_MCP_IP_ALLOW`, default
  `160.79.104.0/21,153.61.208.0/20`). The consent page is open, since it is the
  owner's own browser.
- Rate limits per client address: `/mcp` 120/min, token and registration
  30/min, consent posts 10/min, metadata 60/min, 600/min overall.
- Every request is logged (time, IP, path, status, auth result, tool) to
  `/opt/pi-mcp/state/logs/access.log`, rotated at 2 MB, keeping 5 old files. No
  tokens, passphrases or query strings are logged. Task output is filtered for
  anything credential-shaped before it is returned.
- Jobs use the long-lived `claude setup-token` token (1 year), never the
  interactive login.

## Admin

```
sudo pi-mcp status            # service, connections, recent requests
sudo pi-mcp off               # EMERGENCY: stop, cut all connections, stay off across reboots
sudo pi-mcp on                # back on (then reconnect in the Claude app)
sudo pi-mcp revoke            # cut all connections, keep running
sudo pi-mcp set-passphrase    # owner passphrase for the consent page
sudo pi-mcp set-claude-token  # paste the token from `claude setup-token`
sudo pi-mcp unlock            # after 5 wrong passphrases
sudo pi-mcp logs 50
```

## Tests

```
node test/guard-test.mjs                                  # guardrail cases
PI_MCP_TEST_PASS=... node test/flow.mjs <base-url> [--run "<request>"] [--busy-cancel]
```

`flow.mjs` walks the whole connector flow like Claude does. Against the public
address it needs the caller's IP in `PI_MCP_IP_ALLOW`.
