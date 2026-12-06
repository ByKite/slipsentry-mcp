# SlipSentry MCP

Deterministic pre-sign trade firewall for autonomous Solana AI agents.

Live console & Streamable HTTP MCP endpoint: **[https://slipsentry.thecode.blog](https://slipsentry.thecode.blog)** (`POST /mcp`)

## What it solves

Autonomous Solana trading agents decide on swaps without a human reading charts. Before a bot signs a swap transaction, it needs hard numeric checks: Is the token mint or freeze authority still active on Solana? Is the order too big for the deepest DEX pool? Does live Jupiter routing create unacceptable price impact? Are top-10 wallets holding most of the supply?

SlipSentry MCP runs a 6-rule deterministic pre-sign guardrail over **CoinGecko On-Chain API**, **Solana Mainnet RPC**, and **Jupiter Swap v1 Quote**. It returns a machine-readable `ALLOW`, `WARN`, or `BLOCK` verdict, a calculated `maxSafeOrderUsd`, and an **HMAC-SHA256 signed receipt** (5-minute TTL) that a signing daemon can verify before submitting a transaction.

Agents can connect over three interfaces with zero human interaction:
1. **Streamable HTTP MCP** (`POST https://slipsentry.thecode.blog/mcp`, JSON-RPC 2.0, protocol `2025-03-26`).
2. **Local `stdio` MCP Server** (`npm run mcp:stdio` / `node bin/slipsentry-mcp.mjs`) for Claude Desktop, Cursor, or headless orchestrators.
3. **In-process JavaScript Adapter** (`lib/solanaAgentAdapter.mjs`: `getSlipSentryAgentTools()` and `assertSafeBeforeSign()`) for Solana Agent Kit, OpenAI, or LangChain bots.

## Screenshots

### 1. Live Pre-Sign Block ($100,000 USDC -> WIF)
![SlipSentry MCP live BLOCK verdict](docs/desktop-block.png)

### 2. Safe Order Size Pass ($1,000 USDC -> WIF)
![SlipSentry MCP live ALLOW verdict](docs/desktop-allow.png)

### 3. MCP Wire Trace, Signed Receipt Verifier & Agent Config
![SlipSentry MCP wire trace and HMAC receipt verifier](docs/desktop-wire.png)

## How CoinGecko API is used

SlipSentry queries four CoinGecko Solana On-Chain API endpoints from the server (`lib/coingecko.mjs`) with bounded caching, stale fallback, and per-mint refresh cooldowns:

- `GET /onchain/networks/solana/tokens/{mint}/info`: pulls token metadata, holder count, CoinGecko GT composite safety score (`gt_score`), honeypot risk signal, and top-10 holder concentration (`holders.distribution_percentage.top_10`).
- `GET /onchain/networks/solana/tokens/{mint}/pools?page=1`: aggregates live Solana DEX pools (Raydium, Orca, Meteora, PumpSwap) to compute top-5 pool liquidity depth, deepest single pool reserve, and 24-hour trading volume.
- `GET /onchain/networks/solana/tokens/{mint}/top_holders`: verifies whale concentration and resolves fallback top-10 share when omitted from token metadata.
- `GET /onchain/networks/solana/pools/{pool_address}/trades`: inspects recent trade flow on the deepest liquidity pool for provenance and activity diagnostics.

Without CoinGecko On-Chain API, Solana RPC alone can inspect account authority flags, but it cannot measure cross-DEX liquidity depth, order-to-depth ratio, holder concentration, or GT safety scoring across Solana pools.

Data by [CoinGecko API](https://www.coingecko.com/en/api).

## How Solana is used

SlipSentry reads live Solana Mainnet state and swap execution quotes directly during every audit (`lib/solana.mjs`):

- **Solana Mainnet RPC `getAccountInfo(mint, { encoding: "jsonParsed" })`** (dual-endpoint failover across `api.mainnet-beta.solana.com` and `solana-rpc.publicnode.com`): inspects the on-chain SPL Token or Token-2022 mint account directly to verify whether `mintAuthority` and `freezeAuthority` are revoked (`null`), reports decimals, total supply, and Token-2022 extensions, and blocks trades when an active authority violates policy.
- **Jupiter Swap v1 Quote (`https://lite-api.jup.ag/swap/v1/quote`)**: quotes the exact live Solana execution route (`USDC -> target mint` at the requested notional) to obtain real executable price impact in basis points (`priceImpactPct`) and hop-by-hop AMM route labels.
- **Solana Agent Pre-Sign Middleware (`lib/solanaAgentAdapter.mjs`)**: exposes `assertSafeBeforeSign({ outputMint, amountUsd, policy })` and `getSlipSentryAgentTools()` so autonomous Solana signing agents can enforce hard pre-sign checks and verify HMAC-SHA256 receipts (`verify_policy_receipt`) before signing any transaction.

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `audit_solana_trade` | Full 6-rule pre-sign audit (`outputMint`, `amountUsd`, optional `policy`). Returns `verdict` (`ALLOW` / `WARN` / `BLOCK`), `canSign`, `maxSafeOrderUsd`, per-rule evidence, and an HMAC-SHA256 signed receipt. |
| `check_token_safety` | Checks on-chain `mintAuthority`/`freezeAuthority` via Solana RPC alongside CoinGecko GT safety score, honeypot flag, and top-10 holder concentration. |
| `verify_pool_depth_and_impact` | Computes CoinGecko top-5 pool reserves, deepest pool ratio, and live Jupiter Swap v1 price impact for a target USD order size. |
| `verify_policy_receipt` | Verifies the HMAC-SHA256 signature (using `crypto.timingSafeEqual`) and 5-minute TTL of a receipt produced by `audit_solana_trade`. |

## Quickstart for Autonomous Agents

### 1. Call the live Streamable HTTP MCP endpoint

```bash
curl -sS -X POST https://slipsentry.thecode.blog/mcp \
  -H 'Content-Type: application/json' \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "audit_solana_trade",
      "arguments": {
        "outputMint": "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
        "amountUsd": 100000
      }
    }
  }'
```

### 2. Connect Claude Desktop or Cursor via local `stdio` MCP

```json
{
  "mcpServers": {
    "slipsentry": {
      "command": "node",
      "args": ["/absolute/path/to/slipsentry-mcp/bin/slipsentry-mcp.mjs"],
      "env": {
        "COINGECKO_API_KEY": "your_coingecko_api_key",
        "COINGECKO_TIER": "pro"
      }
    }
  }
}
```

### 3. Gate a Solana Agent Kit / JS bot before signing

```js
import { assertSafeBeforeSign } from './lib/solanaAgentAdapter.mjs';

// Throws SLIPSENTRY_BLOCKED with maxSafeOrderUsd if any hard guardrail fails
const signedReceipt = await assertSafeBeforeSign({
  outputMint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
  amountUsd: 1000,
});
```

## Local Setup

Requirements: Node.js 22+ and a CoinGecko API key (`COINGECKO_TIER=pro` for Analyst/Pro keys or `demo` for Demo keys).

```bash
git clone https://github.com/ByKite/slipsentry-mcp.git
cd slipsentry-mcp
cp .env.example .env
# Edit .env and set COINGECKO_API_KEY and SLIPSENTRY_SIGNING_SECRET
npm install
```

Run the API + Streamable HTTP MCP server (`http://127.0.0.1:8445`):

```bash
npm run dev:server
```

In a second terminal, run the Vite web console (`http://127.0.0.1:5175`, proxies `/api` and `/mcp` to port `8445`):

```bash
npm run dev:web
```

Or run the standalone `stdio` MCP server directly:

```bash
npm run mcp:stdio
```

## Checks & Tests

```bash
npm run check
npm test
```

The test suite verifies mint validation, deterministic policy verdicts, HMAC-SHA256 signing and tamper rejection, Solana Agent Kit adapter behavior, a real `stdio` subprocess JSON-RPC roundtrip, and live HTTP `/mcp` calls against Solana mainnet tokens (`WIF` and `TRUMP`).

## Limitations

- SlipSentry is a pre-sign risk guardrail and receipt issuer. It does not custody private keys, construct swap instructions, or submit transactions on-chain.
- Top-10 holder percentages and GT safety scores come from CoinGecko's indexed Solana on-chain feeds and reflect upstream refresh intervals.
- Receipt verification relies on `SLIPSENTRY_SIGNING_SECRET` remaining consistent across server restarts; if unset, the server generates an ephemeral per-process secret (`signingMode: "ephemeral"`).

## License

MIT. See [LICENSE](LICENSE).
