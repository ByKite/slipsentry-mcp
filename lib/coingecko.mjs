// Server-side CoinGecko On-Chain API client for Solana token liquidity, top holders, pool trades, and safety signals.

export const ATTRIBUTION = 'Data by CoinGecko API';
export const ATTRIBUTION_URL = 'https://www.coingecko.com/en/api';

export const MAX_STALE_AGE_MS = 10 * 60_000;
const MAX_CACHE_ENTRIES = 260;
const MIN_REFRESH_COOLDOWN_MS = 12_000;
const cache = new Map();
const inFlight = new Map();

const stats = {
  liveCalls: 0,
  cacheHits: 0,
  errors: 0,
  lastCallAt: null,
};

function getConfig() {
  const apiKey = (process.env.COINGECKO_API_KEY || '').trim();
  const tier = (process.env.COINGECKO_TIER || 'pro').toLowerCase() === 'demo' ? 'demo' : 'pro';
  const baseUrl =
    tier === 'demo' ? 'https://api.coingecko.com/api/v3' : 'https://pro-api.coingecko.com/api/v3';
  const headerName = tier === 'demo' ? 'x-cg-demo-api-key' : 'x-cg-pro-api-key';
  return { apiKey, tier, baseUrl, headerName };
}

export function getCoinGeckoHealth() {
  const cfg = getConfig();
  return {
    configured: Boolean(cfg.apiKey),
    tier: cfg.tier,
    cacheEntries: cache.size,
    liveCalls: stats.liveCalls,
    cacheHits: stats.cacheHits,
    errors: stats.errors,
    lastCallAt: stats.lastCallAt,
  };
}

function setCacheBounded(key, data, ttlMs) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  const now = Date.now();
  cache.set(key, {
    data,
    expiresAt: now + ttlMs,
    fetchedAtMs: now,
    fetchedAt: new Date(now).toISOString(),
  });
}

async function cgFetchJson(path, { ttlMs = 60_000, timeoutMs = 10_000, forceRefresh = false } = {}) {
  const cfg = getConfig();
  const hit = cache.get(path) || null;
  const now = Date.now();
  const blockedByCooldown = Boolean(forceRefresh && hit && now - hit.fetchedAtMs < MIN_REFRESH_COOLDOWN_MS);
  if (hit && hit.expiresAt > now && (!forceRefresh || blockedByCooldown)) {
    stats.cacheHits += 1;
    return {
      data: hit.data,
      proof: {
        provider: 'CoinGecko API',
        endpoint: path.split('?')[0],
        status: 200,
        latencyMs: 0,
        cached: true,
        fetchedAt: hit.fetchedAt,
      },
    };
  }

  if (inFlight.has(path)) {
    return inFlight.get(path);
  }

  const headers = { Accept: 'application/json' };
  if (cfg.apiKey) headers[cfg.headerName] = cfg.apiKey;

  const task = (async () => {
    const started = Date.now();
    try {
      const res = await fetch(`${cfg.baseUrl}${path}`, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - started;
      stats.liveCalls += 1;
      stats.lastCallAt = new Date().toISOString();

      if (!res.ok) {
        stats.errors += 1;
        throw new Error(`CoinGecko HTTP ${res.status} on ${path.split('?')[0]}`);
      }
      const data = await res.json();
      setCacheBounded(path, data, ttlMs);
      return {
        data,
        proof: {
          provider: 'CoinGecko API',
          endpoint: path.split('?')[0],
          status: res.status,
          latencyMs,
          cached: false,
          fetchedAt: stats.lastCallAt,
        },
      };
    } catch (err) {
      stats.errors += 1;
      if (hit) {
        return {
          data: hit.data,
          proof: {
            provider: 'CoinGecko API',
            endpoint: path.split('?')[0],
            status: 200,
            latencyMs: Date.now() - started,
            cached: true,
            staleFallback: true,
            ageMs: Date.now() - hit.fetchedAtMs,
            fetchedAt: hit.fetchedAt,
          },
        };
      }
      throw err;
    } finally {
      inFlight.delete(path);
    }
  })();

  inFlight.set(path, task);
  return task;
}

export async function fetchSolanaTokenAuditBundle(mint, { forceRefresh = false } = {}) {
  const safeMint = encodeURIComponent(mint);
  const [infoRes, poolsRes, holdersRes, priceRes] = await Promise.allSettled([
    cgFetchJson(`/onchain/networks/solana/tokens/${safeMint}/info`, { ttlMs: 90_000, forceRefresh }),
    cgFetchJson(`/onchain/networks/solana/tokens/${safeMint}/pools?page=1`, { ttlMs: 45_000, forceRefresh }),
    cgFetchJson(`/onchain/networks/solana/tokens/${safeMint}/top_holders`, { ttlMs: 90_000, forceRefresh }),
    cgFetchJson(`/onchain/simple/networks/solana/token_price/${safeMint}`, { ttlMs: 45_000, forceRefresh }),
  ]);

  const proofs = [];
  const errors = [];

  let info = null;
  if (infoRes.status === 'fulfilled') {
    proofs.push(infoRes.value.proof);
    const a = infoRes.value.data?.data?.attributes || {};
    const dist = a.holders?.distribution_percentage || {};
    const rawHp = a.is_honeypot;
    const honeypotStatus =
      rawHp === true || rawHp === 'yes' || rawHp === 'true'
        ? 'flagged'
        : rawHp === false || rawHp === 'no' || rawHp === 'false'
          ? 'clean'
          : 'unknown';
    info = {
      address: a.address || mint,
      name: a.name || null,
      symbol: a.symbol || null,
      decimals: a.decimals != null && Number.isFinite(Number(a.decimals)) ? Number(a.decimals) : null,
      coingeckoCoinId: a.coingecko_coin_id || null,
      gtScore: Number.isFinite(Number(a.gt_score)) ? Number(Number(a.gt_score).toFixed(2)) : null,
      gtVerified: Boolean(a.gt_verified),
      honeypotStatus,
      isHoneypot: honeypotStatus === 'flagged',
      mintAuthorityCg: a.mint_authority ?? null,
      freezeAuthorityCg: a.freeze_authority ?? null,
      developerHoldingPct:
        a.developer_holding_percentage !== null &&
        a.developer_holding_percentage !== undefined &&
        Number.isFinite(Number(a.developer_holding_percentage))
          ? Number(Number(a.developer_holding_percentage).toFixed(2))
          : null,
      holderCount: Number.isFinite(Number(a.holders?.count)) ? Number(a.holders.count) : null,
      top10DistributionPct:
        dist.top_10 !== undefined && Number.isFinite(Number(dist.top_10))
          ? Number(Number(dist.top_10).toFixed(2))
          : null,
      holdersLastUpdated: a.holders?.last_updated || null,
    };
  } else {
    errors.push(`CoinGecko token info unavailable (${infoRes.reason?.message || 'error'})`);
  }

  let pools = [];
  if (poolsRes.status === 'fulfilled') {
    proofs.push(poolsRes.value.proof);
    const list = Array.isArray(poolsRes.value.data?.data) ? poolsRes.value.data.data : [];
    const tokenId = `solana_${mint}`;
    pools = list.map((p) => {
      const a = p?.attributes || {};
      const tx24 = a.transactions?.h24 || {};
      const targetIsQuote =
        p?.relationships?.quote_token?.data?.id === tokenId &&
        p?.relationships?.base_token?.data?.id !== tokenId;
      return {
        address: a.address || '',
        name: a.name || 'Solana DEX Pool',
        dex: p?.relationships?.dex?.data?.id || 'solana-dex',
        reserveUsd: Number(a.reserve_in_usd || 0),
        volume24hUsd: Number(a.volume_usd?.h24 || 0),
        priceUsd: Number((targetIsQuote ? a.quote_token_price_usd : a.base_token_price_usd) || 0) || null,
        priceChange24hPct: Number.isFinite(Number(a.price_change_percentage?.h24))
          ? Number(a.price_change_percentage.h24)
          : null,
        buys24h: Number(tx24.buys || 0),
        sells24h: Number(tx24.sells || 0),
        uniqueTraders24h: Number(tx24.unique_traders || 0),
      };
    });
    pools.sort((a, b) => b.reserveUsd - a.reserveUsd);
  } else {
    errors.push(`CoinGecko pools unavailable (${poolsRes.reason?.message || 'error'})`);
  }

  let topHolders = [];
  if (holdersRes.status === 'fulfilled') {
    proofs.push(holdersRes.value.proof);
    const rawHolders = Array.isArray(holdersRes.value.data?.data?.attributes?.holders)
      ? holdersRes.value.data.data.attributes.holders
      : [];
    topHolders = rawHolders.slice(0, 10).map((h) => ({
      rank: Number(h.rank || 0),
      address: String(h.address || ''),
      label: h.label || null,
      percentage: Number.isFinite(Number(h.percentage)) ? Number(Number(h.percentage).toFixed(2)) : 0,
      valueUsd: Number.isFinite(Number(h.value)) ? Number(h.value) : null,
    }));
  } else {
    errors.push(`CoinGecko top holders unavailable (${holdersRes.reason?.message || 'error'})`);
  }

  let simplePriceUsd = null;
  if (priceRes.status === 'fulfilled') {
    proofs.push(priceRes.value.proof);
    const prices = priceRes.value.data?.data?.attributes?.token_prices || {};
    const matchedMint = Object.hasOwn(prices, mint)
      ? mint
      : Object.keys(prices).find((address) => address.toLowerCase() === mint.toLowerCase());
    const rawPrice = matchedMint === undefined ? null : prices[matchedMint];
    if (typeof rawPrice === 'number' || typeof rawPrice === 'string') {
      const price = Number(rawPrice);
      if (Number.isFinite(price) && price > 0) simplePriceUsd = price;
    }
  } else {
    errors.push(`CoinGecko simple token price unavailable (${priceRes.reason?.message || 'error'})`);
  }

  // Fetch recent pool trades for top liquid pool if available (gives live buy/sell flow signal)
  let recentTradesSummary = null;
  if (pools[0]?.address) {
    try {
      const tradesRes = await cgFetchJson(
        `/onchain/networks/solana/pools/${encodeURIComponent(pools[0].address)}/trades`,
        { ttlMs: 30_000, forceRefresh },
      );
      proofs.push(tradesRes.proof);
      const tList = Array.isArray(tradesRes.data?.data) ? tradesRes.data.data : [];
      let buyVol = 0;
      let sellVol = 0;
      let buyCount = 0;
      let sellCount = 0;
      for (const item of tList) {
        const attr = item?.attributes || {};
        const vol = Number(attr.volume_in_usd || 0);
        if (attr.kind === 'buy') {
          buyCount += 1;
          buyVol += vol;
        } else if (attr.kind === 'sell') {
          sellCount += 1;
          sellVol += vol;
        }
      }
      recentTradesSummary = {
        poolAddress: pools[0].address,
        sampleSize: tList.length,
        buyCount,
        sellCount,
        buyVolumeUsd: Number(buyVol.toFixed(2)),
        sellVolumeUsd: Number(sellVol.toFixed(2)),
      };
    } catch {
      // Optional enrichment; pool-level 24h metrics still present
    }
  }

  return {
    info,
    pools,
    topHolders,
    simplePriceUsd,
    recentTradesSummary,
    proofs,
    errors,
  };
}
