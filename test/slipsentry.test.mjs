import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchSolanaTokenAuditBundle } from '../lib/coingecko.mjs';
import {
  DEFAULT_POLICY,
  evaluateTradePolicy,
  getPolicyHash,
  normalizeOrderUsd,
  normalizePolicy,
  signPolicyReceipt,
  validateSolanaMint,
  verifyPolicyReceipt,
} from '../lib/policy.mjs';
import { handleJsonRpcMessage } from '../lib/mcp.mjs';
import { SOL_MINT, USDC_MINT } from '../lib/solana.mjs';
import { assertSafeBeforeSign, getSlipSentryAgentTools } from '../lib/solanaAgentAdapter.mjs';
import { createApp } from '../server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WIF_MINT = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';
const TRUMP_MINT = '6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN';

test('validateSolanaMint and normalizeOrderUsd reject malformed, out-of-range, or unrepresentable inputs', () => {
  assert.equal(validateSolanaMint(WIF_MINT), WIF_MINT);
  assert.equal(validateSolanaMint('not-a-mint!'), null);
  assert.equal(validateSolanaMint(''), null);

  assert.equal(normalizeOrderUsd(1000), 1000);
  assert.equal(normalizeOrderUsd(1.25), 1.25);
  assert.equal(normalizeOrderUsd(0.5), null);
  assert.equal(normalizeOrderUsd(-10), null);
  assert.equal(normalizeOrderUsd(10_000_001), null);
  assert.equal(normalizeOrderUsd(1.1234567), null);
});

test('CoinGecko uses the target side of pool prices and finds a case-insensitive spot price with proof', async (t) => {
  const pricePath = `/onchain/simple/networks/solana/token_price/${SOL_MINT}`;
  const poolsPath = `/onchain/networks/solana/tokens/${SOL_MINT}/pools`;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith(pricePath)) {
      return Response.json({ data: { attributes: { token_prices: { [SOL_MINT.toLowerCase()]: '94.5' } } } });
    }
    if (pathname.endsWith(poolsPath)) {
      const target = { data: { id: `solana_${SOL_MINT}` } };
      const other = { data: { id: `solana_${USDC_MINT}` } };
      return Response.json({ data: [
        {
          attributes: { reserve_in_usd: '500000', base_token_price_usd: '1', quote_token_price_usd: '94' },
          relationships: { base_token: other, quote_token: target },
        },
        {
          attributes: { reserve_in_usd: '300000', base_token_price_usd: '93', quote_token_price_usd: '1' },
          relationships: { base_token: target, quote_token: other },
        },
      ] });
    }
    return Response.json({ data: { attributes: {} } });
  });
  const bundle = await fetchSolanaTokenAuditBundle(SOL_MINT, { forceRefresh: true });
  assert.deepEqual(bundle.pools.map((pool) => pool.priceUsd), [94, 93]);
  assert.equal(bundle.simplePriceUsd, 94.5);
  assert.ok(bundle.proofs.some((proof) => proof.endpoint === pricePath && proof.status === 200));
});

test('execution price gap blocks a dislocated route but preserves a resize estimate for order impact', () => {
  const bundle = {
    simplePriceUsd: 1,
    info: { decimals: 9, gtScore: 80, honeypotStatus: 'clean', top10DistributionPct: 35 },
    pools: [{ name: 'WIF/USDC', reserveUsd: 2_000_000, priceUsd: 1.05 }],
  };
  const evaluate = (amountUsd, priceImpactBps, outAmountRaw) => evaluateTradePolicy({
    outputMint: WIF_MINT,
    amountUsd,
    cgBundle: bundle,
    solanaMint: { exists: true, isMintAccount: true, decimals: 6 },
    jupiterQuote: { available: true, priceImpactBps, outAmountRaw, routeHops: 1 },
  });
  assert.equal(normalizePolicy({ maxReferencePriceGapBps: 25.8 }).maxReferencePriceGapBps, 26);
  assert.equal(normalizePolicy({ maxReferencePriceGapBps: 1 }).maxReferencePriceGapBps, 25);
  assert.equal(normalizePolicy({ maxReferencePriceGapBps: 6000 }).maxReferencePriceGapBps, 5000);
  assert.notEqual(getPolicyHash({ maxReferencePriceGapBps: 500 }), getPolicyHash());

  const dislocated = evaluate(1_050, 0, '1000000000');
  assert.equal(dislocated.verdict, 'BLOCK');
  assert.deepEqual(dislocated.reasonCodes, ['COINGECKO_PRICE_GAP_EXCEEDED']);
  assert.equal(dislocated.maxSafeOrderUsd, 0);
  assert.equal(dislocated.token.priceUsd, 1);
  assert.equal(dislocated.liquidity.referencePriceUsd, 1);
  assert.equal(dislocated.liquidity.executionPriceUsd, 1.05);
  assert.equal(dislocated.liquidity.priceGapBps, 500);
  assert.equal(dislocated.rules.length, 6);
  assert.equal(dislocated.rules[3].observed, '0 bps · +500 bps vs CG');
  assert.equal(dislocated.rules[3].threshold, '<= 150 bps · <= +300 bps gap');
  assert.match(dislocated.rules[3].source, /\+ CG Spot/);
  assert.match(dislocated.rules[3].detail, /Execution price \$1\.05.*CoinGecko spot \$1\.0/);

  const oversized = evaluate(100_000, 500, '95000000000');
  assert.equal(oversized.verdict, 'BLOCK');
  assert.deepEqual(oversized.reasonCodes, [
    'ORDER_EXCEEDS_POOL_DEPTH', 'PRICE_IMPACT_EXCEEDED', 'COINGECKO_PRICE_GAP_EXCEEDED',
  ]);
  assert.equal(oversized.maxSafeOrderUsd, 30_000);
  assert.equal(evaluate(1_030, 0, '1000000000').verdict, 'ALLOW');
  const belowSpot = evaluate(990, 0, '1000000000');
  assert.equal(belowSpot.verdict, 'ALLOW');
  assert.equal(belowSpot.rules[3].observed, '0 bps · -100 bps vs CG');
  assert.equal(evaluate(1_000, 0, '0').liquidity.priceGapBps, null);
});

test('evaluateTradePolicy separates receipt integrity from signing authorization, handles tri-state honeypot, stale age cap, and unrounded depth ratio', () => {
  const revokedMint = {
    exists: true,
    isMintAccount: true,
    tokenStandard: 'SPL Token',
    mintAuthority: null,
    freezeAuthority: null,
    extensions: [],
  };
  const lowImpactQuote = { available: true, priceImpactBps: 25, routeHops: 1, routeLabels: ['Raydium'] };

  // 1. Clean ALLOW + strict authorization binding checks
  const safeBundle = {
    info: { symbol: 'SAFE', name: 'Safe Token', gtScore: 80, gtVerified: true, honeypotStatus: 'clean', isHoneypot: false, top10DistributionPct: 35, holderCount: 50000 },
    pools: [{ address: 'pool1', name: 'SAFE/USDC', reserveUsd: 2_000_000, volume24hUsd: 800_000, priceUsd: 1.5 }],
    topHolders: [],
    proofs: [{ provider: 'CoinGecko API', endpoint: '/onchain/networks/solana/tokens/x/pools', status: 200, cached: false, fetchedAt: new Date().toISOString() }],
  };
  const allow = evaluateTradePolicy({
    outputMint: WIF_MINT,
    amountUsd: 1000,
    cgBundle: safeBundle,
    solanaMint: revokedMint,
    jupiterQuote: lowImpactQuote,
  });
  assert.equal(allow.verdict, 'ALLOW');
  assert.equal(allow.canSign, true);
  assert.equal(allow.maxSafeOrderIsEstimate, true);

  const okVerify = verifyPolicyReceipt(allow.receipt, Date.now(), {
    expectedPolicyHash: getPolicyHash(DEFAULT_POLICY),
    expectedOutputMint: WIF_MINT,
    expectedAmountUsd: 1000,
  });
  assert.equal(okVerify.valid, true);
  assert.equal(okVerify.authorizedToSign, true);

  // Mismatched expected policyHash blocks signing authorization even if HMAC is authentic
  const wrongPolicyVerify = verifyPolicyReceipt(allow.receipt, Date.now(), {
    expectedPolicyHash: getPolicyHash({ maxPriceImpactBps: 50 }),
  });
  assert.equal(wrongPolicyVerify.valid, true);
  assert.equal(wrongPolicyVerify.authorizedToSign, false);
  assert.equal(wrongPolicyVerify.authorizationReason, 'POLICY_HASH_MISMATCH');

  // Tampering invalidates HMAC-SHA256 signature
  const tampered = structuredClone(allow.receipt);
  tampered.payload.amountUsd = 999999;
  const badVerify = verifyPolicyReceipt(tampered);
  assert.equal(badVerify.valid, false);
  assert.equal(badVerify.authorizedToSign, false);
  assert.equal(badVerify.reason, 'INVALID_SIGNATURE');

  // 2. BLOCK receipt has valid HMAC integrity but authorizedToSign MUST be false
  const risky = evaluateTradePolicy({
    outputMint: WIF_MINT,
    amountUsd: 100_000,
    cgBundle: {
      info: { symbol: 'RUG', name: 'Rug Token', gtScore: 22, gtVerified: false, honeypotStatus: 'flagged', isHoneypot: true, top10DistributionPct: 91 },
      pools: [{ address: 'pool2', name: 'RUG/SOL', reserveUsd: 20_000, volume24hUsd: 5000 }],
      topHolders: [],
      proofs: [],
    },
    solanaMint: { exists: true, isMintAccount: true, tokenStandard: 'SPL Token', mintAuthority: 'Admin111', freezeAuthority: null, extensions: [] },
    jupiterQuote: { available: true, priceImpactBps: 1850, routeHops: 1, routeLabels: ['Pump'] },
  });
  assert.equal(risky.verdict, 'BLOCK');
  assert.equal(risky.canSign, false);
  assert.equal(risky.maxSafeOrderUsd, 0);
  const blockVerify = verifyPolicyReceipt(risky.receipt);
  assert.equal(blockVerify.valid, true);
  assert.equal(blockVerify.authorizedToSign, false);
  assert.equal(blockVerify.authorizationReason, 'VERDICT_NOT_ALLOW');

  // 3. Tri-state honeypot: unknown + unverified -> WARN (cannot issue ALLOW); unknown + gtVerified -> PASS without "Clean"
  const unverifiedUnknown = evaluateTradePolicy({
    outputMint: WIF_MINT,
    amountUsd: 1000,
    cgBundle: {
      ...safeBundle,
      info: { ...safeBundle.info, gtVerified: false, honeypotStatus: 'unknown', isHoneypot: false },
    },
    solanaMint: revokedMint,
    jupiterQuote: lowImpactQuote,
  });
  assert.equal(unverifiedUnknown.verdict, 'WARN');
  assert.equal(unverifiedUnknown.canSign, false);
  assert.ok(unverifiedUnknown.reasonCodes.includes('HONEYPOT_UNVERIFIED'));

  const verifiedUnknown = evaluateTradePolicy({
    outputMint: WIF_MINT,
    amountUsd: 1000,
    cgBundle: {
      ...safeBundle,
      info: { ...safeBundle.info, gtVerified: true, honeypotStatus: 'unknown', isHoneypot: false },
    },
    solanaMint: revokedMint,
    jupiterQuote: lowImpactQuote,
  });
  assert.equal(verifiedUnknown.verdict, 'ALLOW');
  const safetyRule = verifiedUnknown.rules.find((r) => r.id === 'TOKEN_SAFETY_SCORE');
  assert.ok(!safetyRule.observed.includes('Clean'));

  // 4. Stale fallback older than 10m MUST suppress ALLOW
  const staleAudit = evaluateTradePolicy({
    outputMint: WIF_MINT,
    amountUsd: 1000,
    cgBundle: {
      ...safeBundle,
      proofs: [
        {
          provider: 'CoinGecko API',
          endpoint: '/onchain/simple/networks/solana/token_price/x',
          status: 200,
          cached: true,
          staleFallback: true,
          ageMs: 15 * 60_000,
          fetchedAt: new Date(Date.now() - 15 * 60_000).toISOString(),
        },
      ],
    },
    solanaMint: revokedMint,
    jupiterQuote: lowImpactQuote,
  });
  assert.equal(staleAudit.verdict, 'WARN');
  assert.equal(staleAudit.canSign, false);
  assert.ok(staleAudit.reasonCodes.includes('STALE_UPSTREAM_DATA'));

  // 5. Unrounded order-to-depth ratio (2.004% > 2.0%) MUST BLOCK even though toFixed(2) rounds to 2.00
  const edgeDepth = evaluateTradePolicy({
    outputMint: WIF_MINT,
    amountUsd: 20_040,
    cgBundle: {
      ...safeBundle,
      pools: [{ address: 'pool1', name: 'SAFE/USDC', reserveUsd: 1_000_000, volume24hUsd: 800_000, priceUsd: 1.5 }],
    },
    solanaMint: revokedMint,
    jupiterQuote: lowImpactQuote,
  });
  assert.equal(edgeDepth.verdict, 'BLOCK');
  assert.ok(edgeDepth.reasonCodes.includes('ORDER_EXCEEDS_POOL_DEPTH'));
});

test('MCP 2025-03-26 Streamable HTTP transport enforces GET 405, discovery on /api/mcp-info, notification batch 202, Origin check, and strict USDC input', async () => {
  const app = createApp();

  // GET /mcp returns 405 Method Not Allowed with Allow: POST (per MCP 2025-03-26 spec)
  const getSse = await app.request('/mcp', { headers: { Accept: 'text/event-stream' } });
  assert.equal(getSse.status, 405);
  assert.equal(getSse.headers.get('allow'), 'POST');

  // Discovery manifest lives on /api/mcp-info
  const infoRes = await app.request('/api/mcp-info');
  assert.equal(infoRes.status, 200);
  const infoJson = await infoRes.json();
  assert.equal(infoJson.serverInfo.version, '1.2.0');
  assert.equal(infoJson.tools.length, 4);
  assert.equal(infoJson.tools[0].inputSchema.properties.policy.properties.maxReferencePriceGapBps.default, 300);

  // Notification-only JSON-RPC batch returns empty 202 Accepted
  const batchNotif = await app.request('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([{ jsonrpc: '2.0', method: 'notifications/initialized' }]),
  });
  assert.equal(batchNotif.status, 202);
  assert.equal(await batchNotif.text(), '');

  // Foreign browser Origin is rejected with 403; headless requests without Origin succeed
  const badOrigin = await app.request('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(badOrigin.status, 403);

  // Non-USDC inputMint and out-of-range amountUsd are rejected rather than silently misquoted
  const badInputMint = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: {
      name: 'audit_solana_trade',
      arguments: { inputMint: SOL_MINT, outputMint: WIF_MINT, amountUsd: 1000 },
    },
  });
  assert.equal(badInputMint.result.isError, true);
  assert.match(badInputMint.result.content[0].text, /Unsupported inputMint/);

  const badAmount = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'audit_solana_trade',
      arguments: { outputMint: WIF_MINT, amountUsd: 50_000_000 },
    },
  });
  assert.equal(badAmount.result.isError, true);
  assert.match(badAmount.result.content[0].text, /Invalid amountUsd/);

  const adapterTools = getSlipSentryAgentTools();
  assert.equal(adapterTools.length, 4);
  assert.equal(typeof adapterTools[0].execute, 'function');
});

test('stdio MCP server CLI handles tools/list and tools/call (verify_policy_receipt) over stdin/stdout', async () => {
  const binPath = path.join(__dirname, '..', 'bin', 'slipsentry-mcp.mjs');
  const replies = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const parsed = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (line.trim()) parsed.push(JSON.parse(line));
      }
      if (parsed.length >= 2) {
        child.kill();
        resolve(parsed);
      }
    });
    child.on('error', reject);
    setTimeout(() => {
      child.kill();
      reject(new Error('stdio MCP timeout'));
    }, 5000);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/list' })}\n`);
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 43,
        method: 'tools/call',
        params: { name: 'verify_policy_receipt', arguments: { receipt: { bad: true } } },
      })}\n`,
    );
  });

  assert.equal(replies[0].id, 42);
  assert.equal(replies[0].result.tools.length, 4);
  assert.equal(replies[1].id, 43);
  assert.equal(replies[1].result.structuredContent.valid, false);
  assert.equal(replies[1].result.structuredContent.authorizedToSign, false);
});

test('remote MCP adapter verifies independent intent, rejects mismatched receipts and stops blocked orders', async (t) => {
  const calls = [];
  const policy = { maxReferencePriceGapBps: 375 };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    calls.push({ method: req.method, path: req.url, rpc });
    let result;
    if (rpc.params.name === 'audit_solana_trade') {
      const { inputMint, outputMint, amountUsd } = rpc.params.arguments;
      const canSign = outputMint !== TRUMP_MINT;
      const verdict = canSign ? 'ALLOW' : 'BLOCK';
      result = { structuredContent: canSign ? {
        verdict,
        canSign,
        receipt: signPolicyReceipt({
          verdict, inputMint, outputMint, amountUsd: amountUsd === 1_001 ? 1_000 : amountUsd,
          chain: 'solana-mainnet',
          policyHash: getPolicyHash(rpc.params.arguments.policy),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      } : {
        verdict, canSign, reasonCodes: ['TOP10_CONCENTRATION_EXCEEDED'], maxSafeOrderUsd: 0,
      } };
    } else if (rpc.params.name === 'verify_policy_receipt') {
      // An affirmative verification result cannot override the caller's local intent check.
      result = { structuredContent: { valid: true, authorizedToSign: true } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message' })}\n\n` +
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result })}\n\n`);
      return;
    } else {
      result = { structuredContent: { mint: rpc.params.arguments.mint } };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const mcpUrl = `http://127.0.0.1:${server.address().port}/mcp`;

  const receipt = await assertSafeBeforeSign({ outputMint: WIF_MINT, amountUsd: 1_000, policy, mcpUrl });
  assert.equal(receipt.payload.verdict, 'ALLOW');
  assert.equal(calls[1].rpc.params.name, 'verify_policy_receipt');
  assert.deepEqual(calls[1].rpc.params.arguments, {
    receipt,
    expected: {
      expectedPolicyHash: getPolicyHash(policy),
      expectedChain: 'solana-mainnet',
      expectedInputMint: USDC_MINT,
      expectedOutputMint: WIF_MINT,
      expectedAmountUsd: 1_000,
    },
  });

  await assert.rejects(
    assertSafeBeforeSign({ outputMint: WIF_MINT, amountUsd: 1_001, policy, mcpUrl }),
    { code: 'SLIPSENTRY_RECEIPT_REJECTED', message: /TRADE_INTENT_MISMATCH/ },
  );
  assert.equal(calls[3].rpc.params.arguments.expected.expectedAmountUsd, 1_001);
  await assert.rejects(
    assertSafeBeforeSign({ outputMint: TRUMP_MINT, amountUsd: 2_000, mcpUrl }),
    (err) => err.code === 'SLIPSENTRY_BLOCKED' && err.audit.reasonCodes.includes('TOP10_CONCENTRATION_EXCEEDED'),
  );
  assert.deepEqual(calls.map(({ rpc }) => rpc.params.name), [
    'audit_solana_trade', 'verify_policy_receipt', 'audit_solana_trade', 'verify_policy_receipt', 'audit_solana_trade',
  ]);
  const tokenTool = getSlipSentryAgentTools({ mcpUrl }).find((tool) => tool.name === 'check_token_safety');
  assert.deepEqual(await tokenTool.execute({ mint: WIF_MINT }), { mint: WIF_MINT });
  assert.ok(calls.every(({ method, path, rpc }) => method === 'POST' && path === '/mcp' &&
    rpc.jsonrpc === '2.0' && rpc.method === 'tools/call'));
});

test('Live integration: HTTP /mcp and Solana Agent Kit assertSafeBeforeSign gate WIF ($1k ALLOW vs $100k BLOCK) & TRUMP (whale BLOCK)', async () => {
  const app = createApp();

  const healthRes = await app.request('/api/health');
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.version, '1.2.0');

  // Live MCP Streamable HTTP tools/call: Safe $1k WIF -> ALLOW + authorizedToSign true
  const safeMcpRes = await app.request('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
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
  assert.ok(safeAudit.liquidity.referencePriceUsd > 0);
  assert.ok(safeAudit.liquidity.executionPriceUsd > 0);
  assert.ok(Number.isInteger(safeAudit.liquidity.priceGapBps));

  const depthRpc = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 'live-depth',
    method: 'tools/call',
    params: { name: 'verify_pool_depth_and_impact', arguments: { mint: WIF_MINT, amountUsd: 1000 } },
  });
  const depth = depthRpc.result.structuredContent;
  assert.equal(depth.referencePriceUsd, safeAudit.liquidity.referencePriceUsd);
  assert.equal(depth.executionPriceUsd, safeAudit.liquidity.executionPriceUsd);
  assert.equal(depth.priceGapBps, safeAudit.liquidity.priceGapBps);

  // Live Solana Agent Kit middleware: ALLOW returns verified receipt; BLOCK throws SLIPSENTRY_BLOCKED
  const allowedReceipt = await assertSafeBeforeSign({ outputMint: WIF_MINT, amountUsd: 1000 });
  assert.equal(allowedReceipt.payload.verdict, 'ALLOW');

  await assert.rejects(
    () => assertSafeBeforeSign({ outputMint: WIF_MINT, amountUsd: 100000 }),
    (err) => err && err.code === 'SLIPSENTRY_BLOCKED' && err.audit?.verdict === 'BLOCK',
  );

  // Live MCP: Whale-concentrated TRUMP -> BLOCK, and verifying its receipt returns valid=true, authorizedToSign=false
  const trumpRes = await app.request('/api/audit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ outputMint: TRUMP_MINT, amountUsd: 2000 }),
  });
  assert.equal(trumpRes.status, 200);
  const trumpData = await trumpRes.json();
  assert.equal(trumpData.audit.verdict, 'BLOCK');
  assert.ok(trumpData.audit.reasonCodes.includes('TOP10_CONCENTRATION_EXCEEDED'));

  const verifyBlockRes = await app.request('/api/verify-receipt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ receipt: trumpData.audit.receipt }),
  });
  assert.equal(verifyBlockRes.status, 200);
  const verifyBlockJson = await verifyBlockRes.json();
  assert.equal(verifyBlockJson.valid, true);
  assert.equal(verifyBlockJson.authorizedToSign, false);
  assert.equal(verifyBlockJson.authorizationReason, 'VERDICT_NOT_ALLOW');
});
