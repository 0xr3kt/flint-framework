# DevSync MCP Service

DevSync exposes a persistent MCP server over the official **Streamable HTTP**
transport. MCP clients connect to a URL; they do not spawn DevSync as a child
process.

## Architecture

```text
Codex / Claude / Cursor
        |
        | Streamable HTTP + bearer authentication
        v
http://127.0.0.1:7392/mcp
        |
        +-- isolated MCP session per client
        +-- DevSync code-intelligence tools
        +-- local DevSync daemon and index
```

For a remote deployment, terminate TLS at a reverse proxy and bind DevSync to a
private interface. Never expose an unencrypted MCP endpoint to the internet.

## Start

Use Node.js 22 LTS.

```bash
npm install -g devsync
cd /path/to/your/repository
devsync init
devsync mcp
```

`devsync init` generates a 256-bit MCP bearer token at:

```text
~/.devsync/mcp-token
```

The token file is created with `0600` permissions. `devsync mcp` reuses that
token and listens on `127.0.0.1:7392` by default.

Verify service health:

```bash
curl http://127.0.0.1:7392/healthz
```

## Codex

Make the token available to Codex, then register the URL:

```bash
export DEVSYNC_MCP_TOKEN="$(cat ~/.devsync/mcp-token)"
codex mcp add devsync \
  --url http://127.0.0.1:7392/mcp \
  --bearer-token-env-var DEVSYNC_MCP_TOKEN
```

Restart Codex after adding the server. DevSync tools then appear as native MCP
calls such as `devsync.search`, `devsync.impact`, and `devsync.trace`.

## Other MCP Clients

Clients that support Streamable HTTP generally accept this shape:

```json
{
  "mcpServers": {
    "devsync": {
      "type": "http",
      "url": "http://127.0.0.1:7392/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_DEVSYNC_MCP_TOKEN"
      }
    }
  }
}
```

Keep the client configuration private because it contains a bearer credential.

## Production Deployment

Bind to a private interface and explicitly configure accepted hostnames:

```bash
export DEVSYNC_MCP_TOKEN="$(openssl rand -hex 32)"
export DEVSYNC_MCP_HOST=0.0.0.0
export DEVSYNC_MCP_PORT=7392
export DEVSYNC_MCP_ALLOWED_HOSTS=mcp.internal.example.com
export DEVSYNC_MCP_ALLOWED_ORIGINS=https://admin.example.com

devsync mcp
```

Place an HTTPS reverse proxy or private service mesh in front:

```text
MCP client
   |
   | HTTPS
   v
Reverse proxy / load balancer
   |
   | private network
   v
DevSync :7392
```

The service provides:

- Streamable HTTP session lifecycle (`POST`, `GET`, and `DELETE /mcp`)
- bearer-token authentication with timing-safe comparison
- Host header and optional Origin validation
- per-client request limiting
- bounded active sessions
- idle-session expiration
- graceful shutdown
- minimal unauthenticated `/healthz`
- no response caching and hardened response headers

For an internet-facing multi-user SaaS deployment, replace the static
self-hosted bearer token with an OAuth 2.1/OIDC verifier and store each tenant's
index in isolated server-side storage.

## CLI Options

```bash
devsync mcp \
  --host 127.0.0.1 \
  --port 7392 \
  --allowed-hosts localhost,127.0.0.1 \
  --allowed-origins https://example.com
```

Environment equivalents:

```text
DEVSYNC_MCP_TOKEN
DEVSYNC_MCP_HOST
DEVSYNC_MCP_PORT
DEVSYNC_MCP_ALLOWED_HOSTS
DEVSYNC_MCP_ALLOWED_ORIGINS
```

## Troubleshooting

Check health:

```bash
curl http://127.0.0.1:7392/healthz
```

Check the persistent user service on Linux:

```bash
systemctl --user status devsync-mcp
journalctl --user -u devsync-mcp -f
```

Confirm Codex registration:

```bash
codex mcp list
```

An HTTP `401` means the client token does not match
`~/.devsync/mcp-token`. An HTTP `404` with an MCP session error means the
client must initialize a new session.
