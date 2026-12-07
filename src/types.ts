export interface PolicyConfig {
  maxPriceImpactBps: number;
  maxReferencePriceGapBps: number;
  minPoolLiquidityUsd: number;
  maxOrderToDepthPct: number;
  maxTop10HolderPct: number;
  minGtScore: number;
  requireRevokedAuthorities: boolean;
}

export interface PresetScenario {
  id: string;
  label: string;
  shortLabel: string;
  description: string;
  outputMint: string;
  amountUsd: number;
  expectedDemoOutcome: 'ALLOW' | 'BLOCK' | 'WARN';
}

export interface PolicyRule {
  id: string;
  label: string;
  status: 'PASS' | 'WARN' | 'BLOCK';
  observed: string;
  threshold: string;
  source: string;
  detail: string;
}

export interface SignedReceipt {
  payload: {
    receiptId: string;
    issuedAt: string;
    expiresAt: string;
    chain: string;
    inputMint: string;
    outputMint: string;
    amountUsd: number;
    verdict: 'ALLOW' | 'WARN' | 'BLOCK';
    reasonCodes: string[];
    maxSafeOrderUsd: number;
    policyHash: string;
  };
  algorithm: string;
  signingMode: 'configured' | 'ephemeral';
  signature: string;
}

export interface ApiProof {
  provider: string;
  endpoint: string;
  status: number;
  latencyMs: number;
  cached: boolean;
  staleFallback?: boolean;
  ageMs?: number;
  fetchedAt: string;
}

export interface TradeAuditResult {
  verdict: 'ALLOW' | 'WARN' | 'BLOCK';
  canSign: boolean;
  summaryLine: string;
  reasonCodes: string[];
  maxSafeOrderUsd: number;
  maxSafeOrderIsEstimate?: boolean;
  counts: { pass: number; warn: number; block: number };
  token: {
    mint: string;
    symbol: string;
    name: string;
    priceUsd: number | null;
    priceChange24hPct: number | null;
    gtScore: number | null;
    gtVerified?: boolean;
    honeypotStatus?: 'flagged' | 'clean' | 'unknown';
    holderCount: number | null;
    top10HolderPct: number | null;
    tokenStandard: string;
    mintAuthority: string | null;
    freezeAuthority: string | null;
  };
  liquidity: {
    poolCount: number;
    topPoolName: string | null;
    topPoolAddress: string | null;
    topPoolReserveUsd: number;
    top5ReserveUsd: number;
    top5Volume24hUsd: number;
    orderToDepthPct: number | null;
    priceImpactBps: number | null;
    priceImpactSource: string;
    referencePriceUsd?: number | null;
    executionPriceUsd?: number | null;
    priceGapBps?: number | null;
    routeLabels: string[];
    recentTradesSummary: {
      poolAddress: string;
      sampleSize: number;
      buyCount: number;
      sellCount: number;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
    } | null;
  };
  topHolders: {
    rank: number;
    address: string;
    label: string | null;
    percentage: number;
    valueUsd: number | null;
  }[];
  policy: PolicyConfig;
  rules: PolicyRule[];
  receipt: SignedReceipt;
  attribution: string;
  attributionUrl: string;
  meta: {
    generatedAt: string;
    proofs: ApiProof[];
    upstreamNotes: string[];
  };
}

export interface AuditApiResponse {
  audit: TradeAuditResult;
  mcpWire: {
    endpoint: string;
    request: Record<string, unknown>;
    response: Record<string, unknown>;
  };
}
