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

export function createApp() {
  const app = new Hono();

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
      attribution: ATTRIBUTION,
      attributionUrl: ATTRIBUTION_URL,
    });
  });

  // Discovery GET on /mcp
  app.get('/mcp', (c) => {
    return c.json({
      serverInfo: MCP_SERVER_INFO,
      protocolVersion: MCP_PROTOCOL_VERSION,
      transport: 'streamable-http-jsonrpc-2.0',
      usage: 'POST JSON-RPC 2.0 requests (initialize, tools/list, tools/call) to /mcp',
      tools: MCP_TOOLS,
      attribution: ATTRIBUTION,
      attributionUrl: ATTRIBUTION_URL,
    });
  });

  // Streamable HTTP MCP JSON-RPC 2.0 endpoint
  app.post('/mcp', async (c) => {
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON payload.' } },
        400,
      );
    }

    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > 10) {
        return c.json(
          { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch size must be 1..10.' } },
          400,
        );
      }
      const results = (await Promise.all(body.map((item) => handleJsonRpcMessage(item)))).filter(
        (r) => r !== null,
      );
      return c.json(results);
    }

    const reply = await handleJsonRpcMessage(body);
    if (reply === null) {
      return c.body(null, 202);
    }
    return c.json(reply);
  });

  // Workbench endpoint: executes the exact MCP tools/call wire format and returns both audit + raw JSON-RPC wire trace
  app.post('/api/audit', async (c) => {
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

    const rpcResponse = await handleJsonRpcMessage(rpcRequest);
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
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body.' }, 400);
    }
    const result = verifyPolicyReceipt(body.receipt ?? body);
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
