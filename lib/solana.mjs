// Live Solana Mainnet RPC mint authority inspector & Jupiter Swap v1 Quote fetcher.

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const SOLANA_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

function getRpcEndpoints() {
  const primary = (process.env.SOLANA_RPC_PRIMARY || 'https://api.mainnet-beta.solana.com').trim();
  const fallback = (process.env.SOLANA_RPC_FALLBACK || 'https://solana-rpc.publicnode.com').trim();
  return [...new Set([primary, fallback].filter(Boolean))];
}

const rpcCache = new Map();
const rpcInFlight = new Map();
const quoteCache = new Map();
const quoteInFlight = new Map();
const QUOTE_CACHE_TTL_MS = 15_000;

export async function fetchSolanaMintOnchain(mint, { forceRefresh = false } = {}) {
  const cached = rpcCache.get(mint);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return {
      data: cached.data,
      proof: {
        provider: 'Solana Mainnet RPC',
        endpoint: 'getAccountInfo(jsonParsed)',
        status: 200,
        latencyMs: 0,
        cached: true,
        fetchedAt: cached.fetchedAt,
      },
    };
  }

  if (rpcInFlight.has(mint)) {
    return rpcInFlight.get(mint);
  }

  const task = (async () => {
    const endpoints = getRpcEndpoints();
    let lastErr = null;
    for (const url of endpoints) {
      const started = Date.now();
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'getAccountInfo',
            params: [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }],
          }),
          signal: AbortSignal.timeout(7_500),
        });
        const latencyMs = Date.now() - started;
        if (!res.ok) throw new Error(`Solana RPC HTTP ${res.status}`);
        const json = await res.json();
        if (json.error) throw new Error(`Solana RPC error ${json.error.code}: ${json.error.message}`);

        const val = json.result?.value;
        if (!val) {
          return {
            data: {
              exists: false,
              isMintAccount: false,
              ownerProgram: null,
              tokenStandard: 'NOT_FOUND',
              mintAuthority: null,
              freezeAuthority: null,
              decimals: null,
              supply: null,
              extensions: [],
            },
            proof: {
              provider: 'Solana Mainnet RPC',
              endpoint: 'getAccountInfo(jsonParsed)',
              status: 200,
              latencyMs,
              cached: false,
              fetchedAt: new Date().toISOString(),
            },
          };
        }

        const owner = val.owner || null;
        const parsed = val.data?.parsed;
        const info = parsed?.info || {};
        const isMintAccount = parsed?.type === 'mint';
        const tokenStandard =
          owner === TOKEN_2022_PROGRAM_ID
            ? 'SPL Token-2022'
            : owner === TOKEN_PROGRAM_ID
              ? 'SPL Token'
              : owner || 'Unknown';
        const extensions = Array.isArray(info.extensions)
          ? info.extensions.map((ext) => ext.extension).filter(Boolean)
          : [];

        const data = {
          exists: true,
          isMintAccount,
          ownerProgram: owner,
          tokenStandard,
          mintAuthority: info.mintAuthority ?? null,
          freezeAuthority: info.freezeAuthority ?? null,
          decimals: Number.isFinite(Number(info.decimals)) ? Number(info.decimals) : null,
          supply: info.supply ?? null,
          extensions,
        };
        const fetchedAt = new Date().toISOString();
        if (rpcCache.size >= 200) {
          const firstKey = rpcCache.keys().next().value;
          if (firstKey !== undefined) rpcCache.delete(firstKey);
        }
        rpcCache.set(mint, { data, expiresAt: Date.now() + 90_000, fetchedAt });

        return {
          data,
          proof: {
            provider: 'Solana Mainnet RPC',
            endpoint: 'getAccountInfo(jsonParsed)',
            status: 200,
            latencyMs,
            cached: false,
            fetchedAt,
          },
        };
      } catch (err) {
        lastErr = err;
      }
    }

    return {
      data: null,
      error: lastErr instanceof Error ? lastErr.message : 'Solana RPC unavailable',
      proof: {
        provider: 'Solana Mainnet RPC',
        endpoint: 'getAccountInfo(jsonParsed)',
        status: 503,
        latencyMs: 0,
        cached: false,
        fetchedAt: new Date().toISOString(),
      },
    };
  })().finally(() => {
    rpcInFlight.delete(mint);
  });

  rpcInFlight.set(mint, task);
  return task;
}

export async function fetchJupiterSwapQuote({ inputMint = USDC_MINT, outputMint, amountUsd, forceRefresh = false }) {
  if (inputMint !== USDC_MINT) {
    throw new Error(`Unsupported inputMint: only Solana USDC (${USDC_MINT}) is supported.`);
  }
  const n = Number(amountUsd);
  if (!Number.isFinite(n) || n < 1 || n > 10_000_000) {
    throw new Error('Invalid amountUsd for Jupiter quote (expected 1..10,000,000 USDC).');
  }
  const quoteBase = (process.env.JUPITER_QUOTE_URL || 'https://lite-api.jup.ag/swap/v1/quote').trim();
  const usdcAtomic = Math.round(n * 1_000_000);
  if (inputMint === outputMint) {
    return {
      data: {
        available: true,
        source: 'identity',
        priceImpactBps: 0,
        routeHops: 0,
        routeLabels: [],
        outAmountRaw: String(usdcAtomic),
      },
      proof: {
        provider: 'Jupiter Swap v1',
        endpoint: '/swap/v1/quote',
        status: 200,
        latencyMs: 0,
        cached: true,
        fetchedAt: new Date().toISOString(),
      },
    };
  }

  const cacheKey = `${inputMint}:${outputMint}:${usdcAtomic}`;
  const hit = quoteCache.get(cacheKey);
  if (!forceRefresh && hit && hit.expiresAt > Date.now()) {
    return {
      data: hit.data,
      proof: {
        provider: 'Jupiter Swap v1',
        endpoint: '/swap/v1/quote',
        status: 200,
        latencyMs: 0,
        cached: true,
        fetchedAt: hit.fetchedAt,
      },
    };
  }
  if (quoteInFlight.has(cacheKey)) {
    return quoteInFlight.get(cacheKey);
  }

  const url = `${quoteBase}?inputMint=${encodeURIComponent(inputMint)}&outputMint=${encodeURIComponent(outputMint)}&amount=${usdcAtomic}&slippageBps=100`;
  const task = (async () => {
    const started = Date.now();
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(7_500),
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        throw new Error(`Jupiter HTTP ${res.status}`);
      }
      const q = await res.json();
      const rawImpact = Number(q.priceImpactPct);
      const priceImpactBps = Number.isFinite(rawImpact)
        ? Math.max(0, Math.round(Math.abs(rawImpact) * 10_000))
        : null;
      const routePlan = Array.isArray(q.routePlan) ? q.routePlan : [];
      const routeLabels = [...new Set(routePlan.map((step) => step?.swapInfo?.label).filter(Boolean))];
      const data = {
        available: true,
        source: 'jupiter_v1',
        priceImpactBps,
        priceImpactPct: Number.isFinite(rawImpact) ? Number((Math.abs(rawImpact) * 100).toFixed(3)) : null,
        routeHops: routePlan.length,
        routeLabels,
        outAmountRaw: q.outAmount || null,
      };
      const fetchedAt = new Date().toISOString();
      if (quoteCache.size >= 200) {
        const firstKey = quoteCache.keys().next().value;
        if (firstKey !== undefined) quoteCache.delete(firstKey);
      }
      quoteCache.set(cacheKey, { data, expiresAt: Date.now() + QUOTE_CACHE_TTL_MS, fetchedAt });
      return {
        data,
        proof: {
          provider: 'Jupiter Swap v1',
          endpoint: '/swap/v1/quote',
          status: 200,
          latencyMs,
          cached: false,
          fetchedAt,
        },
      };
    } catch (err) {
      return {
        data: {
          available: false,
          source: 'unavailable',
          error: err instanceof Error ? err.message : 'Jupiter quote unavailable',
          priceImpactBps: null,
          priceImpactPct: null,
          routeHops: 0,
          routeLabels: [],
          outAmountRaw: null,
        },
        proof: {
          provider: 'Jupiter Swap v1',
          endpoint: '/swap/v1/quote',
          status: 503,
          latencyMs: Date.now() - started,
          cached: false,
          fetchedAt: new Date().toISOString(),
        },
      };
    }
  })().finally(() => {
    quoteInFlight.delete(cacheKey);
  });

  quoteInFlight.set(cacheKey, task);
  return task;
}
