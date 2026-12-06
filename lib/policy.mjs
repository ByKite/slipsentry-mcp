// Deterministic Pre-Sign Trade Policy Engine & HMAC-SHA256 Signed Verdict Receipt Verifier.

import crypto from 'node:crypto';
import { ATTRIBUTION, ATTRIBUTION_URL } from './coingecko.mjs';
import { SOLANA_MINT_RE, USDC_MINT } from './solana.mjs';

export const DEFAULT_POLICY = {
  maxPriceImpactBps: 150,
  minPoolLiquidityUsd: 250_000,
  maxOrderToDepthPct: 2.0,
  maxTop10HolderPct: 60.0,
  minGtScore: 55.0,
  requireRevokedAuthorities: true,
};

const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');

export function getSigningMode() {
  const configured = (process.env.SLIPSENTRY_SIGNING_SECRET || '').trim();
  return configured.length >= 16 ? 'configured' : 'ephemeral';
}

function getSigningKey() {
  const configured = (process.env.SLIPSENTRY_SIGNING_SECRET || '').trim();
  return configured.length >= 16 ? configured : EPHEMERAL_SECRET;
}

export function validateSolanaMint(mint) {
  const s = String(mint || '').trim();
  return SOLANA_MINT_RE.test(s) ? s : null;
}

export function normalizeOrderUsd(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(10_000_000, Math.max(1, Math.round(n * 100) / 100));
}

export function normalizePolicy(overrides = {}) {
  const clamp = (val, fallback, min, max) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    maxPriceImpactBps: Math.round(clamp(overrides.maxPriceImpactBps, DEFAULT_POLICY.maxPriceImpactBps, 10, 5000)),
    minPoolLiquidityUsd: Math.round(clamp(overrides.minPoolLiquidityUsd, DEFAULT_POLICY.minPoolLiquidityUsd, 1_000, 50_000_000)),
    maxOrderToDepthPct: Number(clamp(overrides.maxOrderToDepthPct, DEFAULT_POLICY.maxOrderToDepthPct, 0.1, 25).toFixed(2)),
    maxTop10HolderPct: Number(clamp(overrides.maxTop10HolderPct, DEFAULT_POLICY.maxTop10HolderPct, 5, 100).toFixed(1)),
    minGtScore: Number(clamp(overrides.minGtScore, DEFAULT_POLICY.minGtScore, 0, 100).toFixed(1)),
    requireRevokedAuthorities:
      typeof overrides.requireRevokedAuthorities === 'boolean'
        ? overrides.requireRevokedAuthorities
        : DEFAULT_POLICY.requireRevokedAuthorities,
  };
}

function canonicalize(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(canonicalize).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
}

export function signPolicyReceipt(payload) {
  const canonical = canonicalize(payload);
  const signature = crypto.createHmac('sha256', getSigningKey()).update(canonical).digest('hex');
  return {
    payload,
    algorithm: 'HMAC-SHA256',
    signingMode: getSigningMode(),
    signature,
  };
}

export function verifyPolicyReceipt(receipt, nowMs = Date.now()) {
  if (!receipt || typeof receipt !== 'object' || !receipt.payload || typeof receipt.signature !== 'string') {
    return { valid: false, expired: false, reason: 'MALFORMED_RECEIPT' };
  }
  const expected = crypto
    .createHmac('sha256', getSigningKey())
    .update(canonicalize(receipt.payload))
    .digest('hex');

  const sigBuf = Buffer.from(receipt.signature, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  const sigMatches = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
  if (!sigMatches) {
    return { valid: false, expired: false, reason: 'INVALID_SIGNATURE' };
  }

  const expiresAtMs = Date.parse(receipt.payload.expiresAt || '');
  const expired = Number.isFinite(expiresAtMs) ? nowMs > expiresAtMs : true;
  if (expired) {
    return { valid: false, expired: true, reason: 'RECEIPT_EXPIRED' };
  }
  return {
    valid: true,
    expired: false,
    reason: 'VERIFIED',
    verdict: receipt.payload.verdict,
    receiptId: receipt.payload.receiptId,
    expiresAt: receipt.payload.expiresAt,
  };
}

export function evaluateTradePolicy({
  inputMint = USDC_MINT,
  outputMint,
  amountUsd,
  policyOverrides = {},
  cgBundle,
  solanaMint,
  jupiterQuote,
  nowMs = Date.now(),
}) {
  const policy = normalizePolicy(policyOverrides);
  const info = cgBundle?.info || null;
  const pools = Array.isArray(cgBundle?.pools) ? cgBundle.pools : [];
  const topHolders = Array.isArray(cgBundle?.topHolders) ? cgBundle.topHolders : [];

  const topPool = pools[0] || null;
  const topPoolReserveUsd = Number(topPool?.reserveUsd || 0);
  const top5ReserveUsd = pools.slice(0, 5).reduce((s, p) => s + Number(p.reserveUsd || 0), 0);
  const top5Volume24hUsd = pools.slice(0, 5).reduce((s, p) => s + Number(p.volume24hUsd || 0), 0);

  // Derive top-10 concentration from CoinGecko info distribution or sum of top 10 holders
  const top10Pct =
    info?.top10DistributionPct !== null && info?.top10DistributionPct !== undefined
      ? info.top10DistributionPct
      : topHolders.length > 0
        ? Number(topHolders.reduce((s, h) => s + Number(h.percentage || 0), 0).toFixed(2))
        : null;

  const rules = [];
  const reasonCodes = [];

  // 1. Live Solana On-Chain Mint & Freeze Authority Check
  if (!solanaMint) {
    rules.push({
      id: 'ONCHAIN_AUTHORITIES',
      label: 'On-Chain Mint & Freeze Authorities',
      status: 'WARN',
      observed: 'Solana RPC unavailable',
      threshold: policy.requireRevokedAuthorities ? 'Both null (revoked)' : 'Advisory',
      source: 'Solana Mainnet RPC',
      detail: 'Unable to read live mint account from Solana RPC; treat unverified authorities cautiously.',
    });
    reasonCodes.push('RPC_AUTHORITY_UNVERIFIED');
  } else if (!solanaMint.exists || !solanaMint.isMintAccount) {
    rules.push({
      id: 'ONCHAIN_AUTHORITIES',
      label: 'On-Chain Mint & Freeze Authorities',
      status: 'BLOCK',
      observed: 'Not an SPL Mint account',
      threshold: 'Valid SPL Mint',
      source: 'Solana Mainnet RPC',
      detail: 'Target address is not an initialized SPL Token or Token-2022 mint on Solana mainnet.',
    });
    reasonCodes.push('INVALID_SPL_MINT');
  } else {
    const activeAuths = [];
    if (solanaMint.mintAuthority) activeAuths.push('Mint Authority');
    if (solanaMint.freezeAuthority) activeAuths.push('Freeze Authority');
    const hasPermanentDelegate = (solanaMint.extensions || []).includes('permanentDelegate');
    if (hasPermanentDelegate) activeAuths.push('Token-2022 Permanent Delegate');

    if (activeAuths.length > 0) {
      const status = policy.requireRevokedAuthorities ? 'BLOCK' : 'WARN';
      rules.push({
        id: 'ONCHAIN_AUTHORITIES',
        label: 'On-Chain Mint & Freeze Authorities',
        status,
        observed: `Active: ${activeAuths.join(', ')}`,
        threshold: policy.requireRevokedAuthorities ? 'Both revoked' : 'Advisory',
        source: `Solana RPC (${solanaMint.tokenStandard})`,
        detail: `${activeAuths.join(' and ')} remain active on mainnet, allowing supply dilution or account freeze.`,
      });
      reasonCodes.push('ACTIVE_TOKEN_AUTHORITY');
    } else {
      rules.push({
        id: 'ONCHAIN_AUTHORITIES',
        label: 'On-Chain Mint & Freeze Authorities',
        status: 'PASS',
        observed: `Revoked (${solanaMint.tokenStandard})`,
        threshold: 'Both revoked',
        source: 'Solana Mainnet RPC',
        detail: 'Both mintAuthority and freezeAuthority are null on Solana mainnet.',
      });
    }
  }

  // 2. CoinGecko Aggregated DEX Pool Liquidity
  if (pools.length === 0) {
    rules.push({
      id: 'POOL_LIQUIDITY',
      label: 'DEX Pool Liquidity (Top 5 Pools)',
      status: 'BLOCK',
      observed: '$0 / No indexed pools',
      threshold: `>= $${policy.minPoolLiquidityUsd.toLocaleString('en-US')}`,
      source: 'CoinGecko /tokens/pools',
      detail: 'No active Solana DEX pools found in CoinGecko on-chain index (fail-closed).',
    });
    reasonCodes.push('NO_INDEXED_LIQUIDITY');
  } else if (top5ReserveUsd < policy.minPoolLiquidityUsd) {
    rules.push({
      id: 'POOL_LIQUIDITY',
      label: 'DEX Pool Liquidity (Top 5 Pools)',
      status: 'BLOCK',
      observed: `$${Math.round(top5ReserveUsd).toLocaleString('en-US')}`,
      threshold: `>= $${policy.minPoolLiquidityUsd.toLocaleString('en-US')}`,
      source: 'CoinGecko /tokens/pools',
      detail: `Top 5 Solana pools hold $${Math.round(top5ReserveUsd).toLocaleString('en-US')}, below the policy floor.`,
    });
    reasonCodes.push('POOL_LIQUIDITY_TOO_LOW');
  } else {
    rules.push({
      id: 'POOL_LIQUIDITY',
      label: 'DEX Pool Liquidity (Top 5 Pools)',
      status: 'PASS',
      observed: `$${Math.round(top5ReserveUsd).toLocaleString('en-US')} (${pools.length} pools)`,
      threshold: `>= $${policy.minPoolLiquidityUsd.toLocaleString('en-US')}`,
      source: 'CoinGecko /tokens/pools',
      detail: `Deepest pool (${topPool.name}) holds $${Math.round(topPoolReserveUsd).toLocaleString('en-US')} with $${Math.round(top5Volume24hUsd).toLocaleString('en-US')} 24h volume.`,
    });
  }

  // 3. Order Size vs Deepest Pool Depth
  const orderToDepthPct =
    topPoolReserveUsd > 0 ? Number(((amountUsd / topPoolReserveUsd) * 100).toFixed(2)) : null;
  const maxSafeByDepthUsd =
    topPoolReserveUsd > 0 ? Math.floor((topPoolReserveUsd * policy.maxOrderToDepthPct) / 100) : 0;

  if (orderToDepthPct === null) {
    rules.push({
      id: 'ORDER_DEPTH_RATIO',
      label: 'Order Size vs Top Pool Depth',
      status: 'BLOCK',
      observed: 'No depth available',
      threshold: `<= ${policy.maxOrderToDepthPct}%`,
      source: 'CoinGecko /tokens/pools',
      detail: 'Cannot verify safe order sizing without live top-pool reserves.',
    });
    reasonCodes.push('ORDER_DEPTH_UNKNOWN');
  } else if (orderToDepthPct > policy.maxOrderToDepthPct) {
    rules.push({
      id: 'ORDER_DEPTH_RATIO',
      label: 'Order Size vs Top Pool Depth',
      status: 'BLOCK',
      observed: `${orderToDepthPct}% ($${Math.round(amountUsd).toLocaleString('en-US')} / $${Math.round(topPoolReserveUsd).toLocaleString('en-US')})`,
      threshold: `<= ${policy.maxOrderToDepthPct}%`,
      source: 'CoinGecko /tokens/pools',
      detail: `Order consumes ${orderToDepthPct}% of the deepest pool; split or cap at ~$${maxSafeByDepthUsd.toLocaleString('en-US')}.`,
    });
    reasonCodes.push('ORDER_EXCEEDS_POOL_DEPTH');
  } else {
    rules.push({
      id: 'ORDER_DEPTH_RATIO',
      label: 'Order Size vs Top Pool Depth',
      status: 'PASS',
      observed: `${orderToDepthPct}% of deepest pool`,
      threshold: `<= ${policy.maxOrderToDepthPct}%`,
      source: 'CoinGecko /tokens/pools',
      detail: `Order size sits within safe depth cap (max ~$${maxSafeByDepthUsd.toLocaleString('en-US')} under current policy).`,
    });
  }

  // 4. Live Execution Price Impact (Jupiter Swap v1 Quote + AMM fallback)
  let impactBps = jupiterQuote?.available ? jupiterQuote.priceImpactBps : null;
  let impactSource = jupiterQuote?.available
    ? `Jupiter Swap v1 (${jupiterQuote.routeHops} hop${jupiterQuote.routeHops === 1 ? '' : 's'})`
    : 'Estimated AMM (Jupiter unavailable)';
  let impactEstimated = false;

  if (impactBps === null && topPoolReserveUsd > 0) {
    // Constant-product x*y=k single-pool conservative upper bound: impact ~= order / (2 * reserve)
    impactBps = Math.round((amountUsd / (2 * topPoolReserveUsd)) * 10_000);
    impactEstimated = true;
  }

  if (impactBps === null) {
    rules.push({
      id: 'EXECUTION_IMPACT',
      label: 'Executable Price Impact',
      status: 'BLOCK',
      observed: 'Unroutable / No quote',
      threshold: `<= ${policy.maxPriceImpactBps} bps`,
      source: 'Jupiter Swap v1',
      detail: 'Neither Jupiter quote nor pool depth estimate is available for this route.',
    });
    reasonCodes.push('EXECUTION_UNROUTABLE');
  } else if (impactBps > policy.maxPriceImpactBps) {
    rules.push({
      id: 'EXECUTION_IMPACT',
      label: 'Executable Price Impact',
      status: 'BLOCK',
      observed: `${impactBps} bps (${(impactBps / 100).toFixed(2)}%)${impactEstimated ? ' est.' : ''}`,
      threshold: `<= ${policy.maxPriceImpactBps} bps (${(policy.maxPriceImpactBps / 100).toFixed(2)}%)`,
      source: impactSource,
      detail: `Live price impact of ${impactBps} bps exceeds the ${policy.maxPriceImpactBps} bps ceiling.`,
    });
    reasonCodes.push('PRICE_IMPACT_EXCEEDED');
  } else if (impactEstimated) {
    rules.push({
      id: 'EXECUTION_IMPACT',
      label: 'Executable Price Impact',
      status: 'WARN',
      observed: `~${impactBps} bps (AMM estimate)`,
      threshold: `<= ${policy.maxPriceImpactBps} bps`,
      source: impactSource,
      detail: 'Jupiter live quote was unreachable; AMM estimate is below ceiling but unconfirmed.',
    });
    reasonCodes.push('JUPITER_QUOTE_UNAVAILABLE');
  } else {
    rules.push({
      id: 'EXECUTION_IMPACT',
      label: 'Executable Price Impact',
      status: 'PASS',
      observed: `${impactBps} bps (${(impactBps / 100).toFixed(2)}%)`,
      threshold: `<= ${policy.maxPriceImpactBps} bps`,
      source: impactSource,
      detail:
        jupiterQuote.routeLabels?.length > 0
          ? `Live Jupiter route via ${jupiterQuote.routeLabels.slice(0, 3).join(' → ')}.`
          : 'Live Jupiter execution route stays within allowed slippage.',
    });
  }

  // 5. Top-10 Holder Concentration
  if (top10Pct === null) {
    rules.push({
      id: 'HOLDER_CONCENTRATION',
      label: 'Top-10 Holder Concentration',
      status: 'WARN',
      observed: 'Not indexed',
      threshold: `<= ${policy.maxTop10HolderPct}%`,
      source: 'CoinGecko /top_holders',
      detail: 'Holder distribution data is not yet indexed for this mint.',
    });
    reasonCodes.push('HOLDER_DATA_MISSING');
  } else if (top10Pct > policy.maxTop10HolderPct) {
    rules.push({
      id: 'HOLDER_CONCENTRATION',
      label: 'Top-10 Holder Concentration',
      status: 'BLOCK',
      observed: `${top10Pct}% of supply`,
      threshold: `<= ${policy.maxTop10HolderPct}%`,
      source: 'CoinGecko /tokens/info & /top_holders',
      detail: `Top 10 addresses hold ${top10Pct}% of supply, above the ${policy.maxTop10HolderPct}% whale ceiling.`,
    });
    reasonCodes.push('TOP10_CONCENTRATION_EXCEEDED');
  } else {
    rules.push({
      id: 'HOLDER_CONCENTRATION',
      label: 'Top-10 Holder Concentration',
      status: 'PASS',
      observed: `${top10Pct}% of supply`,
      threshold: `<= ${policy.maxTop10HolderPct}%`,
      source: 'CoinGecko /tokens/info & /top_holders',
      detail: info?.holderCount
        ? `Distributed across ${info.holderCount.toLocaleString('en-US')} holders.`
        : 'Top-10 holder share is within policy limits.',
    });
  }

  // 6. CoinGecko GT Safety Score & Honeypot Check
  if (info?.isHoneypot) {
    rules.push({
      id: 'TOKEN_SAFETY_SCORE',
      label: 'CoinGecko GT Safety & Honeypot',
      status: 'BLOCK',
      observed: 'HONEYPOT FLAGGED',
      threshold: `GT >= ${policy.minGtScore}, non-honeypot`,
      source: 'CoinGecko /tokens/info',
      detail: 'Token is flagged as a honeypot in CoinGecko on-chain metadata.',
    });
    reasonCodes.push('HONEYPOT_FLAGGED');
  } else if (info?.gtScore === null || info?.gtScore === undefined) {
    rules.push({
      id: 'TOKEN_SAFETY_SCORE',
      label: 'CoinGecko GT Safety & Honeypot',
      status: 'WARN',
      observed: 'Score unavailable',
      threshold: `GT >= ${policy.minGtScore}`,
      source: 'CoinGecko /tokens/info',
      detail: 'CoinGecko GT safety score is not available for this mint.',
    });
    reasonCodes.push('GT_SCORE_MISSING');
  } else if (info.gtScore < policy.minGtScore) {
    rules.push({
      id: 'TOKEN_SAFETY_SCORE',
      label: 'CoinGecko GT Safety & Honeypot',
      status: 'BLOCK',
      observed: `GT ${info.gtScore} / 100`,
      threshold: `>= ${policy.minGtScore} / 100`,
      source: 'CoinGecko /tokens/info',
      detail: `CoinGecko GT safety score (${info.gtScore}) falls below policy minimum (${policy.minGtScore}).`,
    });
    reasonCodes.push('GT_SCORE_TOO_LOW');
  } else {
    rules.push({
      id: 'TOKEN_SAFETY_SCORE',
      label: 'CoinGecko GT Safety & Honeypot',
      status: 'PASS',
      observed: `GT ${info.gtScore} / 100 · Clean`,
      threshold: `>= ${policy.minGtScore} / 100`,
      source: 'CoinGecko /tokens/info',
      detail: `No honeypot flag; CoinGecko GT composite score is ${info.gtScore}/100.`,
    });
  }

  const blockCount = rules.filter((r) => r.status === 'BLOCK').length;
  const warnCount = rules.filter((r) => r.status === 'WARN').length;
  const passCount = rules.filter((r) => r.status === 'PASS').length;

  const verdict = blockCount > 0 ? 'BLOCK' : warnCount > 0 ? 'WARN' : 'ALLOW';

  // Compute max safe order USD (0 if token-level hard structural blocks triggered, else depth/impact bound)
  const structuralBlocks = new Set([
    'INVALID_SPL_MINT',
    'ACTIVE_TOKEN_AUTHORITY',
    'NO_INDEXED_LIQUIDITY',
    'POOL_LIQUIDITY_TOO_LOW',
    'TOP10_CONCENTRATION_EXCEEDED',
    'HONEYPOT_FLAGGED',
    'GT_SCORE_TOO_LOW',
  ]);
  const hasStructuralBlock = reasonCodes.some((c) => structuralBlocks.has(c));
  let maxSafeOrderUsd = 0;
  if (!hasStructuralBlock && topPoolReserveUsd > 0) {
    const impactCapUsd =
      impactBps && impactBps > policy.maxPriceImpactBps && amountUsd > 0
        ? Math.floor((amountUsd * policy.maxPriceImpactBps) / impactBps)
        : maxSafeByDepthUsd;
    maxSafeOrderUsd = Math.max(0, Math.min(maxSafeByDepthUsd, impactCapUsd));
  }

  const policyHash = crypto
    .createHash('sha256')
    .update(canonicalize(policy))
    .digest('hex')
    .slice(0, 16);

  const issuedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + 5 * 60_000).toISOString();
  const receiptId = `rcpt_${crypto.randomBytes(6).toString('hex')}`;

  const receipt = signPolicyReceipt({
    receiptId,
    issuedAt,
    expiresAt,
    chain: 'solana-mainnet',
    inputMint,
    outputMint,
    amountUsd,
    verdict,
    reasonCodes,
    maxSafeOrderUsd,
    policyHash,
  });

  const tokenLabel = info?.symbol ? `${info.symbol} (${info.name || info.symbol})` : `${outputMint.slice(0, 6)}…${outputMint.slice(-4)}`;
  const summaryLine =
    verdict === 'ALLOW'
      ? `ALLOW: $${amountUsd.toLocaleString('en-US')} USDC → ${tokenLabel} passed all 6 pre-sign checks (${impactBps} bps impact, $${Math.round(top5ReserveUsd).toLocaleString('en-US')} liquidity).`
      : verdict === 'WARN'
        ? `WARN: $${amountUsd.toLocaleString('en-US')} USDC → ${tokenLabel} triggered ${warnCount} advisory warning${warnCount > 1 ? 's' : ''} (${reasonCodes.join(', ')}).`
        : `BLOCK: $${amountUsd.toLocaleString('en-US')} USDC → ${tokenLabel} rejected by ${blockCount} hard rule${blockCount > 1 ? 's' : ''} (${reasonCodes.join(', ')}).`;

  return {
    verdict,
    canSign: verdict === 'ALLOW',
    summaryLine,
    reasonCodes,
    maxSafeOrderUsd,
    counts: { pass: passCount, warn: warnCount, block: blockCount },
    token: {
      mint: outputMint,
      symbol: info?.symbol || 'UNKNOWN',
      name: info?.name || 'Unindexed SPL Token',
      priceUsd: topPool?.priceUsd ?? null,
      priceChange24hPct: topPool?.priceChange24hPct ?? null,
      gtScore: info?.gtScore ?? null,
      holderCount: info?.holderCount ?? null,
      top10HolderPct: top10Pct,
      tokenStandard: solanaMint?.tokenStandard || 'Unknown',
      mintAuthority: solanaMint?.mintAuthority ?? null,
      freezeAuthority: solanaMint?.freezeAuthority ?? null,
    },
    liquidity: {
      poolCount: pools.length,
      topPoolName: topPool?.name || null,
      topPoolAddress: topPool?.address || null,
      topPoolReserveUsd: Math.round(topPoolReserveUsd),
      top5ReserveUsd: Math.round(top5ReserveUsd),
      top5Volume24hUsd: Math.round(top5Volume24hUsd),
      orderToDepthPct,
      priceImpactBps: impactBps,
      priceImpactSource: impactSource,
      routeLabels: jupiterQuote?.routeLabels || [],
      recentTradesSummary: cgBundle?.recentTradesSummary || null,
    },
    topHolders: topHolders.slice(0, 5),
    policy,
    rules,
    receipt,
    attribution: ATTRIBUTION,
    attributionUrl: ATTRIBUTION_URL,
  };
}
