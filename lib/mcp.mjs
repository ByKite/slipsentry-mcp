// Real Model Context Protocol (MCP) JSON-RPC 2.0 handler exposing SlipSentry pre-sign guardrails.

import { fetchSolanaTokenAuditBundle } from './coingecko.mjs';
import {
  DEFAULT_POLICY,
  evaluateTradePolicy,
  getTradePriceComparison,
  normalizeOrderUsd,
  validateSolanaMint,
  verifyPolicyReceipt,
} from './policy.mjs';
import { USDC_MINT, fetchJupiterSwapQuote, fetchSolanaMintOnchain } from './solana.mjs';

export const MCP_PROTOCOL_VERSION = '2025-03-26';

export const MCP_SERVER_INFO = {
  name: 'slipsentry-mcp',
  version: '1.2.0',
};

export const MCP_TOOLS = [
  {
    name: 'audit_solana_trade',
    description:
      'Run a deterministic pre-sign safety audit for a Solana token buy using CoinGecko on-chain liquidity/holders/GT score, live Solana RPC mint & freeze authority checks, and live Jupiter Swap v1 impact and execution price gap vs CoinGecko spot. Returns an HMAC-SHA256 signed ALLOW, WARN, or BLOCK receipt.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['outputMint', 'amountUsd'],
      properties: {
        outputMint: {
          type: 'string',
          description: 'Target Solana SPL token mint address (base58).',
        },
        inputMint: {
          type: 'string',
          description: `Input token mint address. Only Solana USDC (${USDC_MINT}) is supported.`,
          enum: [USDC_MINT],
          default: USDC_MINT,
        },
        amountUsd: {
          type: 'number',
          description: 'Intended USDC order notional (1 to 10,000,000, up to 6 decimals; out-of-range values are rejected).',
        },
        policy: {
          type: 'object',
          description: 'Optional policy threshold overrides.',
          properties: {
            maxPriceImpactBps: { type: 'number', default: DEFAULT_POLICY.maxPriceImpactBps },
            maxReferencePriceGapBps: { type: 'integer', default: DEFAULT_POLICY.maxReferencePriceGapBps },
            minPoolLiquidityUsd: { type: 'number', default: DEFAULT_POLICY.minPoolLiquidityUsd },
            maxOrderToDepthPct: { type: 'number', default: DEFAULT_POLICY.maxOrderToDepthPct },
            maxTop10HolderPct: { type: 'number', default: DEFAULT_POLICY.maxTop10HolderPct },
            minGtScore: { type: 'number', default: DEFAULT_POLICY.minGtScore },
            requireRevokedAuthorities: {
              type: 'boolean',
              default: DEFAULT_POLICY.requireRevokedAuthorities,
            },
          },
        },
        forceRefresh: {
          type: 'boolean',
          description: 'Bypass cache subject to server cooldown.',
          default: false,
        },
      },
    },
  },
  {
    name: 'check_token_safety',
    description:
      'Inspect a Solana SPL mint for active on-chain mint/freeze authorities (Solana RPC), CoinGecko GT safety score, honeypot flag, and top-10 holder concentration.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['mint'],
      properties: {
        mint: {
          type: 'string',
          description: 'Solana SPL token mint address (base58).',
        },
      },
    },
  },
  {
    name: 'verify_pool_depth_and_impact',
    description:
      'Measure CoinGecko Solana DEX reserves, 24h volume and order-to-depth ratio, plus live Jupiter Swap v1 impact, execution price and price gap vs CoinGecko spot.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['mint', 'amountUsd'],
      properties: {
        mint: {
          type: 'string',
          description: 'Solana SPL token mint address (base58).',
        },
        amountUsd: {
          type: 'number',
          description: 'Order size in USD.',
        },
      },
    },
  },
  {
    name: 'verify_policy_receipt',
    description:
      'Verify the HMAC-SHA256 signature and 5-minute TTL of a SlipSentry verdict receipt and check whether authorizedToSign is true (verdict === ALLOW plus optional policyHash and trade-intent bindings).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['receipt'],
      properties: {
        receipt: {
          type: 'object',
          description: 'Signed receipt object returned by audit_solana_trade.',
        },
        expected: {
          type: 'object',
          description: 'Optional signer-side expected policyHash, chain, outputMint, inputMint, or amountUsd bindings.',
          properties: {
            expectedPolicyHash: { type: 'string' },
            expectedChain: { type: 'string' },
            expectedInputMint: { type: 'string' },
            expectedOutputMint: { type: 'string' },
            expectedAmountUsd: { type: 'number' },
          },
        },
      },
    },
  },
];

export async function runTradeAudit({
  outputMint,
  inputMint = USDC_MINT,
  amountUsd,
  policy = {},
  forceRefresh = false,
}) {
  const validOut = validateSolanaMint(outputMint);
  if (!validOut) {
    throw new Error('Invalid Solana outputMint address (expected base58 public key).');
  }
  const validIn = validateSolanaMint(inputMint || USDC_MINT);
  if (!validIn) {
    throw new Error('Invalid Solana inputMint address.');
  }
  if (validIn !== USDC_MINT) {
    throw new Error(
      `Unsupported inputMint: SlipSentry only quotes USDC-denominated buys (${USDC_MINT}).`,
    );
  }
  const validUsd = normalizeOrderUsd(amountUsd);
  if (validUsd === null) {
    throw new Error(
      'Invalid amountUsd (expected finite number between 1 and 10,000,000 with at most 6 decimal places).',
    );
  }

  const [cgBundle, solRpc, jupRes] = await Promise.all([
    fetchSolanaTokenAuditBundle(validOut, { forceRefresh }),
    fetchSolanaMintOnchain(validOut, { forceRefresh }),
    fetchJupiterSwapQuote({ inputMint: validIn, outputMint: validOut, amountUsd: validUsd, forceRefresh }),
  ]);

  const evaluation = evaluateTradePolicy({
    inputMint: validIn,
    outputMint: validOut,
    amountUsd: validUsd,
    policyOverrides: policy || {},
    cgBundle,
    solanaMint: solRpc.data,
    jupiterQuote: jupRes.data,
  });

  const proofs = [...cgBundle.proofs, solRpc.proof, jupRes.proof];
  return {
    ...evaluation,
    meta: {
      generatedAt: new Date().toISOString(),
      proofs,
      upstreamNotes: [
        ...cgBundle.errors,
        ...(solRpc.error ? [solRpc.error] : []),
        ...(jupRes.data?.error ? [jupRes.data.error] : []),
      ],
    },
  };
}

export async function executeMcpTool(name, args = {}) {
  if (name === 'audit_solana_trade') {
    const result = await runTradeAudit({
      outputMint: args.outputMint,
      inputMint: args.inputMint || USDC_MINT,
      amountUsd: args.amountUsd,
      policy: args.policy || {},
      forceRefresh: Boolean(args.forceRefresh),
    });
    return {
      isError: false,
      structuredContent: result,
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  }

  if (name === 'check_token_safety') {
    const validMint = validateSolanaMint(args.mint);
    if (!validMint) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Invalid Solana mint address.' }],
      };
    }
    const [cgBundle, solRpc] = await Promise.all([
      fetchSolanaTokenAuditBundle(validMint),
      fetchSolanaMintOnchain(validMint),
    ]);
    const summary = {
      mint: validMint,
      symbol: cgBundle.info?.symbol || null,
      name: cgBundle.info?.name || null,
      tokenStandard: solRpc.data?.tokenStandard || 'Unknown',
      onchainMintAuthority: solRpc.data?.mintAuthority ?? null,
      onchainFreezeAuthority: solRpc.data?.freezeAuthority ?? null,
      gtScore: cgBundle.info?.gtScore ?? null,
      gtVerified: Boolean(cgBundle.info?.gtVerified),
      honeypotStatus: cgBundle.info?.honeypotStatus || 'unknown',
      isHoneypot: cgBundle.info?.isHoneypot ?? false,
      holderCount: cgBundle.info?.holderCount ?? null,
      top10HolderPct: cgBundle.info?.top10DistributionPct ?? null,
      topHolders: cgBundle.topHolders.slice(0, 5),
      attribution: 'Data by CoinGecko API',
    };
    return {
      isError: false,
      structuredContent: summary,
      content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
    };
  }

  if (name === 'verify_pool_depth_and_impact') {
    const validMint = validateSolanaMint(args.mint);
    const validUsd = normalizeOrderUsd(args.amountUsd);
    if (!validMint || !validUsd) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Valid Solana mint and positive amountUsd are required.' }],
      };
    }
    const [cgBundle, jupRes, solRpc] = await Promise.all([
      fetchSolanaTokenAuditBundle(validMint),
      fetchJupiterSwapQuote({ outputMint: validMint, amountUsd: validUsd }),
      fetchSolanaMintOnchain(validMint),
    ]);
    const topPool = cgBundle.pools[0] || null;
    const top5ReserveUsd = cgBundle.pools.slice(0, 5).reduce((s, p) => s + p.reserveUsd, 0);
    const out = {
      mint: validMint,
      amountUsd: validUsd,
      poolCount: cgBundle.pools.length,
      topPool,
      top5ReserveUsd: Math.round(top5ReserveUsd),
      orderToTopPoolPct:
        topPool && topPool.reserveUsd > 0 ? Number(((validUsd / topPool.reserveUsd) * 100).toFixed(2)) : null,
      jupiterQuote: jupRes.data,
      ...getTradePriceComparison({
        amountUsd: validUsd,
        cgBundle,
        solanaMint: solRpc.data,
        jupiterQuote: jupRes.data,
      }),
      recentTradesSummary: cgBundle.recentTradesSummary,
      attribution: 'Data by CoinGecko API',
    };
    return {
      isError: false,
      structuredContent: out,
      content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
    };
  }

  if (name === 'verify_policy_receipt') {
    const check = verifyPolicyReceipt(args.receipt, Date.now(), args.expected || {});
    return {
      isError: false,
      structuredContent: check,
      content: [{ type: 'text', text: JSON.stringify(check, null, 2) }],
    };
  }

  return null;
}

export async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: msg?.id ?? null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
    };
  }

  const { id, method, params } = msg;

  // Notifications without an id do not expect a response
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: MCP_SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id: id ?? null, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      result: {
        tools: MCP_TOOLS,
      },
    };
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const toolArgs = params?.arguments || {};
    if (typeof toolName !== 'string') {
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code: -32602, message: 'Missing tools/call params.name.' },
      };
    }
    try {
      const outcome = await executeMcpTool(toolName, toolArgs);
      if (!outcome) {
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          error: { code: -32602, message: `Unknown MCP tool: ${toolName}` },
        };
      }
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        result: outcome,
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: err instanceof Error ? err.message : 'Tool execution error',
            },
          ],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}
