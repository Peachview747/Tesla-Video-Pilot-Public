# Pi Control connector

A remote MCP server so the owner's Claude app (claude.ai, phone, voice) can
check this Pi and hand jobs to Claude Code on it. Added in the Claude app as a
custom connector with the URL `https://<public host>/mcp`.

Jobs run without asking, except for actions that could cause real damage,
which are held for the owner's approval. A few things are never allowed.

## Pieces

| Where | What |
|---|---|
| `server.mjs` | MCP server (Streamable HTTP, JSON replies) plus its own OAuth 2.1 authorization server, as user `pi-mcp` on 127.0.0.1:5030. It can start, read and cancel tasks and read approvals. It cannot approve anything. |
| `broker.mjs` | The Pi guard, running as root. It starts each job with `systemd-run` (`pi-mcp-jobs.slice`, time limit, 3 GB memory, no new privileges), answers the job's guard hook, runs the job's `sudo`/`systemctl`/`gh`/network-`git` commands after checking them, makes undo copies, and keeps the approvals. Sockets live in `/run/pi-mcp/`. |
| `policy.mjs` | The decisions: allow, gate (needs approval) or block. They are based on facts: the real target path, its area, whether it is git-tracked and committed, empty, or small enough for an undo copy. |
| `run-job` | Starts Claude Code in a bubblewrap sandbox with its own network namespace (details below). |
| `guard.mjs` | The PreToolUse hook. It asks the broker and fails closed. |
| `shims/`, `shim.mjs` | `sudo`, `systemctl` (also `reboot` and friends), `gh` and network `git` inside the sandbox. They hand the command to the broker. |
| `netfwd.mjs` | Gives the sandbox internet: 127.0.0.1:3128 goes to the broker's proxy, which connects only to public addresses. |
| `approvals.html` | The owner's Approvals page. The broker serves it; Caddy lets it through only for a trusted browser (Video Pilot's `/api/owner-check`), and the data calls also need the PIN. Approving needs the approval code. |
| `pi-mcp`, `admin.mjs`, `adminsock.mjs` | The admin command (`/usr/local/sbin/pi-mcp`). |
| `install.sh` | Installs or updates everything. On the protected (overlay) OS it writes system files to the live layer and the read-only lower root. |

## The job sandbox

The whole home folder is hidden except:
- the app repos, `~/pi-tasks`, `~/.cache` and `~/.npm` (writable);
- the Claude binary, the memory notes, `.gitconfig`, `.bashrc`/`.profile` and the backup repo (read-only).

Also:
- Secrets, `/srv/pi-data`, the system bus and the desktop session bus are hidden.
- The rest of the system is read-only.
- The job has its own PID and network namespaces. It cannot see the Pi's services, the X display, or the home network. Its only way out is the broker's internet proxy.
- `.git/hooks` and `.git/config` in the repos are read-only, because they run code outside the sandbox.
- The job token reaches Claude Code through a pipe on file descriptor 3, not through the environment.

## Tiers (policy.mjs; see test/policy-test.mjs for examples)

- **Allow**:
  - Editing, testing, committing and pushing the app repos.
  - Deploying Video Pilot and restarting the apps.
  - Deleting temp, cache, build, empty or committed files.
  - Installing app dependencies.
  - Changing configs outside the repos, after an automatic undo copy (up to 20 MB) in `/srv/pi-data/pi-mcp-undo`, kept 30 days.
- **Gate**:
  - Losing data that is not in git or the backup: videos, chats, large or uncommitted files.
  - Anything that could lock the owner out: SSH, network, Caddy/DuckDNS, PIN and trusted browsers, accounts, sudo rules, Remote Control, login scripts.
  - Boot and read-only protection, and reboots.
  - Code that runs with admin rights: AI Room, which runs as a user with full sudo; system programs; root scripts.
  - Removing packages.
  - Outside accounts: GitHub settings and API writes, force pushes, cloud CLIs.
- **Block**:
  - This connector, including its code, state, token, units and the approval system.
  - Backups, including the backup repo, its job and releases, and the undo copies.
  - Reading secrets.
  - A block is final, even if an approval exists.

## Approvals

When an action is gated, it is not run. The broker records it, bundling one open request per task. The job ends as "waiting for approval #N". After the owner approves, the MCP server resumes the same Claude Code session, which reruns the same command.

An approval:
- covers only those exact commands or diffs (hashed);
- belongs to its task and is used once;
- must be used within 15 minutes;
- must match the request as the owner saw it.

Unanswered requests expire after 15 minutes.

The owner answers:
- on the portal's Approvals page (trusted browser, PIN, approval code; the code is set or reset on that page with the Pi Control owner passphrase); or
- on the Pi with `sudo pi-mcp approve N` or `sudo pi-mcp deny N`.

AI Room's spoken alerts announce new requests on any open portal page.

## Admin

```
sudo pi-mcp status / approvals / approve N / deny N
sudo pi-mcp set-approval-code      # digits asked on the Approvals page
sudo pi-mcp unlock-approvals       # after 5 wrong codes
sudo pi-mcp set-timeout M          # task time limit, 1-60 minutes (default 20)
sudo pi-mcp off                    # EMERGENCY: stop everything, cut all connections, stay off across reboots
sudo pi-mcp on / revoke / set-passphrase / set-claude-token / test-claude-token / unlock / logs
```

Logs:
- `/opt/pi-mcp/state/logs/` for requests and jobs;
- `/opt/pi-mcp/broker/logs/broker.log` for every check, command, approval, denial, expiry and undo copy;
- `/opt/pi-mcp/broker/alsodid.jsonl` for the "also did" list.

All are rotated at 2 MB, keeping 5 old files.

## Tests (on the Pi, as root)

```
sudo node test/policy-test.mjs      # where the approval line sits
sudo node test/approvals-test.mjs   # held / approve / single use / changed command / deny / forged approvals / code
PI_MCP_TEST_PASS=... node test/flow.mjs <base-url>   # OAuth + MCP end to end
```

## Known limits

- **Deployed code still runs outside the sandbox.** Deploying Video Pilot is allowed and runs as the `video-pilot` user. Deploying AI Room needs approval, because it runs as a user with full sudo.
- **Inline scripts bypass the hook's checks.** Code a job writes and runs itself (python, node) is not checked by the hook, but it is still confined by the sandbox: it can only change the repos and `~/pi-tasks`.
