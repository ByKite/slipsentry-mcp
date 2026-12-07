import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Database,
  ExternalLink,
  Play,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
} from 'lucide-react';
import { Toaster, toast } from 'sonner';
import { ProofDrawer } from './components/ProofDrawer';
import { WireDrawer } from './components/WireDrawer';
import type { AuditApiResponse, PolicyConfig, PresetScenario } from './types';

const FALLBACK_PRESETS: PresetScenario[] = [
  {
    id: 'oversized-wif',
    label: 'Oversized $100k → WIF',
    shortLabel: '$100k → WIF',
    description: 'Large market buy exceeding 2% top-pool depth cap',
    outputMint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
    amountUsd: 100000,
    expectedDemoOutcome: 'BLOCK',
  },
  {
    id: 'safe-wif',
    label: 'Safe $1k → WIF',
    shortLabel: '$1k → WIF',
    description: 'Routine blue-chip order with revoked authorities & healthy depth',
    outputMint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
    amountUsd: 1000,
    expectedDemoOutcome: 'ALLOW',
  },
  {
    id: 'whale-trump',
    label: 'Whale Cap $2k → TRUMP',
    shortLabel: '$2k → TRUMP',
    description: 'Small order blocked by Top-10 holder concentration (>85%)',
    outputMint: '6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN',
    amountUsd: 2000,
    expectedDemoOutcome: 'BLOCK',
  },
  {
    id: 'thin-bonk',
    label: 'Thin Pool $25k → BONK',
    shortLabel: '$25k → BONK',
    description: 'Mid-size buy hitting top-pool reserve ratio limit',
    outputMint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
    amountUsd: 25000,
    expectedDemoOutcome: 'BLOCK',
  },
];

const DEFAULT_POLICY: PolicyConfig = {
  maxPriceImpactBps: 150,
  maxReferencePriceGapBps: 300,
  minPoolLiquidityUsd: 250000,
  maxOrderToDepthPct: 2.0,
  maxTop10HolderPct: 60.0,
  minGtScore: 55.0,
  requireRevokedAuthorities: true,
};

function fmtUsd(val: number | null) {
  if (val === null || !Number.isFinite(val)) return '—';
  if (val >= 1e6) return `$${(val / 1e6).toFixed(2)}M`;
  if (val >= 1e3) return `$${(val / 1e3).toFixed(1)}K`;
  return `$${val.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
}

export function App() {
  const [presets, setPresets] = useState<PresetScenario[]>(FALLBACK_PRESETS);
  const [mcpEndpoint, setMcpEndpoint] = useState<string>('https://slipsentry.thecode.blog/mcp');
  const [activePresetId, setActivePresetId] = useState<string>('oversized-wif');

  const [mintInput, setMintInput] = useState<string>(FALLBACK_PRESETS[0].outputMint);
  const [amountInput, setAmountInput] = useState<string>(String(FALLBACK_PRESETS[0].amountUsd));
  const [policy, setPolicy] = useState<PolicyConfig>(DEFAULT_POLICY);
  const [policyOpen, setPolicyOpen] = useState<boolean>(false);

  const [result, setResult] = useState<AuditApiResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [wireOpen, setWireOpen] = useState<boolean>(false);
  const [proofOpen, setProofOpen] = useState<boolean>(false);

  const reqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const runAudit = useCallback(
    async (targetMint: string, targetUsd: number, targetPolicy: PolicyConfig) => {
      const reqId = ++reqRef.current;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      setResult(null);
      setWireOpen(false);
      setProofOpen(false);
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetch('/api/audit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            outputMint: targetMint.trim(),
            amountUsd: targetUsd,
            policy: targetPolicy,
          }),
          signal: ctrl.signal,
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
        if (reqId !== reqRef.current) return;
        setResult(json);
      } catch (err) {
        if (ctrl.signal.aborted || reqId !== reqRef.current) return;
        setResult(null);
        setErrorMsg(err instanceof Error ? err.message : 'Unable to complete pre-sign audit');
      } finally {
        if (reqId === reqRef.current) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    fetch('/api/presets')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.presets?.length) setPresets(d.presets);
        if (d?.mcpEndpoint) setMcpEndpoint(d.mcpEndpoint);
      })
      .catch(() => {});
    runAudit(FALLBACK_PRESETS[0].outputMint, FALLBACK_PRESETS[0].amountUsd, DEFAULT_POLICY);
    return () => abortRef.current?.abort();
  }, [runAudit]);

  function handleSelectPreset(p: PresetScenario) {
    setActivePresetId(p.id);
    setMintInput(p.outputMint);
    setAmountInput(String(p.amountUsd));
    runAudit(p.outputMint, p.amountUsd, policy);
  }

  function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    const num = Number(amountInput);
    if (!Number.isFinite(num) || num < 1 || num > 10_000_000) {
      toast.error('Enter a USDC order size between $1 and $10,000,000');
      return;
    }
    setActivePresetId('custom');
    runAudit(mintInput, num, policy);
  }

  const audit = result?.audit || null;

  return (
    <div className="flex min-h-screen flex-col bg-[#ffffff] text-[#09090b]">
      <Toaster position="bottom-right" />

      {/* Minimal Monochrome Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[#e4e4e7] bg-[#ffffff]/95 backdrop-blur-sm">
        <div className="mx-auto flex min-h-[54px] max-w-[1160px] flex-wrap items-center justify-between gap-3 px-5 py-2">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <img src="/favicon.svg" alt="" width={20} height={20} className="block h-5 w-5" />
              <span className="text-[15px] font-semibold tracking-[-0.02em] text-[#09090b]">
                SlipSentry MCP
              </span>
            </div>

            <nav aria-label="Live adversarial presets" className="inline-flex flex-wrap rounded-md border border-[#e4e4e7] bg-[#fafafa] p-0.5 text-[12px]">
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handleSelectPreset(p)}
                  className={`pressable rounded px-2.5 py-1 font-mono-num text-[11.5px] ${
                    activePresetId === p.id
                      ? 'bg-[#09090b] font-medium text-[#ffffff]'
                      : 'text-[#52525b] hover:text-[#09090b]'
                  }`}
                >
                  {p.shortLabel}
                </button>
              ))}
            </nav>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setWireOpen(true)}
              disabled={!result}
              className="pressable inline-flex items-center gap-1.5 rounded-md bg-[#09090b] px-3 py-1.5 text-[12px] font-medium text-[#ffffff] hover:bg-[#27272a] disabled:opacity-50"
            >
              <Terminal className="h-3.5 w-3.5" />
              <span>MCP Wire &amp; Config</span>
            </button>

            <a
              href="https://www.coingecko.com/en/api"
              target="_blank"
              rel="noreferrer"
              className="hidden items-center gap-1 text-[12px] text-[#71717a] hover:text-[#09090b] lg:inline-flex"
            >
              <span>Data by CoinGecko API</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1160px] flex-1 px-5 py-4">
        {/* Compact Console Heading */}
        <div className="mb-3.5 flex flex-col justify-between gap-2 sm:flex-row sm:items-end">
          <div>
            <h1 className="m-0 text-[21px] font-semibold leading-[1.2] tracking-[-0.025em] text-[#09090b]">
              Autonomous Solana Pre-Sign Trade Guardrail
            </h1>
            <p className="mt-1 mb-0 text-[13px] text-[#52525b]">
              {audit
                ? audit.summaryLine
                : 'Running MCP tools/call (audit_solana_trade) against CoinGecko On-Chain API, Solana RPC, and Jupiter v1…'}
            </p>
          </div>
          <div className="shrink-0 font-mono-num text-[11.5px] text-[#71717a]">
            POST /mcp · JSON-RPC 2.0 · stdio &amp; HTTP
          </div>
        </div>

        {errorMsg && (
          <div className="mb-4 rounded-md border border-[#e4e4e7] bg-[#fafafa] px-4 py-3 text-[13px] text-[#b91c1c]">
            {errorMsg}
          </div>
        )}

        {/* Unified Guardrail Sheet */}
        <section
          data-primary-surface="true"
          className="overflow-hidden rounded-lg border border-[#e4e4e7] bg-[#ffffff]"
        >
          {/* Inline Audit Runner Bar */}
          <form
            onSubmit={handleFormSubmit}
            className="flex flex-wrap items-center gap-2 border-b border-[#e4e4e7] bg-[#fafafa] px-4 py-2.5"
          >
            <input
              type="text"
              value={mintInput}
              onChange={(e) => setMintInput(e.target.value)}
              aria-label="Solana SPL token mint address"
              placeholder="Solana SPL mint address…"
              className="min-w-[240px] flex-1 rounded-md border border-[#d4d4d8] bg-[#ffffff] px-3 py-1.5 font-mono-num text-[12px] text-[#09090b] outline-none focus:border-[#09090b]"
            />
            <div className="flex items-center rounded-md border border-[#d4d4d8] bg-[#ffffff] px-2.5 py-1.5">
              <span className="mr-1 font-mono-num text-[12px] text-[#71717a]">$</span>
              <input
                type="number"
                min={1}
                max={10000000}
                step="any"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                aria-label="Order size in USD"
                className="w-[92px] border-0 bg-transparent p-0 font-mono-num text-[12px] text-[#09090b] outline-none"
              />
              <span className="ml-1 font-mono-num text-[11px] text-[#71717a]">USDC</span>
            </div>

            <button
              type="button"
              onClick={() => setPolicyOpen((o) => !o)}
              className="pressable inline-flex items-center gap-1.5 rounded-md border border-[#d4d4d8] bg-[#ffffff] px-2.5 py-1.5 text-[12px] font-medium text-[#09090b] hover:bg-[#f4f4f5]"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-[#52525b]" />
              <span>Policy</span>
            </button>

            <button
              type="submit"
              disabled={loading}
              className="pressable inline-flex items-center gap-1.5 rounded-md bg-[#09090b] px-3 py-1.5 text-[12px] font-medium text-[#ffffff] hover:bg-[#27272a] disabled:opacity-50"
            >
              <Play className="h-3 w-3" />
              <span>{loading ? 'Auditing…' : 'Run MCP Audit'}</span>
            </button>
          </form>

          {/* Optional Expandable Policy Threshold Bar */}
          {policyOpen && (
            <div className="grid grid-cols-2 gap-3 border-b border-[#e4e4e7] bg-[#ffffff] px-4 py-3 text-[12px] sm:grid-cols-7">
              <label className="block">
                <span className="text-[11px] text-[#71717a]">Max Impact (bps)</span>
                <input
                  type="number"
                  value={policy.maxPriceImpactBps}
                  onChange={(e) => setPolicy({ ...policy, maxPriceImpactBps: Number(e.target.value) })}
                  className="mt-1 w-full rounded border border-[#d4d4d8] px-2 py-1 font-mono-num text-[12px]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#71717a]">Max CG Gap (bps)</span>
                <input
                  type="number"
                  value={policy.maxReferencePriceGapBps}
                  onChange={(e) =>
                    setPolicy({ ...policy, maxReferencePriceGapBps: Number(e.target.value) })
                  }
                  className="mt-1 w-full rounded border border-[#d4d4d8] px-2 py-1 font-mono-num text-[12px]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#71717a]">Min Pool USD</span>
                <input
                  type="number"
                  value={policy.minPoolLiquidityUsd}
                  onChange={(e) => setPolicy({ ...policy, minPoolLiquidityUsd: Number(e.target.value) })}
                  className="mt-1 w-full rounded border border-[#d4d4d8] px-2 py-1 font-mono-num text-[12px]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#71717a]">Max Depth %</span>
                <input
                  type="number"
                  step="0.5"
                  value={policy.maxOrderToDepthPct}
                  onChange={(e) => setPolicy({ ...policy, maxOrderToDepthPct: Number(e.target.value) })}
                  className="mt-1 w-full rounded border border-[#d4d4d8] px-2 py-1 font-mono-num text-[12px]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#71717a]">Max Top-10 %</span>
                <input
                  type="number"
                  value={policy.maxTop10HolderPct}
                  onChange={(e) => setPolicy({ ...policy, maxTop10HolderPct: Number(e.target.value) })}
                  className="mt-1 w-full rounded border border-[#d4d4d8] px-2 py-1 font-mono-num text-[12px]"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-[#71717a]">Min GT Score</span>
                <input
                  type="number"
                  value={policy.minGtScore}
                  onChange={(e) => setPolicy({ ...policy, minGtScore: Number(e.target.value) })}
                  className="mt-1 w-full rounded border border-[#d4d4d8] px-2 py-1 font-mono-num text-[12px]"
                />
              </label>
              <label className="flex items-center gap-2 pt-4 text-[12px] text-[#09090b]">
                <input
                  type="checkbox"
                  checked={policy.requireRevokedAuthorities}
                  onChange={(e) => setPolicy({ ...policy, requireRevokedAuthorities: e.target.checked })}
                />
                <span>Revoked Auth</span>
              </label>
            </div>
          )}

          {/* 3-Column Verdict Header Inside Unified Sheet */}
          {audit && (
            <div className="grid grid-cols-1 gap-4 border-b border-[#e4e4e7] px-5 py-4 sm:grid-cols-3 sm:divide-x sm:divide-[#e4e4e7]">
              <div>
                <div className="text-[11px] font-semibold tracking-[0.03em] text-[#71717a] uppercase">
                  Pre-Sign Verdict
                </div>
                <div className="mt-1 flex items-center gap-2">
                  {audit.verdict === 'ALLOW' ? (
                    <ShieldCheck className="h-5 w-5 text-[#15803d]" />
                  ) : (
                    <ShieldAlert
                      className={`h-5 w-5 ${audit.verdict === 'BLOCK' ? 'text-[#b91c1c]' : 'text-[#b45309]'}`}
                    />
                  )}
                  <span
                    className={`font-mono-num text-[22px] font-semibold tracking-[-0.02em] ${
                      audit.verdict === 'ALLOW'
                        ? 'text-[#15803d]'
                        : audit.verdict === 'BLOCK'
                          ? 'text-[#b91c1c]'
                          : 'text-[#b45309]'
                    }`}
                  >
                    {audit.verdict}
                  </span>
                </div>
                <div className="mt-0.5 font-mono-num text-[12px] text-[#71717a]">
                  {audit.counts.pass} pass · {audit.counts.warn} warn · {audit.counts.block} block
                </div>
              </div>

              <div className="sm:pl-5">
                <div className="text-[11px] font-semibold tracking-[0.03em] text-[#71717a] uppercase">
                  Target Mint &amp; Execution
                </div>
                <div className="mt-1 font-mono-num text-[20px] font-semibold tracking-[-0.02em] text-[#09090b]">
                  {audit.token.symbol}{' '}
                  <span className="text-[13px] font-normal text-[#71717a]">
                    · {audit.liquidity.priceImpactBps !== null ? `${audit.liquidity.priceImpactBps} bps` : 'n/a'} impact
                    {audit.liquidity.priceGapBps !== null && audit.liquidity.priceGapBps !== undefined
                      ? ` · ${audit.liquidity.priceGapBps >= 0 ? '+' : ''}${audit.liquidity.priceGapBps} bps vs CG`
                      : ''}
                  </span>
                </div>
                <div className="mt-0.5 font-mono-num text-[12px] text-[#71717a]">
                  {fmtUsd(audit.liquidity.top5ReserveUsd)} top-5 depth ·{' '}
                  {audit.token.top10HolderPct !== null ? `${audit.token.top10HolderPct}% top-10` : 'holders n/a'}
                </div>
              </div>

              <div className="sm:pl-5">
                <div className="text-[11px] font-semibold tracking-[0.03em] text-[#71717a] uppercase">
                  Est. Max Safe Order · Receipt
                </div>
                <div className="mt-1 font-mono-num text-[20px] font-semibold tracking-[-0.02em] text-[#09090b]">
                  {audit.maxSafeOrderUsd > 0 ? (
                    <>
                      {fmtUsd(audit.maxSafeOrderUsd)}{' '}
                      {audit.verdict !== 'ALLOW' && (
                        <span className="text-[11.5px] font-normal text-[#71717a]">est. · re-audit</span>
                      )}
                    </>
                  ) : (
                    '$0 (Blocked)'
                  )}
                </div>
                <div className="mt-0.5 flex items-center justify-between gap-2 text-[12px] text-[#71717a]">
                  <span className="inline-flex items-center gap-1 font-mono-num">
                    <CheckCircle2 className="h-3.5 w-3.5 text-[#09090b]" />
                    {audit.receipt.payload.receiptId}
                  </span>
                  <button
                    type="button"
                    onClick={() => setProofOpen(true)}
                    className="inline-flex shrink-0 items-center gap-1 font-medium text-[#09090b] underline-offset-4 hover:underline"
                  >
                    <Database className="h-3 w-3" />
                    <span>Provenance</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 6-Row Deterministic Rule Matrix */}
          <div className="table-scroll">
            <table className="rule-table">
              <thead>
                <tr>
                  <th scope="col" className="whitespace-nowrap text-left">Guardrail Check</th>
                  <th scope="col" className="whitespace-nowrap text-left">Result</th>
                  <th scope="col" className="whitespace-nowrap text-left">Observed Value</th>
                  <th scope="col" className="whitespace-nowrap text-left">Policy Ceiling</th>
                  <th scope="col" className="whitespace-nowrap text-left">Upstream Source</th>
                </tr>
              </thead>
              <tbody className={loading && audit ? 'opacity-60 transition-opacity' : ''}>
                {loading && !audit ? (
                  <tr>
                    <td colSpan={5} className="py-16 text-center text-[#71717a]">
                      Executing MCP audit_solana_trade against CoinGecko, Solana Mainnet RPC, and Jupiter…
                    </td>
                  </tr>
                ) : !audit ? (
                  <tr>
                    <td colSpan={5} className="py-12 text-center text-[#71717a]">
                      No active audit verdict. Adjust mint or USDC size above and click Run MCP Audit.
                    </td>
                  </tr>
                ) : (
                  (audit?.rules || []).map((r) => (
                    <tr key={r.id}>
                      <th scope="row" className="text-left font-normal">
                        <div className="text-[13.5px] font-medium text-[#09090b]">{r.label}</div>
                        <div className="mt-0.5 text-[12px] text-[#71717a]">{r.detail}</div>
                      </th>
                      <td className="whitespace-nowrap font-mono-num text-[12px] font-semibold">
                        <span
                          className={
                            r.status === 'PASS'
                              ? 'text-[#52525b]'
                              : r.status === 'BLOCK'
                                ? 'text-[#b91c1c]'
                                : 'text-[#b45309]'
                          }
                        >
                          {r.status}
                        </span>
                      </td>
                      <td className="whitespace-nowrap font-mono-num text-[12.5px] text-[#09090b]">
                        {r.observed}
                      </td>
                      <td className="whitespace-nowrap font-mono-num text-[12px] text-[#52525b]">
                        {r.threshold}
                      </td>
                      <td className="whitespace-nowrap font-mono-num text-[11.5px] text-[#71717a]">
                        {r.source}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </main>

      <footer className="border-t border-[#e4e4e7] bg-[#ffffff]">
        <div className="mx-auto flex max-w-[1160px] flex-wrap items-center justify-between gap-3 px-5 py-4 text-[12px] text-[#71717a]">
          <div>
            SlipSentry MCP · Pre-sign trade risk firewall for autonomous Solana AI agents.
          </div>
          <div className="flex items-center gap-4">
            <a
              href="https://www.coingecko.com/en/api"
              target="_blank"
              rel="noreferrer"
              className="font-medium text-[#09090b] hover:underline"
            >
              Data by CoinGecko API
            </a>
            <a href="/api/mcp-info" className="font-mono-num hover:text-[#09090b]">
              /api/mcp-info
            </a>
            <a href="/api/health" className="font-mono-num hover:text-[#09090b]">
              /api/health
            </a>
          </div>
        </div>
      </footer>

      <WireDrawer
        open={wireOpen}
        onOpenChange={setWireOpen}
        data={result}
        mcpEndpoint={mcpEndpoint}
      />

      <ProofDrawer
        open={proofOpen}
        onOpenChange={setProofOpen}
        proofs={audit?.meta.proofs || []}
        generatedAt={audit?.meta.generatedAt || null}
        upstreamNotes={audit?.meta.upstreamNotes || []}
      />
    </div>
  );
}

export default App;
