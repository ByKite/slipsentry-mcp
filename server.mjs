import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ATTRIBUTION, ATTRIBUTION_URL, getCoinGeckoHealth } from './lib/coingecko.mjs';
import {
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  MCP_TOOLS,
  handleJsonRpcMessage,
} from './lib/mcp.mjs';
import { DEFAULT_POLICY, getSigningMode, verifyPolicyReceipt } from './lib/policy.mjs';
import { USDC_MINT } from './lib/solana.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, 'dist');
const startedAt = Date.now();

export const LIVE_PRESETS = [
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

function buildAllowedOrigins() {
  const set = new Set([
    'https://slipsentry.thecode.blog',
    'http://localhost:5175',
    'http://127.0.0.1:5175',
    'http://localhost:8445',
    'http://127.0.0.1:8445',
  ]);
  const pub = (process.env.PUBLIC_BASE_URL || '').trim();
  if (pub) {
    try {
      set.add(new URL(pub).origin);
    } catch {
      // Ignore invalid env URL
    }
  }
  for (const extra of (process.env.ALLOWED_ORIGINS || '').split(',')) {
    const v = extra.trim();
    if (v) set.add(v);
  }
  return set;
}

function getClientIp(c) {
  const xff = c.req.header('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  const realIp = c.req.header('x-real-ip');
  if (realIp) return realIp.trim();
  return 'local';
}

export function createApp(options = {}) {
  const app = new Hono();
  const allowedOrigins = buildAllowedOrigins();
  const rateLimitPerMin = Number(options.rateLimitPerMin ?? process.env.RATE_LIMIT_PER_MIN ?? 60);
  const maxConcurrentAudits = Number(options.maxConcurrentAudits ?? process.env.MAX_CONCURRENT_AUDITS ?? 12);
  const ipBuckets = new Map();
  let activeAudits = 0;

  function checkRateLimit(c) {
    if (rateLimitPerMin <= 0) return true;
    const now = Date.now();
    const ip = getClientIp(c);
    let bucket = ipBuckets.get(ip);
    if (!bucket || now >= bucket.resetAt) {
      if (ipBuckets.size >= 1000) {
        const firstKey = ipBuckets.keys().next().value;
        if (firstKey !== undefined) ipBuckets.delete(firstKey);
      }
      bucket = { count: 0, resetAt: now + 60_000 };
      ipBuckets.set(ip, bucket);
    }
    bucket.count += 1;
    return bucket.count <= rateLimitPerMin;
  }

  function isOriginAllowed(c) {
    const origin = c.req.header('origin');
    // Allow non-browser headless MCP agents / curl / CLI tools (no Origin header)
    if (!origin) return true;
    if (allowedOrigins.has(origin)) return true;
    try {
      const parsed = new URL(origin);
      const reqHost = c.req.header('host');
      if (reqHost && parsed.host === reqHost) return true;
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') return true;
    } catch {
      return false;
    }
    return false;
  }

  async function withConcurrencyGuard(fn) {
    if (activeAudits >= maxConcurrentAudits) {
      const err = new Error('Server busy: concurrent audit limit reached. Retry shortly.');
      err.code = 'CONCURRENCY_LIMIT';
      throw err;
    }
    activeAudits += 1;
    try {
      return await fn();
    } finally {
      activeAudits -= 1;
    }
  }

  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (!c.req.path.startsWith('/api/') && !c.req.path.startsWith('/mcp')) {
      c.header('X-Frame-Options', 'SAMEORIGIN');
    }
  });

  app.get('/api/health', (c) => {
    return c.json({
      ok: true,
      service: 'slipsentry-mcp',
      version: MCP_SERVER_INFO.version,
      mcpProtocolVersion: MCP_PROTOCOL_VERSION,
      mcpTools: MCP_TOOLS.map((t) => t.name),
      signingMode: getSigningMode(),
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      coingecko: getCoinGeckoHealth(),
      attribution: ATTRIBUTION,
      attributionUrl: ATTRIBUTION_URL,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/presets', (c) => {
    const baseUrl = (process.env.PUBLIC_BASE_URL || 'https://slipsentry.thecode.blog').replace(/\/$/, '');
    return c.json({
      presets: LIVE_PRESETS,
      defaultPolicy: DEFAULT_POLICY,
      mcpEndpoint: `${baseUrl}/mcp`,
      mcpDiscoveryUrl: `${baseUrl}/api/mcp-info`,
      attribution: ATTRIBUTION,
      attributionUrl: ATTRIBUTION_URL,
    });
  });

  // Human / tool JSON discovery endpoint (kept separate from /mcp to satisfy MCP 2025-03-26 GET 405 spec)
  app.get('/api/mcp-info', (c) => {
    const baseUrl = (process.env.PUBLIC_BASE_URL || 'https://slipsentry.thecode.blog').replace(/\/$/, '');
    return c.json({
      serverInfo: MCP_SERVER_INFO,
      protocolVersion: MCP_PROTOCOL_VERSION,
      transport: 'streamable-http-jsonrpc-2.0',
      endpoint: `${baseUrl}/mcp`,
      usage: 'POST JSON-RPC 2.0 requests (initialize, tools/list, tools/call) to /mcp',
      tools: MCP_TOOLS,
      attribution: ATTRIBUTION,
      attributionUrl: ATTRIBUTION_URL,
    });
  });

  // MCP 2025-03-26 Streamable HTTP transport: server does not offer GET SSE stream -> MUST return 405
  app.get('/mcp', (c) => {
    c.header('Allow', 'POST');
    return c.json(
      {
        error: 'Method Not Allowed: GET SSE stream is not offered on /mcp. Send JSON-RPC 2.0 via POST /mcp, or inspect GET /api/mcp-info.',
        protocolVersion: MCP_PROTOCOL_VERSION,
      },
      405,
    );
  });

  // Streamable HTTP MCP JSON-RPC 2.0 endpoint
  app.post('/mcp', async (c) => {
    if (!isOriginAllowed(c)) {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32003, message: 'Forbidden browser Origin.' } },
        403,
      );
    }

    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON payload.' } },
        400,
      );
    }

    const items = Array.isArray(body) ? body : [body];
    const hasUpstreamToolCall = items.some((m) => m && m.method === 'tools/call');
    if (hasUpstreamToolCall && !checkRateLimit(c)) {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32029, message: 'Rate limit exceeded. Retry in a minute.' } },
        429,
      );
    }

    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > 10) {
        return c.json(
          { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch size must be 1..10.' } },
          400,
        );
      }
      try {
        const execBatch = async () =>
          (await Promise.all(body.map((item) => handleJsonRpcMessage(item)))).filter((r) => r !== null);
        const results = hasUpstreamToolCall ? await withConcurrencyGuard(execBatch) : await execBatch();
        if (results.length === 0) {
          return c.body(null, 202);
        }
        return c.json(results);
      } catch (err) {
        if (err?.code === 'CONCURRENCY_LIMIT') {
          return c.json(
            { jsonrpc: '2.0', id: null, error: { code: -32029, message: err.message } },
            429,
          );
        }
        throw err;
      }
    }

    try {
      const reply = hasUpstreamToolCall
        ? await withConcurrencyGuard(() => handleJsonRpcMessage(body))
        : await handleJsonRpcMessage(body);
      if (reply === null) {
        return c.body(null, 202);
      }
      return c.json(reply);
    } catch (err) {
      if (err?.code === 'CONCURRENCY_LIMIT') {
        return c.json(
          { jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32029, message: err.message } },
          429,
        );
      }
      throw err;
    }
  });

  // Workbench endpoint: executes the exact MCP tools/call wire format and returns both audit + raw JSON-RPC wire trace
  app.post('/api/audit', async (c) => {
    if (!isOriginAllowed(c)) {
      return c.json({ error: 'Forbidden browser Origin.' }, 403);
    }
    if (!checkRateLimit(c)) {
      return c.json({ error: 'Rate limit exceeded. Retry in a minute.' }, 429);
    }

    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body.' }, 400);
    }

    const rpcRequest = {
      jsonrpc: '2.0',
      id: `audit-${Date.now()}`,
      method: 'tools/call',
      params: {
        name: 'audit_solana_trade',
        arguments: {
          outputMint: body.outputMint,
          inputMint: body.inputMint || USDC_MINT,
          amountUsd: Number(body.amountUsd),
          policy: body.policy || {},
          forceRefresh: Boolean(body.forceRefresh),
        },
      },
    };

    let rpcResponse;
    try {
      rpcResponse = await withConcurrencyGuard(() => handleJsonRpcMessage(rpcRequest));
    } catch (err) {
      if (err?.code === 'CONCURRENCY_LIMIT') {
        return c.json({ error: err.message }, 429);
      }
      throw err;
    }
    if (rpcResponse?.error) {
      return c.json({ error: rpcResponse.error.message, mcpWire: { request: rpcRequest, response: rpcResponse } }, 400);
    }
    if (rpcResponse?.result?.isError) {
      return c.json(
        {
          error: rpcResponse.result.content?.[0]?.text || 'Audit failed',
          mcpWire: { request: rpcRequest, response: rpcResponse },
        },
        400,
      );
    }

    return c.json({
      audit: rpcResponse.result.structuredContent,
      mcpWire: {
        endpoint: '/mcp',
        request: rpcRequest,
        response: rpcResponse,
      },
    });
  });

  app.post('/api/verify-receipt', async (c) => {
    if (!isOriginAllowed(c)) {
      return c.json({ error: 'Forbidden browser Origin.' }, 403);
    }
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body.' }, 400);
    }
    const result = verifyPolicyReceipt(body.receipt ?? body, Date.now(), body.expected || {});
    return c.json(result);
  });

  if (existsSync(distDir)) {
    app.use('/assets/*', serveStatic({ root: './dist' }));
    app.use('/favicon.svg', serveStatic({ root: './dist' }));
    const indexHtmlPath = path.join(distDir, 'index.html');
    app.get('*', (c) => {
      if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/mcp')) {
        return c.json({ error: 'Not found' }, 404);
      }
      const html = readFileSync(indexHtmlPath, 'utf8');
      return c.html(html);
    });
  }

  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8445);
  const app = createApp();
  serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, (info) => {
    console.log(`[slipsentry-mcp] listening on http://0.0.0.0:${info.port}`);
  });
}
