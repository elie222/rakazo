# Sandbox hosts

Run bots' computers on other machines. Each machine runs a small **sandbox host** stack; the
control plane (the API and worker) registers it, places chosen bots on it, and governs what each of
those computers may reach on the network.

Nothing changes until you register a host and place a bot on it. Bots you do not place keep their
computer exactly as configured today.

## What a sandbox host is

A sandbox host runs two containers from `infra/compose/docker-compose.sandbox-host.yml`:

- **supervisor**: the same sandbox supervisor the deployment already uses, listening on the host's
  private address (for example its tailnet address) with its own token.
- **egress-gate**: an idle container with `NET_ADMIN` that the supervisor uses to apply firewall
  rules on the host. The supervisor needs no root and no capabilities of its own.

The host holds only its supervisor token and the computer image. It has no database access, no
deployment keys and no model credentials. Homes live in a Docker volume per bot, on the host. A
volume outlives its machine, which is replaced on updates and recovery; moving a bot to another
host leaves its home on the old one until you remove it (`docker volume rm rakazo-home-…`).

Each computer on a sandbox host starts with **no network access**: no internet, no LAN, no host
ports, no other computers, no DNS. It reaches only destinations its control plane grants, for as
long as the grant lasts. The kernel ends a grant at its expiry even if the control plane is down.
A host's computers leave from that host's own address.

Keep port 7091 on a private network (a tailnet or a VPN). It must never face the internet.

## Stand up a host

The stack runs the `supervisor` and `egress-gate` images. Build them from a checkout of this
repository on a machine of the host's architecture, and copy them to the host if you built them
elsewhere:

```bash
docker build -t rakazo/supervisor:local -f infra/sandboxes/supervisor/Dockerfile .
docker build -t rakazo/egress-gate:local infra/sandboxes/egress-gate
docker save rakazo/supervisor:local rakazo/egress-gate:local | ssh host 'docker load'
```

Then, on the host:

```bash
mkdir -p ~/rakazo-sandbox-host && cd ~/rakazo-sandbox-host
# copy infra/compose/docker-compose.sandbox-host.yml here, then:
umask 077
cat > sandbox-host.env <<EOF
SANDBOX_HOST_ADDRESS=<the host's private address>
SANDBOX_SUPERVISOR_TOKEN=$(openssl rand -hex 32)
EOF
docker compose -f docker-compose.sandbox-host.yml --env-file sandbox-host.env up -d --no-build
```

Then register it with the control plane, passing the token on stdin so it never appears in a
process list or shell history:

```bash
ssh host 'grep ^SANDBOX_SUPERVISOR_TOKEN= ~/rakazo-sandbox-host/sandbox-host.env | cut -d= -f2-' \
  | docker compose exec -T api node dist/cli/admin.js cluster host add host-1 http://<address>:7091 --token-stdin
```

The token is stored encrypted, like other deployment secrets.

## Operate

All commands run with `docker compose exec api node dist/cli/admin.js`; add `--json` for
machine-readable output.

| Command                                                      | Does                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------------- |
| `cluster host add <name> <url> --token-stdin`                | Register a host                                                      |
| `cluster host list`                                          | Hosts, their health and computers                                    |
| `cluster host remove <name>`                                 | Unregister a host with no computers on it                            |
| `cluster place <bot> <host>`                                 | Give a bot its own computer on a host (moves it if placed elsewhere) |
| `cluster status [--live]`                                    | bot → host → computer → state → egress address                       |
| `cluster egress allow <bot> <ttl-seconds> <dest...> [--dns]` | Open destinations for a time                                         |
| `cluster egress revoke <bot> [grant-id]`                     | Close one grant, or all                                              |
| `cluster egress show <bot>`                                  | Grants on record and the rules the host enforces                     |
| `cluster egress probe <bot> <host:port>`                     | Can the computer connect there now?                                  |
| `cluster egress observe <bot> <echo-url>`                    | Record the computer's egress address as an echo service sees it      |
| `cluster events [after-seq] [--follow]`                      | The append-only cluster audit log                                    |
| `cluster apply <fleet.json>`                                 | Apply placements and baseline egress from a file                     |

A placed bot's computer starts, stops and is deleted like any other: from the app, or with
`computer delete`. Only shared bots can be placed: a private bot's chats each use the member's own
computer. A bot is not moved while it is working, while its computer is starting or stopping, or
while a person is using its computer.

A destination is an IPv4 address, a CIDR or a DNS name, with optional ports:
`10.0.0.5`, `10.0.0.0/24:443`, `api.example.com:443,8443`. Ports open TCP; a destination
without ports is open on every protocol. A name opens DNS to the computer's
resolvers (`SANDBOX_COMPUTER_DNS`, default `1.1.1.1,1.0.0.1`) for the grant's lifetime; its
addresses are resolved through those resolvers on the host and re-resolved every minute. A name
opens only public addresses: an answer pointing at a private, loopback or link-local address is
dropped, so reaching your own network takes an address destination. Grants last from 10 seconds
to 24 hours.

### Fleet file

```json
{
  "agents": [
    { "bot": "research", "host": "host-1", "egress": { "baseline": ["api.example.com:443"] } },
    { "bot": "builder", "spaceId": "<space id>", "host": "host-2" }
  ]
}
```

`bot` is a bot id, or a name that only one bot has (narrow it with `spaceId`). Baseline egress is
open whenever the computer runs: the worker renews it before it expires. Applying the same file
again changes nothing.

### Egress an agent asks for

A placed bot can ask for egress itself with its `request_egress` tool. The request always waits for
a person's approval in the chat; nothing opens until they allow it. The grant is recorded against
the run and closes when that run ends or its time is up, whichever is first.

### When a host goes down

The worker checks each host every 30 seconds. A host that stops answering is marked `unavailable`,
and so are its computers; starting them is refused while it is down. Other hosts are unaffected.
When it answers again it is marked healthy and every live grant is sent to it again.

## Audit log

`cluster_events` records each host registration and health change, placement, computer start, stop
and deletion, and every grant, revocation, expiry and refusal, with the host, bot, computer, actor,
run and destinations. Rows cannot be changed, and the app's database login cannot delete them. Follow it with
`cluster events --follow`, or read it from Postgres; new rows also `NOTIFY cluster_events`.

A [Space transfer](./self-host-space-transfer.md) leaves hosts, grants and this log behind: place
moved bots again on the destination's hosts.
