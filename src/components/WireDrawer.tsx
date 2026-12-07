import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { CheckCircle2, Copy, ShieldAlert, ShieldCheck, Terminal, X } from 'lucide-react';
import { toast } from 'sonner';
import type { AuditApiResponse } from '../types';

interface WireDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: AuditApiResponse | null;
  mcpEndpoint: string;
}

interface VerifyState {
  receiptId: string;
  valid: boolean;
  authorizedToSign: boolean;
  verdict?: string;
  reason: string;
  authorizationReason?: string;
}

export function WireDrawer({ open, onOpenChange, data, mcpEndpoint }: WireDrawerProps) {
  const [verifyResult, setVerifyResult] = useState<VerifyState | null>(null);
  const [verifying, setVerifying] = useState(false);

  const currentReceiptId = data?.audit.receipt.payload.receiptId || null;
  const latestReceiptIdRef = useRef<string | null>(currentReceiptId);

  useEffect(() => {
    latestReceiptIdRef.current = currentReceiptId;
    setVerifyResult(null);
    setVerifying(false);
  }, [currentReceiptId]);

  const claudeConfig = JSON.stringify(
    {
      mcpServers: {
        slipsentry: {
          command: 'node',
          args: ['/path/to/slipsentry-mcp/bin/slipsentry-mcp.mjs'],
          env: {
            COINGECKO_API_KEY: 'your_coingecko_api_key',
            COINGECKO_TIER: 'pro',
          },
        },
      },
    },
    null,
    2,
  );

  const curlSnippet = `curl -sS -X POST ${mcpEndpoint} \\
  -H 'Content-Type: application/json' \\
  -H 'Accept: application/json, text/event-stream' \\
  -d '${JSON.stringify(
    data?.mcpWire.request || {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'audit_solana_trade',
        arguments: {
          outputMint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
          amountUsd: 100000,
        },
      },
    },
  )}'`;

  const agentGateSnippet = `import { assertSafeBeforeSign } from './lib/solanaAgentAdapter.mjs';

// Throws SLIPSENTRY_BLOCKED before signing if canSign !== true
const receipt = await assertSafeBeforeSign({
  outputMint: '${data?.audit.token.mint || 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'}',
  amountUsd: ${data?.audit.receipt.payload.amountUsd || 1000},
  mcpUrl: '${mcpEndpoint}',
});`;

  async function copyText(label: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`Copied ${label}`);
    } catch {
      toast.error('Clipboard permission unavailable');
    }
  }

  async function handleVerifyReceipt() {
    if (!data?.audit.receipt) return;
    const targetReceiptId = data.audit.receipt.payload.receiptId;
    setVerifying(true);
    try {
      const res = await fetch('/api/verify-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ receipt: data.audit.receipt }),
      });
      const json = await res.json();
      if (latestReceiptIdRef.current !== targetReceiptId) return;
      const nextState: VerifyState = {
        receiptId: targetReceiptId,
        valid: Boolean(json.valid),
        authorizedToSign: Boolean(json.authorizedToSign),
        verdict: json.verdict ? String(json.verdict) : data.audit.verdict,
        reason: String(json.reason || 'UNKNOWN'),
        authorizationReason: json.authorizationReason ? String(json.authorizationReason) : undefined,
      };
      setVerifyResult(nextState);
      if (nextState.valid && nextState.authorizedToSign) {
        toast.success('HMAC-SHA256 verified · policy verdict ALLOW');
      } else if (nextState.valid) {
        toast.info(`HMAC signature valid for ${nextState.verdict} receipt (do not sign)`);
      } else {
        toast.error(`Receipt verification failed: ${nextState.reason}`);
      }
    } catch {
      if (latestReceiptIdRef.current === targetReceiptId) {
        toast.error('Verification request failed');
      }
    } finally {
      if (latestReceiptIdRef.current === targetReceiptId) {
        setVerifying(false);
      }
    }
  }

  const activeVerify =
    verifyResult && currentReceiptId && verifyResult.receiptId === currentReceiptId
      ? verifyResult
      : null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="drawer-overlay" />
        <Dialog.Content className="drawer-panel">
          <div className="flex items-start justify-between gap-4 border-b border-[#e4e4e7] px-6 py-5">
            <div>
              <Dialog.Title className="m-0 text-[18px] font-semibold tracking-[-0.02em] text-[#09090b]">
                MCP Wire Trace &amp; Agent Config
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-[12px] text-[#71717a]">
                Exact JSON-RPC 2.0 MCP call executed for this audit, signed verdict receipt, and headless agent setup.
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close MCP drawer"
                className="pressable rounded-md border border-[#e4e4e7] p-1.5 text-[#52525b] hover:bg-[#f4f4f5]"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
            {/* Signed Policy Receipt Verifier */}
            {data && (
              <section className="rounded-md border border-[#e4e4e7] bg-[#fafafa] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[#09090b]">
                    <ShieldCheck className="h-4 w-4 text-[#09090b]" />
                    <span>Signed Verdict Receipt ({data.audit.receipt.algorithm})</span>
                  </div>
                  <button
                    type="button"
                    onClick={handleVerifyReceipt}
                    disabled={verifying}
                    className="pressable rounded border border-[#09090b] bg-[#09090b] px-2.5 py-1 text-[11px] font-medium text-[#ffffff] hover:bg-[#27272a] disabled:opacity-50"
                  >
                    {verifying ? 'Verifying…' : 'Verify Signature'}
                  </button>
                </div>
                <div className="mt-2 font-mono-num text-[11px] text-[#52525b]">
                  <div>
                    Verdict: {data.audit.verdict} · canSign: {String(data.audit.canSign)} · PolicyHash:{' '}
                    {data.audit.receipt.payload.policyHash}
                  </div>
                  <div className="mt-0.5">
                    ID: {data.audit.receipt.payload.receiptId} · Expires: {data.audit.receipt.payload.expiresAt}
                  </div>
                  <div className="mt-0.5 truncate">Sig: {data.audit.receipt.signature}</div>
                </div>
                {activeVerify && (
                  <div
                    className={`mt-2 inline-flex items-center gap-1.5 font-mono-num text-[11px] font-medium ${
                      activeVerify.valid && activeVerify.authorizedToSign
                        ? 'text-[#15803d]'
                        : 'text-[#b91c1c]'
                    }`}
                  >
                    {activeVerify.valid && activeVerify.authorizedToSign ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>
                      {activeVerify.valid && activeVerify.authorizedToSign
                        ? 'HMAC VALID · Policy Verdict ALLOW (signer must bind expected intent & policyHash)'
                        : activeVerify.valid
                          ? `HMAC VALID · ${activeVerify.verdict} (authentic receipt — DO NOT SIGN)`
                          : `REJECTED (${activeVerify.reason})`}
                    </span>
                  </div>
                )}
              </section>
            )}

            {/* Streamable HTTP curl */}
            <section>
              <div className="mb-1.5 flex items-center justify-between text-[12px]">
                <span className="inline-flex items-center gap-1.5 font-medium text-[#09090b]">
                  <Terminal className="h-3.5 w-3.5 text-[#71717a]" />
                  <span>Streamable HTTP MCP Call ({mcpEndpoint})</span>
                </span>
                <button
                  type="button"
                  onClick={() => copyText('curl MCP command', curlSnippet)}
                  className="pressable inline-flex items-center gap-1 rounded border border-[#e4e4e7] bg-[#ffffff] px-2 py-0.5 text-[11px] font-medium text-[#09090b] hover:bg-[#f4f4f5]"
                >
                  <Copy className="h-3 w-3" />
                  <span>Copy</span>
                </button>
              </div>
              <pre className="m-0 whitespace-pre-wrap break-all rounded-md border border-[#e4e4e7] bg-[#fafafa] p-3 font-mono-num text-[11px] text-[#09090b]">
                {curlSnippet}
              </pre>
            </section>

            {/* Autonomous Agent Pre-Sign Gate */}
            <section>
              <div className="mb-1.5 flex items-center justify-between text-[12px]">
                <span className="font-medium text-[#09090b]">
                  Autonomous Pre-Sign Gate (or run <code className="font-mono-num">npm run demo:agent</code>)
                </span>
                <button
                  type="button"
                  onClick={() => copyText('Agent pre-sign snippet', agentGateSnippet)}
                  className="pressable inline-flex items-center gap-1 rounded border border-[#e4e4e7] bg-[#ffffff] px-2 py-0.5 text-[11px] font-medium text-[#09090b] hover:bg-[#f4f4f5]"
                >
                  <Copy className="h-3 w-3" />
                  <span>Copy</span>
                </button>
              </div>
              <pre className="m-0 overflow-x-auto rounded-md border border-[#e4e4e7] bg-[#fafafa] p-3 font-mono-num text-[11px] text-[#09090b]">
                {agentGateSnippet}
              </pre>
            </section>

            {/* Claude Desktop / Cursor / OpenClaw stdio MCP config */}
            <section>
              <div className="mb-1.5 flex items-center justify-between text-[12px]">
                <span className="font-medium text-[#09090b]">Claude Desktop / Cursor stdio MCP Config</span>
                <button
                  type="button"
                  onClick={() => copyText('MCP config JSON', claudeConfig)}
                  className="pressable inline-flex items-center gap-1 rounded border border-[#e4e4e7] bg-[#ffffff] px-2 py-0.5 text-[11px] font-medium text-[#09090b] hover:bg-[#f4f4f5]"
                >
                  <Copy className="h-3 w-3" />
                  <span>Copy</span>
                </button>
              </div>
              <pre className="m-0 overflow-x-auto rounded-md border border-[#e4e4e7] bg-[#fafafa] p-3 font-mono-num text-[11px] text-[#09090b]">
                {claudeConfig}
              </pre>
            </section>

            {/* Raw MCP Response */}
            {data && (
              <section>
                <div className="mb-1.5 flex items-center justify-between text-[12px]">
                  <span className="font-medium text-[#09090b]">Raw JSON-RPC 2.0 Response</span>
                  <button
                    type="button"
                    onClick={() =>
                      copyText('MCP response JSON', JSON.stringify(data.mcpWire.response, null, 2))
                    }
                    className="pressable inline-flex items-center gap-1 rounded border border-[#e4e4e7] bg-[#ffffff] px-2 py-0.5 text-[11px] font-medium text-[#09090b] hover:bg-[#f4f4f5]"
                  >
                    <Copy className="h-3 w-3" />
                    <span>Copy</span>
                  </button>
                </div>
                <pre className="m-0 max-h-[260px] overflow-auto rounded-md border border-[#e4e4e7] bg-[#fafafa] p-3 font-mono-num text-[11px] text-[#27272a]">
                  {JSON.stringify(data.mcpWire.response, null, 2)}
                </pre>
              </section>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
