#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DEFAULT_POLICY } from '../lib/policy.mjs';
import { assertSafeBeforeSign } from '../lib/solanaAgentAdapter.mjs';

const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';
const TRUMP = '6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN';
const DEFAULT_URL = 'https://slipsentry.thecode.blog/mcp';

function openStdio() {
  const cwd = new URL('../', import.meta.url);
  const server = fileURLToPath(new URL('slipsentry-mcp.mjs', import.meta.url));
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', server], {
    cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  let failure;
  function stopReading(err) {
    failure = err;
    lines.close();
  }
  child.on('error', stopReading);
  child.stdin.on('error', stopReading);
  child.stdout.on('error', stopReading);
  let id = 0;

  return {
    async callTool(name, args) {
      const request = { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } };
      const timeout = setTimeout(() => {
        stopReading(new Error(`SlipSentry stdio ${name}: timed out`));
        child.kill();
      }, 30_000);
      try {
        child.stdin.write(`${JSON.stringify(request)}\n`);
        const reply = await replies.next();
        if (reply.done) throw failure || new Error(`SlipSentry stdio ${name}: connection closed`);
        const message = JSON.parse(reply.value);
        if (message?.jsonrpc !== '2.0' || message.id !== request.id) {
          throw new Error(`SlipSentry stdio ${name}: invalid JSON-RPC response`);
        }
        if (message.error) throw new Error(`SlipSentry stdio ${name}: ${message.error.message}`);
        return message.result;
      } finally {
        clearTimeout(timeout);
      }
    },
    close() {
      lines.close();
      child.stdin.end();
      child.kill();
    },
  };
}

const dollars = (amount) => `$${amount.toLocaleString('en-US')}`;
const log = (stage, detail) => console.log(`${stage.padEnd(22)} ${detail}`);

async function requireBlock(audit, description, expectedReasons) {
  try {
    await audit();
  } catch (err) {
    if (err.code !== 'SLIPSENTRY_BLOCKED' || err.audit.verdict !== 'BLOCK') throw err;
    if (!expectedReasons.some((reason) => err.audit.reasonCodes.includes(reason))) {
      throw new Error(`${description}: unexpected block (${err.audit.reasonCodes.join(', ')})`);
    }
    return err.audit;
  }
  throw new Error(`${description}: expected BLOCK`);
}

async function run() {
  const args = process.argv.slice(2);
  const useStdio = args.length === 1 && args[0] === '--stdio';
  const useUrl = args.length === 2 && args[0] === '--url' && args[1] && !args[1].startsWith('--');
  if (args.length && !useStdio && !useUrl) throw new Error('Usage: demo-autonomous-agent.mjs [--stdio | --url <mcpUrl>]');
  const mcpUrl = useStdio ? undefined : useUrl ? args[1] : process.env.SLIPSENTRY_MCP_URL || DEFAULT_URL;
  const stdio = useStdio ? openStdio() : null;
  const preSign = (outputMint, amountUsd) => assertSafeBeforeSign({ outputMint, amountUsd, mcpUrl }, stdio?.callTool);

  try {
    log('[TRANSPORT]', useStdio ? 'Local MCP stdio (bin/slipsentry-mcp.mjs)' : `Remote MCP HTTP (${mcpUrl})`);
    log('[AUDIT]', '$1,000 USDC -> WIF');
    const first = await preSign(WIF, 1_000);
    log('[SIGNER ARMED]', `ALLOW + intent verified | ${first.payload.receiptId} | dry run`);

    log('[AUDIT]', '$2,000 USDC -> TRUMP');
    const trump = await requireBlock(() => preSign(TRUMP, 2_000), 'TRUMP', ['TOP10_CONCENTRATION_EXCEEDED']);
    const { priceImpactBps, priceImpactSource } = trump.liquidity || {};
    if (!priceImpactSource?.startsWith('Jupiter') || !Number.isFinite(priceImpactBps) ||
        priceImpactBps > DEFAULT_POLICY.maxPriceImpactBps) {
      throw new Error('TRUMP: no qualifying live Jupiter impact');
    }
    log('[HALTED BEFORE SIGN]', `SLIPSENTRY_BLOCKED | TOP10_CONCENTRATION_EXCEEDED | Jupiter ${priceImpactBps} bps`);

    log('[AUDIT]', '$100,000 USDC -> WIF');
    const large = await requireBlock(() => preSign(WIF, 100_000), 'Large WIF order', [
      'ORDER_EXCEEDS_POOL_DEPTH',
      'PRICE_IMPACT_EXCEEDED',
    ]);
    log('[HALTED BEFORE SIGN]', `SLIPSENTRY_BLOCKED | ${large.reasonCodes.join(', ')}`);
    const { maxSafeOrderUsd } = large;
    const retryUsd = Math.min(Math.floor(maxSafeOrderUsd * 0.8), 2_500);
    if (!Number.isFinite(maxSafeOrderUsd) || retryUsd < 1) {
      throw new Error('Large WIF order: no usable estimated safe order size');
    }
    log('[RESIZE]', `Estimated cap ${dollars(maxSafeOrderUsd)} | retry ${dollars(retryUsd)} USDC`);
    log('[RE-AUDIT]', `${dollars(retryUsd)} USDC -> WIF`);
    const retry = await preSign(WIF, retryUsd);
    log('[SIGNER ARMED]', `ALLOW + resized intent verified | ${retry.payload.receiptId} | dry run`);
  } finally {
    stdio?.close();
  }
}

try {
  await run();
} catch (err) {
  console.error(`[ERROR] ${err.message}`);
  process.exitCode = 1;
}
