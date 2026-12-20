# manamurah-mcp-server

Remote [Model Context Protocol](https://modelcontextprotocol.io) (MCP)
server for Malaysian PriceCatcher consumer price data. Deployed on
Cloudflare Workers. 15 strongly-typed tools for AI agents.

**Live endpoint:** `https://mcp.manamurah.com/mcp` (POST, JSON-RPC 2.0)

**Data source:** [data.gov.my](https://data.gov.my) PriceCatcher —
a few thousand premises and several hundred items each week across all 16
Malaysian states/territories, collected daily and published as weekly
averages. 100% public government data. MCP clients need no credentials; the
Worker sends its own upstream key to the site.

---

## Install

The server speaks streamable HTTP at `https://mcp.manamurah.com/mcp`.
Pick the block for your client:

### Claude (claude.ai, Claude Desktop, mobile)

**Customize → Connectors → + → Add custom connector**, name it
`manamurah`, URL `https://mcp.manamurah.com/mcp`, no authentication.
Claude connects from Anthropic's cloud, so the same connector then works
on claude.ai, in Claude Desktop and in the mobile apps. Ask *"harga
tembikai di Selangor?"* or *"what's the cheapest chicken in KL?"* and
Claude will chain `search_items` → `find_cheapest` automatically.

**Alternative (local config, Claude Desktop only):** add to `~/Library/Application Support/Claude/claude_desktop_config.json`
on macOS (or `%APPDATA%\Claude\claude_desktop_config.json` on Windows):

```json
{
  "mcpServers": {
    "manamurah": {
      "command": "npx",
      "args": ["mcp-remote", "https://mcp.manamurah.com/mcp"]
    }
  }
}
```

The local config file takes stdio servers, so the
[`mcp-remote`](https://www.npmjs.com/package/mcp-remote) shim is the
bridge. Restart the app and the 15 tools appear under the 🔌 icon.

### Claude Code (CLI)

One command, native streamable HTTP — no shim:

```bash
claude mcp add manamurah --transport http https://mcp.manamurah.com/mcp
```

Confirm with `claude mcp list`. Tools become available the next time
you start a Claude Code session. Add `--scope user` to make it
available across every project.

### Cursor

User-level (every project): create or edit `~/.cursor/mcp.json`.
Project-level: `<project-root>/.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "manamurah": {
      "url": "https://mcp.manamurah.com/mcp"
    }
  }
}
```

Cursor 0.46+ supports remote MCP via `url` directly. Reload the
window (`Cmd-Shift-P` → *Developer: Reload Window*) and the
`manamurah` row appears under Settings → MCP with all 15 tools
listed.

### Cline (VS Code extension)

Open Cline's sidebar → ⚙️ → **MCP Servers** → **Add Server** →
select **Remote** → paste `https://mcp.manamurah.com/mcp` → name it
`manamurah`. Cline writes the config to its VS Code global storage
itself; no JSON editing needed.

For headless setup, the same JSON shape Claude Desktop uses also
works in Cline's `cline_mcp_settings.json`.

### ChatGPT (Custom Connectors)

For ChatGPT Pro / Team / Enterprise: **chatgpt.com/connectors** →
**Add custom connector** → MCP server URL
`https://mcp.manamurah.com/mcp` → no auth required (public read-only).
After approval the connector shows up in the message-input ⊕ menu.

For OpenAI Apps SDK / programmatic use (the `codex_apps.manamurah_*`
tool family in Codex): the server URL field in the app manifest at
**platform.openai.com/apps** must be exactly
`https://mcp.manamurah.com/mcp` — *not* `https://manamurah.com` (which
will fail the streamable transport probe with HTTP 403, since that's
the consumer site, not an MCP endpoint).

### Other MCP clients

Any client that supports streamable-HTTP MCP transport points
directly at `https://mcp.manamurah.com/mcp`. Stdio-only clients shim
via [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) using
the same recipe as Claude Desktop above.

Quick smoke test from any shell:

```bash
curl -sS -X POST https://mcp.manamurah.com/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools[].name'
```

You should see 15 tool names — 12 KPDN PriceCatcher tools
(weekly cadence) plus three FAMA Panduan Harga Harian tools (daily
cadence, three price levels). The richer
[self-describing manifest](https://mcp.manamurah.com/) (full input
schemas + versioning policy) is also a single GET away.

## Tools

All 15 tools are read-only, public, and capped on response size to
keep LLM contexts compact. Every tool carries a detailed description
+ JSON-Schema input so the LLM picks the right one without guessing.

### KPDN PriceCatcher (weekly averages)

Retail prices only. A few thousand premises and several hundred items each
week, collected daily and published as weekly averages from the
[data.gov.my PriceCatcher dataset](https://data.gov.my).

| Tool                | Purpose                                                    |
| ------------------- | ---------------------------------------------------------- |
| `search_items`      | Find items by name in Malay / English / Chinese / Tamil    |
| `find_cheapest`     | Up to 10 cheapest premises in the latest published week    |
| `price_history`     | Weekly price trend at national/state/district/chain/urban  |
| `nearby_premises`   | Premises within a geographic radius of a coordinate        |
| `compare_prices`    | One item's price across national + state + district + more |
| `list_chains`       | Directory of retail chains + premise counts + coverage     |
| `price_change`      | Latest published week vs 1 / 3 / 6 / 12 months ago         |
| `top_movers`        | Biggest weekly risers + fallers                            |
| `category_trends`   | Per-category movement over a window                        |
| `basket_watch`      | Total cost for a 1–20 item basket over time                |
| `chain_mom_movers`  | Biggest month-over-month movers within a chain             |
| `region_gap`        | Semenanjung vs Borneo top-N price gap, both directions     |

### FAMA daily prices (Panduan Harga Harian)

Three price levels — **RUNCIT** (retail), **BORONG** (wholesale),
**LADANG** (farm-gate) — tracked daily and independently. ~46 items
(fresh produce, eggs, poultry). FAMA's catalogue is independent of
PriceCatcher: `item_id` here is FAMA's own item id (a whole number of 1
or more), not the KPDN `item_code`.

| Tool                | Purpose                                                    |
| ------------------- | ---------------------------------------------------------- |
| `fama_price_history`| Daily series for one item at chosen level + geographic grain |
| `fama_margin`       | LADANG → BORONG → RUNCIT value-chain spread per day        |
| `fama_top_movers`   | Daily movers per level, anchored on latest index date      |

`fama_margin` and `fama_top_movers` reject `grain='daerah'` because
LADANG/BORONG coverage at daerah grain is too sparse for an honest
cut. `fama_price_history` accepts daerah for retail-only callers.

All tools require zero setup beyond the MCP config above. No API
keys. Every tool is read-only (`readOnlyHint: true`). Prices are in
RM (Malaysian ringgit); PriceCatcher figures are weekly averages
published about one week after the week ends; FAMA figures are daily.
`tools/call` is limited to about 30 calls per 10 s per caller and about
300 per minute per address (an IPv6 /64 counts as one address), counted
per Cloudflare location, plus an overall limit; limits are approximate. A
limited call returns an `isError` result that says when to retry.

## Example conversation

> **You:** Berapa harga tembikai merah tanpa biji di Selangor minggu ini?
>
> **Claude** *(calls `search_items(query="tembikai")` → gets item_code 21
> → calls `find_cheapest(item_code=21, state="Selangor")`)*:
>
> Tembikai merah tanpa biji di Selangor untuk minggu 2026-04-20:
> hanya ada 1 kedai yang melaporkan data PriceCatcher —
> **Jaya Grocer D'Pulze Cyberjaya** di daerah Sepang pada **RM 5.20/kg**.
> Data lain di KL menunjukkan NSK Seputeh/Cheras/Kepong menjual tembikai
> serupa pada RM 1.69/kg — mungkin berbaloi keluar PJ/KL jika anda di
> Selangor Selatan.

The structured response the LLM worked from:

```json
{
  "item_code": 21,
  "item_name": "TEMBIKAI MERAH TANPA BIJI",
  "weekdate": "2026-04-20",
  "results": [
    {
      "weekdate": "2026-04-20",
      "price": 5.20,
      "premise_name": "JAYA GROCER D`PULZE CYBERJAYA",
      "chain": "JAYA GROCER",
      "chain_type": "SUPERMARKET",
      "state": "Selangor",
      "district": "Sepang"
    }
  ],
  "scope": { "state": "Selangor", "district": null, "chain": null, "chain_type": null },
  "status": "ok",
  "reason": null,
  "warnings": []
}
```

## Architecture

```
 Claude Desktop ─ stdio ─ mcp-remote ─ HTTPS ─ mcp.manamurah.com
                                                    │
                                               (Cloudflare Worker, this repo)
                                                    │
                                                  fetch
                                                    ▼
                                        manamurah.com/api/v2/mcp/*
                                                    │
                                               (SvelteKit site +
                                                Cloudflare KV edge cache,
                                                12h TTL)
                                                    │
                                                    ▼
                                            public price data
```

This Worker is a thin protocol shim — it speaks MCP JSON-RPC on one
side and standard `fetch()` on the other. No business logic, no
database binding; its one credential is the upstream key it sends to the
site. Every tool call goes to exactly
one upstream `/api/v2/mcp/<tool>` endpoint and passes the JSON
response through.

Keeping the shim thin means:
- Query/caching/index logic lives upstream where it's co-located
  with the data layer.
- Updating a tool's behaviour rarely requires a Worker redeploy.

## Self-host / fork

```bash
git clone https://github.com/manamurah/mcp-server
cd mcp-server
pnpm install

# Local dev — hot-reloads on src/ changes, binds to 127.0.0.1:8787
pnpm dev

# Exercise it:
curl -sS -X POST http://127.0.0.1:8787/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools[].name'

# Deploy to your own Cloudflare account:
pnpm deploy
```

To point at a staging copy of the upstream (useful when manamurah.com
ships new `/api/v2/mcp/*` endpoints), override the base URL in
`wrangler.toml`:

```toml
[vars]
MANAMURAH_API_BASE = "https://staging.manamurah.com"
```

## Protocol notes

- **Transport:** HTTP POST at `/mcp`, JSON-RPC 2.0. Browser-based
  clients are accepted only from the allowed origins listed under
  *HTTP checks* below; server-side clients send no `Origin` and pass.
- **Methods supported:** `initialize`, `tools/list`, `tools/call`,
  `prompts/list`, `prompts/get`, `resources/list`, `resources/read`,
  `resources/templates/list`, `completion/complete`, `ping`.
- **Tool response shape:** MCP `content: [{ type: "text", text: ... }]`
  blocks with the raw JSON payload also attached as
  `structuredContent` for clients that prefer it.
- **Error handling:** arguments are validated against each tool's
  `inputSchema`; only declared arguments are forwarded upstream.
  Invalid arguments, upstream `invalid_args`, upstream 4xx/429/5xx,
  timeouts (10 s) and unreadable responses all come back as a tool
  result with `isError: true` and a short message (with a retry time
  where one applies). The upstream body is never echoed. `no_data`
  stays a normal result so the LLM can narrate it. JSON-RPC errors are
  kept for protocol problems (unknown tool or method, parse errors).
- **HTTP checks:** a request with an `Origin` header must come from an
  allowed origin (manamurah.com, claude.ai, claude.com, chatgpt.com,
  localhost) or it gets 403; requests without `Origin` (server-side
  clients) pass. An unsupported `MCP-Protocol-Version` header gets 400 (except on `initialize`).

## Troubleshooting

| You see | Why | What to do |
| ------- | --- | ---------- |
| HTTP 403 `Origin not allowed` | A browser-based client on an origin not in the allowlist above | Use a server-side client (no `Origin` header), or ask for the origin to be added |
| HTTP 400 `Unsupported MCP-Protocol-Version` | The client sent a protocol version this server does not speak | Use 2025-06-18 or 2024-11-05 (the versions `initialize` negotiates); the message lists them |
| HTTP 405 | A GET or other non-POST request to `/mcp` | Send JSON-RPC as HTTP POST |
| Tool result `Too many price lookups right now` | This server's `tools/call` limit was reached | Wait the number of seconds the message gives, then retry |
| Tool result `manamurah.com is rate-limiting requests` | The price API behind this server is busy | Wait the number of seconds the message gives, then retry |
| Tool result `temporarily unavailable` | The price API timed out or failed | Retry in about 30 s |
| `no_data`, or `widened` with a `widen_note` | PriceCatcher samples only some items per shop each week | Widen the area or drop the chain filter; the note says how far the search widened |

Support: admin@manamurah.com. Privacy: https://manamurah.com/privacy.
Terms: https://manamurah.com/terms.

## Related

- **[manamurah.com](https://manamurah.com)** — the site whose
  `/api/v2/mcp/*` endpoints this Worker calls.
- **[data.gov.my PriceCatcher](https://data.gov.my)** — the public
  government dataset behind the KPDN tools.

## License

MIT. See [LICENSE](LICENSE).
