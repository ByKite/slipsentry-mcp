// Drop-in Solana Agent Kit & OpenAI/LangChain tool adapter for autonomous pre-sign guardrails.

import { MCP_TOOLS, executeMcpTool } from './mcp.mjs';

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
 * Call before signing any swap transaction; throws if verdict !== 'ALLOW'.
 */
export async function assertSafeBeforeSign({ outputMint, amountUsd, policy = {} }) {
  const res = await executeMcpTool('audit_solana_trade', { outputMint, amountUsd, policy });
  if (!res || res.isError || !res.structuredContent) {
    throw new Error(res?.content?.[0]?.text || 'SlipSentry audit failed');
  }
  const audit = res.structuredContent;
  if (!audit.canSign) {
    const err = new Error(
      `SlipSentry ${audit.verdict}: ${audit.reasonCodes.join(', ')} (max safe order $${audit.maxSafeOrderUsd})`,
    );
    err.code = 'SLIPSENTRY_BLOCKED';
    err.audit = audit;
    throw err;
  }
  return audit.receipt;
}
