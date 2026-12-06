import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import type { ApiProof } from '../types';

interface ProofDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  proofs: ApiProof[];
  generatedAt: string | null;
  upstreamNotes: string[];
}

export function ProofDrawer({
  open,
  onOpenChange,
  proofs,
  generatedAt,
  upstreamNotes,
}: ProofDrawerProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="drawer-overlay" />
        <Dialog.Content className="drawer-panel">
          <div className="flex items-start justify-between gap-4 border-b border-[#e4e4e7] px-6 py-5">
            <div>
              <Dialog.Title className="m-0 text-[18px] font-semibold tracking-[-0.02em] text-[#09090b]">
                Live Upstream Provenance
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-[12px] text-[#71717a]">
                CoinGecko On-Chain API, Solana Mainnet RPC, and Jupiter Swap v1 calls backing the current verdict.
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close provenance drawer"
                className="pressable rounded-md border border-[#e4e4e7] p-1.5 text-[#52525b] hover:bg-[#f4f4f5]"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
            <div className="rounded-md border border-[#e4e4e7] bg-[#fafafa] px-4 py-3 text-[12px] text-[#52525b]">
              Audit timestamp:{' '}
              <span className="font-mono-num text-[#09090b]">{generatedAt || '—'}</span>
            </div>

            {upstreamNotes.length > 0 && (
              <div className="rounded-md border border-[#e4e4e7] bg-[#fafafa] px-4 py-3 text-[12px] text-[#b45309]">
                {upstreamNotes.join(' · ')}
              </div>
            )}

            <div className="divide-y divide-[#f4f4f5] rounded-md border border-[#e4e4e7]">
              {proofs.map((p, idx) => (
                <div key={`${p.endpoint}-${idx}`} className="flex items-start justify-between gap-3 px-4 py-3 text-[12px]">
                  <div className="min-w-0">
                    <div className="font-medium text-[#09090b]">{p.provider}</div>
                    <div className="truncate font-mono-num text-[11px] text-[#71717a]">{p.endpoint}</div>
                    <div className="mt-0.5 font-mono-num text-[10.5px] text-[#71717a]">
                      Fetched {p.fetchedAt}
                    </div>
                  </div>
                  <div className="shrink-0 text-right font-mono-num text-[11px] text-[#52525b]">
                    <div>HTTP {p.status}</div>
                    <div className={p.staleFallback ? 'font-medium text-[#b91c1c]' : 'text-[#71717a]'}>
                      {p.staleFallback ? 'stale fallback' : p.cached ? 'cached' : `${p.latencyMs}ms`}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
