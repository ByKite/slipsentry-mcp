// Drop-in Solana Agent Kit & OpenAI/LangChain tool adapter for autonomous pre-sign guardrails.

import { MCP_TOOLS, executeMcpTool } from './mcp.mjs';
import { getPolicyHash, normalizeOrderUsd, validateSolanaMint, verifyPolicyReceipt } from './policy.mjs';
import { USDC_MINT } from './solana.mjs';

/**
 * Returns OpenAI / Vercel AI SDK / Solana Agent Kit compatible tool definitions
 * that wrap SlipSentry's deterministic pre-sign guardrail checks.
 */
export function getSlipSentryAgentTools() {
  return MCP_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    execute: async (args) => {
      const res = await executeMcpTool(tool.name, args);
      if (!res) throw new Error(`Unknown tool: ${tool.name}`);
      if (res.isError) {
        throw new Error(res.content?.[0]?.text || 'SlipSentry guardrail error');
      }
      return res.structuredContent;
    },
  }));
}

/**
 * Middleware helper for autonomous Solana trading bots:
 * Call before signing any swap transaction; throws unless verdict === 'ALLOW'
 * AND the signed HMAC-SHA256 receipt verifies against the expected policyHash & trade intent.
 */
export async function assertSafeBeforeSign({ outputMint, amountUsd, policy = {} }) {
  const expectedOutputMint = validateSolanaMint(outputMint);
  if (!expectedOutputMint) {
    throw new Error('Invalid Solana outputMint address.');
  }
  const expectedAmountUsd = normalizeOrderUsd(amountUsd);
  if (expectedAmountUsd === null) {
    throw new Error('Invalid amountUsd (expected 1..10,000,000 USDC with at most 6 decimals).');
  }

  const res = await executeMcpTool('audit_solana_trade', {
    inputMint: USDC_MINT,
    outputMint: expectedOutputMint,
    amountUsd: expectedAmountUsd,
    policy,
  });
  if (!res || res.isError || !res.structuredContent) {
    throw new Error(res?.content?.[0]?.text || 'SlipSentry audit failed');
  }
  const audit = res.structuredContent;
  if (!audit.canSign) {
    const err = new Error(
      `SlipSentry ${audit.verdict}: ${audit.reasonCodes.join(', ')} (est. max safe order $${audit.maxSafeOrderUsd})`,
    );
    err.code = 'SLIPSENTRY_BLOCKED';
    err.audit = audit;
    throw err;
  }

  const verify = verifyPolicyReceipt(audit.receipt, Date.now(), {
    expectedPolicyHash: getPolicyHash(policy),
    expectedChain: 'solana-mainnet',
    expectedInputMint: USDC_MINT,
    expectedOutputMint,
    expectedAmountUsd,
  });
  if (!verify.valid || !verify.authorizedToSign) {
    const err = new Error(
      `SlipSentry receipt authorization failed: ${verify.authorizationReason || verify.reason}`,
    );
    err.code = 'SLIPSENTRY_RECEIPT_REJECTED';
    err.verify = verify;
    throw err;
  }
  return audit.receipt;
}
