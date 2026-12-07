// Drop-in Solana Agent Kit & OpenAI/LangChain tool adapter for autonomous pre-sign guardrails.

import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { MCP_PROTOCOL_VERSION, MCP_TOOLS, executeMcpTool } from './mcp.mjs';
import { getPolicyHash, normalizeOrderUsd, validateSolanaMint } from './policy.mjs';
import { USDC_MINT } from './solana.mjs';

async function readToolEvent(body, id) {
  const stream = Readable.fromWeb(body);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let data = [];
  try {
    for await (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      if (line !== '' || data.length === 0) continue;
      const message = JSON.parse(data.join('\n'));
      if (message?.id === id) return message;
      data = [];
    }
  } finally {
    stream.destroy();
  }
  throw new Error('SlipSentry MCP event stream closed without a tool response');
}

function getToolExecutor(mcpUrl) {
  if (mcpUrl === undefined) return executeMcpTool;
  return async (name, args) => {
    const id = randomUUID();
    const response = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`SlipSentry MCP ${name}: HTTP ${response.status}`);
    const message = response.headers.get('content-type')?.startsWith('text/event-stream')
      ? await readToolEvent(response.body, id)
      : await response.json();
    if (message?.jsonrpc !== '2.0' || message.id !== id) {
      throw new Error(`SlipSentry MCP ${name}: invalid JSON-RPC response`);
    }
    if (message.error) throw new Error(`SlipSentry MCP ${name}: ${message.error.message}`);
    return message.result;
  };
}

/**
 * Returns OpenAI / Vercel AI SDK / Solana Agent Kit compatible tool definitions
 * that wrap SlipSentry's deterministic pre-sign guardrail checks.
 */
export function getSlipSentryAgentTools({ mcpUrl } = {}) {
  const callTool = getToolExecutor(mcpUrl);
  return MCP_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    execute: async (args) => {
      const res = await callTool(tool.name, args);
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
 * The stdio demo supplies its own MCP tool caller and uses the same signing gate.
 */
export async function assertSafeBeforeSign(
  { outputMint, amountUsd, policy = {}, mcpUrl },
  callTool = getToolExecutor(mcpUrl),
) {
  const expectedOutputMint = validateSolanaMint(outputMint);
  if (!expectedOutputMint) {
    throw new Error('Invalid Solana outputMint address.');
  }
  const expectedAmountUsd = normalizeOrderUsd(amountUsd);
  if (expectedAmountUsd === null) {
    throw new Error('Invalid amountUsd (expected 1..10,000,000 USDC with at most 6 decimals).');
  }

  const expected = {
    expectedPolicyHash: getPolicyHash(policy),
    expectedChain: 'solana-mainnet',
    expectedInputMint: USDC_MINT,
    expectedOutputMint,
    expectedAmountUsd,
  };
  const res = await callTool('audit_solana_trade', {
    inputMint: USDC_MINT,
    outputMint: expectedOutputMint,
    amountUsd: expectedAmountUsd,
    policy,
  });
  if (!res || res.isError || !res.structuredContent) {
    throw new Error(res?.content?.[0]?.text || 'SlipSentry audit failed');
  }
  const audit = res.structuredContent;
  if (audit.canSign !== true) {
    const err = new Error(
      `SlipSentry ${audit.verdict}: ${audit.reasonCodes.join(', ')} (est. max safe order $${audit.maxSafeOrderUsd})`,
    );
    err.code = 'SLIPSENTRY_BLOCKED';
    err.audit = audit;
    throw err;
  }

  const result = await callTool('verify_policy_receipt', { receipt: audit.receipt, expected });
  const verify = result?.structuredContent;
  let rejection;
  if (!result || result.isError || verify?.valid !== true || verify.authorizedToSign !== true) {
    rejection = verify?.authorizationReason || verify?.reason || result?.content?.[0]?.text || 'INVALID_VERIFICATION';
  } else {
    const payload = audit.receipt?.payload;
    const expiresAt = Date.parse(payload?.expiresAt);
    if (audit.verdict !== 'ALLOW' || payload?.verdict !== 'ALLOW') {
      rejection = 'VERDICT_NOT_ALLOW';
    } else if (payload.policyHash !== expected.expectedPolicyHash) {
      rejection = 'POLICY_HASH_MISMATCH';
    } else if (
      payload.chain !== expected.expectedChain ||
      payload.inputMint !== expected.expectedInputMint ||
      payload.outputMint !== expected.expectedOutputMint ||
      payload.amountUsd !== expected.expectedAmountUsd
    ) {
      rejection = 'TRADE_INTENT_MISMATCH';
    } else if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
      rejection = 'RECEIPT_EXPIRED';
    }
  }
  if (rejection) {
    const err = new Error(`SlipSentry receipt authorization failed: ${rejection}`);
    err.code = 'SLIPSENTRY_RECEIPT_REJECTED';
    err.verify = verify;
    throw err;
  }
  return audit.receipt;
}
