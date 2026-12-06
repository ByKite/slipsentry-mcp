import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_POLICY,
  evaluateTradePolicy,
  validateSolanaMint,
  verifyPolicyReceipt,
} from '../lib/policy.mjs';
import { handleJsonRpcMessage } from '../lib/mcp.mjs';
import { getSlipSentryAgentTools } from '../lib/solanaAgentAdapter.mjs';
import { createApp } from '../server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WIF_MINT = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';
const TRUMP_MINT = '6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN';

test('validateSolanaMint accepts valid base58 mints and rejects malformed input', () => {
  assert.equal(validateSolanaMint(WIF_MINT), WIF_MINT);
  assert.equal(validateSolanaMint('not-a-mint!'), null);
  assert.equal(validateSolanaMint(''), null);
});

test('evaluateTradePolicy produces deterministic ALLOW, BLOCK, and verifiable HMAC-SHA256 receipts', () => {
  const safeBundle = {
    info: { symbol: 'SAFE', name: 'Safe Token', gtScore: 80, isHoneypot: false, top10DistributionPct: 35, holderCount: 50000 },
    pools: [{ address: 'pool1', name: 'SAFE/USDC', reserveUsd: 2_000_000, volume24hUsd: 800_000, priceUsd: 1.5 }],
    topHolders: [],
  };
  const revokedMint = { exists: true, isMintAccount: true, tokenStandard: 'SPL Token', mintAuthority: null, freezeAuthority: null, extensions: [] };
  const lowImpactQuote = { available: true, priceImpactBps: 25, routeHops: 1, routeLabels: ['Raydium'] };

  const allow = evaluateTradePolicy({
    outputMint: WIF_MINT,
    amountUsd: 1000,
    cgBundle: safeBundle,
    solanaMint: revokedMint,
    jupiterQuote: lowImpactQuote,
  });
  assert.equal(allow.verdict, 'ALLOW');
  assert.equal(allow.canSign, true);
  assert.equal(allow.counts.block, 0);
  assert.equal(verifyPolicyReceipt(allow.receipt).valid, true);

  // Tampering with receipt payload invalidates HMAC-SHA256 signature
  const tampered = structuredClone(allow.receipt);
  tampered.payload.amountUsd = 999999;
  assert.equal(verifyPolicyReceipt(tampered).valid, false);
  assert.equal(verifyPolicyReceipt(tampered).reason, 'INVALID_SIGNATURE');

  // Active mint authority + honeypot + excessive size MUST BLOCK with maxSafeOrderUsd = 0
  const risky = evaluateTradePolicy({
    outputMint: WIF_MINT,
    amountUsd: 100_000,
    cgBundle: {
      info: { symbol: 'RUG', name: 'Rug Token', gtScore: 22, isHoneypot: true, top10DistributionPct: 91 },
      pools: [{ address: 'pool2', name: 'RUG/SOL', reserveUsd: 20_000, volume24hUsd: 5000 }],
      topHolders: [],
    },
    solanaMint: { exists: true, isMintAccount: true, tokenStandard: 'SPL Token', mintAuthority: 'Admin111', freezeAuthority: null, extensions: [] },
    jupiterQuote: { available: true, priceImpactBps: 1850, routeHops: 1, routeLabels: ['Pump'] },
  });
  assert.equal(risky.verdict, 'BLOCK');
  assert.equal(risky.canSign, false);
  assert.equal(risky.maxSafeOrderUsd, 0);
  assert.ok(risky.reasonCodes.includes('ACTIVE_TOKEN_AUTHORITY'));
  assert.ok(risky.reasonCodes.includes('HONEYPOT_FLAGGED'));
  assert.ok(risky.reasonCodes.includes('PRICE_IMPACT_EXCEEDED'));
});

test('MCP JSON-RPC 2.0 handler supports initialize, tools/list, and Solana Agent Kit adapter', async () => {
  const initRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initRes.result.serverInfo.name, 'slipsentry-mcp');

  const listRes = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = listRes.result.tools.map((t) => t.name);
  assert.deepEqual(names, [
    'audit_solana_trade',
    'check_token_safety',
    'verify_pool_depth_and_impact',
    'verify_policy_receipt',
  ]);

  const adapterTools = getSlipSentryAgentTools();
  assert.equal(adapterTools.length, 4);
  assert.equal(typeof adapterTools[0].execute, 'function');
});

test('stdio MCP server CLI responds over stdin/stdout with valid JSON-RPC 2.0', async () => {
  const binPath = path.join(__dirname, '..', 'bin', 'slipsentry-mcp.mjs');
  const reply = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.includes('\n')) {
        child.kill();
        resolve(JSON.parse(out.trim().split('\n')[0]));
      }
    });
    child.on('error', reject);
    setTimeout(() => {
      child.kill();
      reject(new Error('stdio MCP timeout'));
    }, 5000);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/list' })}\n`);
  });

  assert.equal(reply.id, 42);
  assert.equal(reply.result.tools.length, 4);
});

test('Live integration: HTTP /mcp tools/call audits WIF ($1k ALLOW vs $100k BLOCK) & TRUMP (whale BLOCK)', async () => {
  const app = createApp();

  const healthRes = await app.request('/api/health');
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.mcpTools.length, 4);

  // Live MCP Streamable HTTP tools/call: Safe $1k WIF
  const safeMcpRes = await app.request('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'live-1',
      method: 'tools/call',
      params: {
        name: 'audit_solana_trade',
        arguments: { outputMint: WIF_MINT, amountUsd: 1000, policy: DEFAULT_POLICY },
      },
    }),
  });
  assert.equal(safeMcpRes.status, 200);
  const safeRpc = await safeMcpRes.json();
  const safeAudit = safeRpc.result.structuredContent;
  assert.equal(safeAudit.verdict, 'ALLOW');
  assert.equal(safeAudit.canSign, true);
  assert.equal(verifyPolicyReceipt(safeAudit.receipt).valid, true);

  // Live MCP Streamable HTTP tools/call: Oversized $100k WIF -> BLOCK
  const blockMcpRes = await app.request('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'live-2',
      method: 'tools/call',
      params: {
        name: 'audit_solana_trade',
        arguments: { outputMint: WIF_MINT, amountUsd: 100000 },
      },
    }),
  });
  assert.equal(blockMcpRes.status, 200);
  const blockRpc = await blockMcpRes.json();
  const blockAudit = blockRpc.result.structuredContent;
  assert.equal(blockAudit.verdict, 'BLOCK');
  assert.equal(blockAudit.canSign, false);
  assert.ok(blockAudit.reasonCodes.includes('ORDER_EXCEEDS_POOL_DEPTH'));

  // Live MCP: Whale-concentrated TRUMP -> BLOCK
  const trumpRes = await app.request('/api/audit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ outputMint: TRUMP_MINT, amountUsd: 2000 }),
  });
  assert.equal(trumpRes.status, 200);
  const trumpData = await trumpRes.json();
  assert.equal(trumpData.audit.verdict, 'BLOCK');
  assert.ok(trumpData.audit.reasonCodes.includes('TOP10_CONCENTRATION_EXCEEDED'));

  // Verify signed receipt over HTTP
  const verifyRes = await app.request('/api/verify-receipt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ receipt: safeAudit.receipt }),
  });
  assert.equal(verifyRes.status, 200);
  assert.equal((await verifyRes.json()).valid, true);
});
