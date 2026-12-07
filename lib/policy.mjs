// Deterministic Pre-Sign Trade Policy Engine & HMAC-SHA256 Signed Verdict Receipt Verifier.

import crypto from 'node:crypto';
import { ATTRIBUTION, ATTRIBUTION_URL, MAX_STALE_AGE_MS } from './coingecko.mjs';
import { SOLANA_MINT_RE, USDC_MINT } from './solana.mjs';

export const DEFAULT_POLICY = {
  maxPriceImpactBps: 150,
  maxReferencePriceGapBps: 300,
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
  if (!Number.isFinite(n) || n < 1 || n > 10_000_000) return null;
  const micro = Math.round(n * 1_000_000);
  if (Math.abs(n * 1_000_000 - micro) > 1e-6) return null;
  return micro / 1_000_000;
}

export function normalizePolicy(overrides = {}) {
  const clamp = (val, fallback, min, max) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    maxPriceImpactBps: Math.round(clamp(overrides.maxPriceImpactBps, DEFAULT_POLICY.maxPriceImpactBps, 10, 5000)),
    maxReferencePriceGapBps: Math.round(clamp(overrides.maxReferencePriceGapBps, DEFAULT_POLICY.maxReferencePriceGapBps, 25, 5000)),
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

export function getPolicyHash(policyOverrides = {}) {
  const policy = normalizePolicy(policyOverrides);
  return crypto
    .createHash('sha256')
    .update(canonicalize(policy))
    .digest('hex')
    .slice(0, 16);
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

export function verifyPolicyReceipt(receipt, nowMs = Date.now(), expected = {}) {
  if (!receipt || typeof receipt !== 'object' || !receipt.payload || typeof receipt.signature !== 'string') {
    return {
      valid: false,
      expired: false,
      authorizedToSign: false,
      reason: 'MALFORMED_RECEIPT',
      authorizationReason: 'MALFORMED_RECEIPT',
    };
  }
  const expectedSig = crypto
    .createHmac('sha256', getSigningKey())
    .update(canonicalize(receipt.payload))
    .digest('hex');

  const sigBuf = Buffer.from(receipt.signature, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  const sigMatches = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
  if (!sigMatches) {
    return {
      valid: false,
      expired: false,
      authorizedToSign: false,
      reason: 'INVALID_SIGNATURE',
      authorizationReason: 'INVALID_SIGNATURE',
    };
  }

  const expiresAtMs = Date.parse(receipt.payload.expiresAt || '');
  const expired = Number.isFinite(expiresAtMs) ? nowMs > expiresAtMs : true;
  if (expired) {
    return {
      valid: false,
      expired: true,
      authorizedToSign: false,
      reason: 'RECEIPT_EXPIRED',
      authorizationReason: 'RECEIPT_EXPIRED',
      verdict: receipt.payload.verdict,
      receiptId: receipt.payload.receiptId,
      policyHash: receipt.payload.policyHash,
      expiresAt: receipt.payload.expiresAt,
    };
  }

  const verdict = receipt.payload.verdict;
  let authorizedToSign = verdict === 'ALLOW';
  let authorizationReason = authorizedToSign ? 'AUTHORIZED' : 'VERDICT_NOT_ALLOW';

  if (authorizedToSign && expected && typeof expected === 'object') {
    if (expected.expectedPolicyHash && expected.expectedPolicyHash !== receipt.payload.policyHash) {
      authorizedToSign = false;
      authorizationReason = 'POLICY_HASH_MISMATCH';
    } else if (
      (expected.expectedChain && expected.expectedChain !== receipt.payload.chain) ||
      (expected.expectedInputMint && expected.expectedInputMint !== receipt.payload.inputMint) ||
      (expected.expectedOutputMint && expected.expectedOutputMint !== receipt.payload.outputMint) ||
      (expected.expectedAmountUsd !== undefined &&
        Number(expected.expectedAmountUsd) !== Number(receipt.payload.amountUsd))
    ) {
      authorizedToSign = false;
      authorizationReason = 'TRADE_INTENT_MISMATCH';
    }
  }

  return {
    valid: true,
    expired: false,
    authorizedToSign,
    reason: 'VERIFIED',
    authorizationReason,
    verdict,
    receiptId: receipt.payload.receiptId,
    policyHash: receipt.payload.policyHash,
    expiresAt: receipt.payload.expiresAt,
    trade: {
      chain: receipt.payload.chain,
      inputMint: receipt.payload.inputMint,
      outputMint: receipt.payload.outputMint,
      amountUsd: receipt.payload.amountUsd,
    },
  };
}

export function getTradePriceComparison({ amountUsd, cgBundle, solanaMint, jupiterQuote }) {
  const referencePriceUsd = cgBundle?.simplePriceUsd ?? cgBundle?.pools?.[0]?.priceUsd ?? null;
  const tokenDecimals = solanaMint?.decimals ?? cgBundle?.info?.decimals ?? null;
  let executionPriceUsd = null;
  let priceGapBps = null;

  if (Number.isInteger(tokenDecimals) && tokenDecimals >= 0 && jupiterQuote?.available && jupiterQuote.outAmountRaw) {
    const outTokens = Number(jupiterQuote.outAmountRaw) / (10 ** tokenDecimals);
    if (Number.isFinite(outTokens) && outTokens > 0) {
      const price = amountUsd / outTokens;
      if (Number.isFinite(price) && price > 0) executionPriceUsd = price;
    }
  }

  if (executionPriceUsd !== null && Number.isFinite(referencePriceUsd) && referencePriceUsd > 0) {
    const gap = Math.round(((executionPriceUsd - referencePriceUsd) / referencePriceUsd) * 10_000);
    if (Number.isFinite(gap)) priceGapBps = gap || 0;
  }
  return { referencePriceUsd, executionPriceUsd, priceGapBps };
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

  // Derive top-10 concentration from CoinGecko /info distribution, falling back to /top_holders sum
  const hasInfoTop10 = info?.top10DistributionPct !== null && info?.top10DistributionPct !== undefined;
  const top10Pct = hasInfoTop10
    ? info.top10DistributionPct
    : topHolders.length > 0
      ? Number(topHolders.reduce((s, h) => s + Number(h.percentage || 0), 0).toFixed(2))
      : null;
  const top10Source = hasInfoTop10 ? 'CoinGecko /tokens/info' : 'CoinGecko /top_holders (fallback)';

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

  // 3. Order Size vs Deepest Pool Depth (compare unrounded raw ratio; round only for display)
  const orderToDepthPctRaw = topPoolReserveUsd > 0 ? (amountUsd / topPoolReserveUsd) * 100 : null;
  const orderToDepthPct =
    orderToDepthPctRaw !== null ? Number(orderToDepthPctRaw.toFixed(2)) : null;
  const orderToDepthExceeds =
    orderToDepthPctRaw !== null && orderToDepthPctRaw > policy.maxOrderToDepthPct;
  const orderToDepthLabel =
    orderToDepthPctRaw === null
      ? null
      : orderToDepthExceeds && orderToDepthPct <= policy.maxOrderToDepthPct
        ? orderToDepthPctRaw.toFixed(4)
        : String(orderToDepthPct);
  const maxSafeByDepthUsd =
    topPoolReserveUsd > 0 ? Math.floor((topPoolReserveUsd * policy.maxOrderToDepthPct) / 100) : 0;

  if (orderToDepthPctRaw === null) {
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
  } else if (orderToDepthExceeds) {
    rules.push({
      id: 'ORDER_DEPTH_RATIO',
      label: 'Order Size vs Top Pool Depth',
      status: 'BLOCK',
      observed: `${orderToDepthLabel}% ($${Math.round(amountUsd).toLocaleString('en-US')} / $${Math.round(topPoolReserveUsd).toLocaleString('en-US')})`,
      threshold: `<= ${policy.maxOrderToDepthPct}%`,
      source: 'CoinGecko /tokens/pools',
      detail: `Order consumes ${orderToDepthLabel}% of the deepest pool; split or cap near est. $${maxSafeByDepthUsd.toLocaleString('en-US')} and re-audit.`,
    });
    reasonCodes.push('ORDER_EXCEEDS_POOL_DEPTH');
  } else {
    rules.push({
      id: 'ORDER_DEPTH_RATIO',
      label: 'Order Size vs Top Pool Depth',
      status: 'PASS',
      observed: `${orderToDepthLabel}% of deepest pool`,
      threshold: `<= ${policy.maxOrderToDepthPct}%`,
      source: 'CoinGecko /tokens/pools',
      detail: `Order size sits within safe depth cap (est. max ~$${maxSafeByDepthUsd.toLocaleString('en-US')} under current policy).`,
    });
  }

  // 4. Live execution impact and price gap vs CoinGecko
  const { referencePriceUsd, executionPriceUsd, priceGapBps } =
    getTradePriceComparison({ amountUsd, cgBundle, solanaMint, jupiterQuote });
  let impactBps = jupiterQuote?.available ? (jupiterQuote.priceImpactBps ?? null) : null;
  const impactSource = impactBps !== null
    ? `Jupiter Swap v1 (${jupiterQuote.routeHops} hop${jupiterQuote.routeHops === 1 ? '' : 's'})`
    : 'Estimated AMM (Jupiter unavailable)';
  let impactEstimated = false;

  if (impactBps === null && topPoolReserveUsd > 0) {
    // Constant-product x*y=k single-pool conservative upper bound: impact ~= order / (2 * reserve)
    impactBps = Math.round((amountUsd / (2 * topPoolReserveUsd)) * 10_000);
    impactEstimated = true;
  }

  const impactExceeded = impactBps !== null && impactBps > policy.maxPriceImpactBps;
  const priceGapExceeded =
    !impactEstimated && priceGapBps !== null && priceGapBps > policy.maxReferencePriceGapBps;
  const baseDislocationBps = priceGapBps !== null && impactBps !== null ? priceGapBps - impactBps : null;
  const impactBlocks = impactBps === null || impactExceeded || priceGapExceeded;
  const impactDetails = [];
  let impactObserved = 'Unroutable / No quote';
  if (impactBps === null) {
    reasonCodes.push('EXECUTION_UNROUTABLE');
    impactDetails.push('Neither Jupiter quote nor pool depth estimate is available for this route.');
  } else if (impactExceeded) {
    reasonCodes.push('PRICE_IMPACT_EXCEEDED');
    impactObserved = `${impactBps} bps (${(impactBps / 100).toFixed(2)}%)${impactEstimated ? ' est.' : ''}`;
    impactDetails.push(`Price impact of ${impactBps} bps exceeds the ${policy.maxPriceImpactBps} bps ceiling.`);
  } else if (impactEstimated) {
    reasonCodes.push('JUPITER_QUOTE_UNAVAILABLE');
    impactObserved = `~${impactBps} bps (AMM estimate)`;
    impactDetails.push('Jupiter live quote was unreachable; AMM estimate is below ceiling but unconfirmed.');
  } else {
    impactObserved = `${impactBps} bps (${(impactBps / 100).toFixed(2)}%)`;
    impactDetails.push(jupiterQuote.routeLabels?.length > 0
      ? `Live Jupiter route via ${jupiterQuote.routeLabels.slice(0, 3).join(' → ')}.`
      : 'Live Jupiter execution impact stays within the allowed ceiling.');
  }
  if (priceGapExceeded) {
    reasonCodes.push('COINGECKO_PRICE_GAP_EXCEEDED');
    impactDetails.push(`Execution price exceeds the CoinGecko reference by more than ${policy.maxReferencePriceGapBps} bps.`);
  }
  const hasPriceGap = priceGapBps !== null;
  if (hasPriceGap) {
    impactDetails.push(`Execution price $${executionPriceUsd.toPrecision(6)} vs CoinGecko spot $${referencePriceUsd.toPrecision(6)} per token.`);
  }
  rules.push({
    id: 'EXECUTION_IMPACT',
    label: 'Executable Impact & CG Price Gap',
    status: impactBlocks ? 'BLOCK' : impactEstimated ? 'WARN' : 'PASS',
    observed: hasPriceGap
      ? `${impactBps} bps · ${priceGapBps >= 0 ? '+' : ''}${priceGapBps} bps vs CG`
      : impactObserved,
    threshold: hasPriceGap
      ? `<= ${policy.maxPriceImpactBps} bps · <= +${policy.maxReferencePriceGapBps} bps gap`
      : `<= ${policy.maxPriceImpactBps} bps`,
    source: hasPriceGap ? `${impactSource} + CG Spot` : impactBps === null ? 'Jupiter Swap v1' : impactSource,
    detail: impactDetails.join(' '),
  });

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
      source: top10Source,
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
      source: top10Source,
      detail: info?.holderCount
        ? `Distributed across ${info.holderCount.toLocaleString('en-US')} holders.`
        : 'Top-10 holder share is within policy limits.',
    });
  }

  // 6. CoinGecko GT Safety Score & Tri-State Honeypot Check
  const honeypotStatus =
    info?.honeypotStatus ||
    (info?.isHoneypot === true ? 'flagged' : info?.isHoneypot === false ? 'clean' : 'unknown');

  if (honeypotStatus === 'flagged') {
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
  } else if (honeypotStatus === 'unknown' && !info.gtVerified) {
    rules.push({
      id: 'TOKEN_SAFETY_SCORE',
      label: 'CoinGecko GT Safety & Honeypot',
      status: 'WARN',
      observed: `GT ${info.gtScore} / 100 · Honeypot unknown`,
      threshold: `>= ${policy.minGtScore} / 100, verified`,
      source: 'CoinGecko /tokens/info',
      detail: 'CoinGecko reports is_honeypot="unknown" and token is not GT-verified; manual review required before signing.',
    });
    reasonCodes.push('HONEYPOT_UNVERIFIED');
  } else if (honeypotStatus === 'unknown' && info.gtVerified) {
    rules.push({
      id: 'TOKEN_SAFETY_SCORE',
      label: 'CoinGecko GT Safety & Honeypot',
      status: 'PASS',
      observed: `GT ${info.gtScore} / 100 · GT Verified`,
      threshold: `>= ${policy.minGtScore} / 100`,
      source: 'CoinGecko /tokens/info',
      detail: `Token is CoinGecko GT-verified (${info.gtScore}/100). SPL is_honeypot field is "unknown"; mint/freeze authorities checked on-chain.`,
    });
  } else {
    rules.push({
      id: 'TOKEN_SAFETY_SCORE',
      label: 'CoinGecko GT Safety & Honeypot',
      status: 'PASS',
      observed: `GT ${info.gtScore} / 100 · Non-honeypot`,
      threshold: `>= ${policy.minGtScore} / 100`,
      source: 'CoinGecko /tokens/info',
      detail: `Explicitly marked non-honeypot; CoinGecko GT composite score is ${info.gtScore}/100.`,
    });
  }

  // Freshness guardrail: never issue ALLOW from stale fallback cache older than MAX_STALE_AGE_MS
  const decisionProofs = (Array.isArray(cgBundle?.proofs) ? cgBundle.proofs : []).filter(
    (p) => p && typeof p.endpoint === 'string' && !p.endpoint.endsWith('/trades'),
  );
  const expiredStaleProofs = decisionProofs.filter((p) => {
    if (!p.staleFallback) return false;
    const ageMs = Number.isFinite(p.ageMs)
      ? p.ageMs
      : Number.isFinite(Date.parse(p.fetchedAt || ''))
        ? Math.max(0, nowMs - Date.parse(p.fetchedAt))
        : Infinity;
    return ageMs > MAX_STALE_AGE_MS;
  });
  if (expiredStaleProofs.length > 0) {
    const oldestMin = Math.max(
      1,
      Math.round(
        Math.max(
          ...expiredStaleProofs.map((p) =>
            Number.isFinite(p.ageMs)
              ? p.ageMs
              : Math.max(0, nowMs - Date.parse(p.fetchedAt || '')),
          ),
        ) / 60_000,
      ),
    );
    rules.push({
      id: 'DATA_FRESHNESS',
      label: 'Upstream Data Freshness',
      status: 'WARN',
      observed: `Stale fallback (${oldestMin}m old)`,
      threshold: `<= ${Math.round(MAX_STALE_AGE_MS / 60_000)}m max age`,
      source: 'CoinGecko API Cache',
      detail: `Decision inputs fell back to stale cache older than ${Math.round(MAX_STALE_AGE_MS / 60_000)} minutes; ALLOW receipt suppressed.`,
    });
    reasonCodes.push('STALE_UPSTREAM_DATA');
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
  // A smaller order can reduce its own impact, but cannot fix the baseline price gap.
  const hasStructuralBlock =
    (baseDislocationBps !== null && baseDislocationBps > policy.maxReferencePriceGapBps) ||
    reasonCodes.some((c) => structuralBlocks.has(c));
  let maxSafeOrderUsd = 0;
  if (!hasStructuralBlock && topPoolReserveUsd > 0) {
    const effectiveMaxImpactBps =
      baseDislocationBps !== null
        ? Math.min(
            policy.maxPriceImpactBps,
            Math.max(0, policy.maxReferencePriceGapBps - Math.max(0, baseDislocationBps)),
          )
        : policy.maxPriceImpactBps;
    const impactCapUsd =
      impactBps && impactBps > effectiveMaxImpactBps && amountUsd > 0
        ? Math.floor((amountUsd * effectiveMaxImpactBps) / impactBps)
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
    maxSafeOrderIsEstimate: true,
    counts: { pass: passCount, warn: warnCount, block: blockCount },
    token: {
      mint: outputMint,
      symbol: info?.symbol || 'UNKNOWN',
      name: info?.name || 'Unindexed SPL Token',
      priceUsd: referencePriceUsd,
      priceChange24hPct: topPool?.priceChange24hPct ?? null,
      gtScore: info?.gtScore ?? null,
      gtVerified: Boolean(info?.gtVerified),
      honeypotStatus,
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
      referencePriceUsd,
      executionPriceUsd,
      priceGapBps,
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
