# SlipSentry MCP · Design System (`Operate` Mode)

- **Surface Mode**: `Operate` (Swiss monochrome security guardrail console, inspired by Vercel Security / Linear / Stripe Radar — strictly distinct from PocketGuard, BasisDesk, ClearBasis, and TreasuryStress).
- **Palette (90/9/1 Discipline)**:
  - Canvas: `#FFFFFF` (sheet) / `#FAFAFA` (chrome band)
  - Borders: `#E4E4E7` hairline, `#D4D4D8` hover
  - Ink: `#09090B` primary, `#52525B` secondary, `#71717A` muted
  - Semantic accents (used strictly on verdicts & active primary CTA): `#09090B` primary action, `#B91C1C` (`BLOCK`), `#B45309` (`WARN`), `#15803D` (`ALLOW`)
- **Typography**: `Inter` UI + `JetBrains Mono` tabular figures, mint hashes, bps, and JSON-RPC payloads. Compact type scale (`<= 1.75x`).
- **L1 / L2 Progressive Disclosure**:
  - **L1 (Initial Viewport)**: Slim top bar (`SlipSentry MCP` brand, 4 one-click live scenario pills, `MCP Wire & Config` button, `Data by CoinGecko API`), inline audit runner bar (Solana mint input + USD order input + `Run MCP Audit` button + expandable 7-field policy threshold bar), Verdict Strip (`ALLOW`/`BLOCK`, live bps impact & CoinGecko spot price gap, max safe order USD, receipt ID + `Provenance` trigger), and compact 6-row deterministic Rule Check Table.
  - **L2 (Drawers)**: `MCP Wire & Config Drawer` (raw JSON-RPC 2.0 `tools/call` request/response, signed receipt verifier, `assertSafeBeforeSign` autonomous gate snippet, and copyable Claude Desktop / Cursor / `stdio` CLI config) and `API Proof Drawer` (CoinGecko endpoints + Solana RPC + Jupiter Quote latencies & live status).
- **Craft Constraints**: `headerTop <= 25%`, `controls <= 24`, `panels <= 4`, `whitespace >= 45%`, zero nested cards, zero decorative pills, `prefers-reduced-motion` and `@media (hover: hover)` honored.
