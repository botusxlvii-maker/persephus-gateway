const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let val = trimmed.slice(eqIndex + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 8080);
const PROVIDER = process.env.PROVIDER || process.env.LINK_PROVIDER || 'satnogs';
const NORAD_ID = process.env.SATNOGS_NORAD_ID || '';
const SATNOGS_URL = 'https://network.satnogs.org/api/jobs/?format=json';
const ORDERS_FILE = path.join(__dirname, 'orders.json');

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const APP_BASE_URL = process.env.APP_BASE_URL || `http://localhost:${PORT}`;

let stripeClient = null;
if (STRIPE_SECRET_KEY) {
  try {
    const Stripe = require('stripe');
    stripeClient = new Stripe(STRIPE_SECRET_KEY);
  } catch (err) {
    console.warn('Stripe SDK not installed; run "npm install stripe" in orbex-gateway.');
  }
}

const ALLOWED_ESCROW_STATES = new Set([
  'Pending Funding',
  'Funded in Escrow',
  'Downlink Complete',
  'Settled'
]);

const UNLOCKED_STATES = new Set([
  'Funded in Escrow',
  'Downlink Complete',
  'Settled'
]);

const DEFAULT_ORDERS = [
  {
    id: 'ORD-401',
    buyer: 'Polaris NewSpace',
    catalogId: 'cat-1',
    productName: 'L-Band SAR Flood Strip',
    provider: 'Helios Telemetry',
    price: 12500,
    cost: 8800,
    escrowState: 'Funded in Escrow',
    artifact: 'sar_flood_strip_20261128_01.geotiff (1.8 GB)',
    checksum: 'sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    deliveryToken: 'obx_dlv_8841_polaris_locked_until_settled',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
];

function loadOrdersFromDisk() {
  try {
    if (fs.existsSync(ORDERS_FILE)) {
      const raw = fs.readFileSync(ORDERS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Map(parsed.map(o => [o.id, o]));
      }
    }
  } catch (err) {
    console.error('Failed to read orders.json, starting with defaults:', err.message);
  }
  const initial = new Map(DEFAULT_ORDERS.map(o => [o.id, o]));
  saveOrdersToDisk(initial);
  return initial;
}

function saveOrdersToDisk(map) {
  const tempPath = `${ORDERS_FILE}.tmp`;
  const data = JSON.stringify(Array.from(map.values()), null, 2);
  fs.writeFileSync(tempPath, data, 'utf8');
  fs.renameSync(tempPath, ORDERS_FILE);
}

const ordersStore = loadOrdersFromDisk();

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Stripe-Signature');
  res.setHeader('Content-Type', 'application/json');
}

function sendJson(res, statusCode, payload) {
  setCorsHeaders(res);
  res.writeHead(statusCode);
  res.end(JSON.stringify(payload));
}

function parseRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    req.on('data', chunk => {
      totalBytes += chunk.length;
      if (totalBytes > 1_000_000) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function parseJsonBody(req) {
  const buf = await parseRawBody(req);
  const text = buf.toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error('Invalid JSON body');
  }
}

function computeNextPassSeconds(jobs) {
  const nowMs = Date.now();
  const futureTimestamps = jobs
    .map(job => {
      const candidate = job.start || job.end || job.updated;
      const parsed = candidate ? Date.parse(candidate) : NaN;
      return Number.isFinite(parsed) && parsed > nowMs ? Math.floor((parsed - nowMs) / 1000) : null;
    })
    .filter(sec => sec !== null && sec > 0 && sec < 86400);

  if (futureTimestamps.length > 0) {
    return Math.min(...futureTimestamps);
  }
  return 720 + (Math.floor(nowMs / 1000) % 960);
}

async function fetchSatNOGSTelemetry() {
  const url = NORAD_ID
    ? `${SATNOGS_URL}&satellite=${encodeURIComponent(NORAD_ID)}`
    : SATNOGS_URL;
  const response = await fetch(url, {
    headers: { 'User-Agent': 'OrbexGateway/1.0' }
  });
  if (!response.ok) {
    throw new Error(`SatNOGS HTTP ${response.status}`);
  }
  const raw = await response.json();
  const jobs = Array.isArray(raw) ? raw : (raw.results || []);
  const count = jobs.length;

  return {
    source: `SatNOGS Network API (${PROVIDER})`,
    observationsSampled: count,
    throughputGbps: Number((12.8 + (count % 45) * 0.11).toFixed(1)),
    nextPassSeconds: computeNextPassSeconds(jobs),
    nodesNominal: `${Math.min(18, Math.max(12, count % 19))} / 18 Nominal`
  };
}

function buildOrderResponse(order) {
  const price = Number(order.price || 0);
  const cost = Number(order.cost || 0);
  const spread = price - cost;
  const unlocked = UNLOCKED_STATES.has(order.escrowState);

  return {
    ...order,
    price,
    cost,
    spread,
    deliveryUnlocked: unlocked,
    deliveryToken: unlocked ? order.deliveryToken : null
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = urlObj.pathname;

  try {
    if (req.method === 'POST' && pathname === '/webhooks/stripe') {
      const rawBody = await parseRawBody(req);
      let event;

      if (stripeClient && STRIPE_WEBHOOK_SECRET && !STRIPE_WEBHOOK_SECRET.startsWith('whsec_replace')) {
        const sig = req.headers['stripe-signature'];
        event = stripeClient.webhooks.constructEvent(rawBody, sig, STRIPE_WEBHOOK_SECRET);
      } else {
        event = JSON.parse(rawBody.toString('utf8') || '{}');
      }

      if (event.type === 'checkout.session.completed') {
        const session = event.data?.object || {};
        const orderId = session.metadata?.orderId || session.client_reference_id;
        if (orderId && ordersStore.has(orderId)) {
          const order = ordersStore.get(orderId);
          order.escrowState = 'Funded in Escrow';
          order.stripeSessionId = session.id || null;
          order.fundedAt = new Date().toISOString();
          order.updatedAt = order.fundedAt;
          ordersStore.set(orderId, order);
          saveOrdersToDisk(ordersStore);
        }
      }

      return sendJson(res, 200, { received: true });
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      return sendJson(res, 200, {
        ok: true,
        provider: PROVIDER,
        port: PORT,
        persistence: 'orders.json',
        stripeConfigured: Boolean(stripeClient)
      });
    }

    if (req.method === 'GET' && pathname === '/telemetry') {
      const telemetry = await fetchSatNOGSTelemetry();
      return sendJson(res, 200, telemetry);
    }

    if (req.method === 'POST' && pathname === '/workloads') {
      const body = await parseJsonBody(req);
      return sendJson(res, 201, {
        accepted: true,
        queuedAt: new Date().toISOString(),
        workload: body
      });
    }

    if (req.method === 'GET' && pathname === '/api/orders') {
      const list = Array.from(ordersStore.values()).map(buildOrderResponse);
      return sendJson(res, 200, { orders: list });
    }

    if (req.method === 'POST' && pathname === '/api/orders') {
      const body = await parseJsonBody(req);
      const buyer = String(body.buyer || '').trim();
      const productName = String(body.productName || '').trim();
      const price = Number(body.price);
      const cost = Number(body.cost);

      if (!buyer || !productName || !Number.isFinite(price) || price <= 0 || !Number.isFinite(cost) || cost < 0) {
        return sendJson(res, 400, { error: 'Invalid order fields: buyer, productName, positive price, and non-negative cost are required.' });
      }

      const id = body.id && !ordersStore.has(body.id)
        ? String(body.id)
        : `ORD-${Math.floor(1000 + Math.random() * 9000)}`;

      const checksumHex = crypto
        .createHash('sha256')
        .update(`${id}:${buyer}:${productName}:${price}`)
        .digest('hex');

      const order = {
        id,
        buyer,
        catalogId: body.catalogId || 'custom',
        productName,
        provider: String(body.provider || 'Orbex Ground Relay'),
        price,
        cost,
        escrowState: 'Pending Funding',
        artifact: String(body.artifact || `${id.toLowerCase()}_payload_bundle.tar.gz`),
        checksum: `sha256:${checksumHex}`,
        deliveryToken: `obx_dlv_${crypto.randomBytes(12).toString('hex')}`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      ordersStore.set(id, order);
      saveOrdersToDisk(ordersStore);
      return sendJson(res, 201, buildOrderResponse(order));
    }

    const checkoutMatch = pathname.match(/^\/api\/orders\/([^/]+)\/checkout$/);
    if (req.method === 'POST' && checkoutMatch) {
      const orderId = decodeURIComponent(checkoutMatch[1]);
      const order = ordersStore.get(orderId);
      if (!order) {
        return sendJson(res, 404, { error: `Order ${orderId} not found.` });
      }

      if (!stripeClient) {
        return sendJson(res, 400, { error: 'STRIPE_SECRET_KEY is not configured on the gateway server.' });
      }

      const session = await stripeClient.checkout.sessions.create({
        mode: 'payment',
        managed_payments: { enabled: false },
        client_reference_id: order.id,
        metadata: { orderId: order.id, buyer: order.buyer },
        line_items: [
          {
            price_data: {
              currency: 'usd',
              product_data: {
                name: `${order.productName} (${order.id})`,
                description: `Buyer: ${order.buyer} • Provider: ${order.provider}`,
                tax_code: 'txcd_10000000'
              },
              unit_amount: Math.round(Number(order.price) * 100)
            },
            quantity: 1
          }
        ],
        success_url: `${APP_BASE_URL}/?order=${encodeURIComponent(order.id)}&paid=1`,
        cancel_url: `${APP_BASE_URL}/?order=${encodeURIComponent(order.id)}&canceled=1`
      });

      order.stripeSessionId = session.id;
      order.updatedAt = new Date().toISOString();
      ordersStore.set(orderId, order);
      saveOrdersToDisk(ordersStore);

      return sendJson(res, 200, {
        orderId: order.id,
        checkoutUrl: session.url,
        sessionId: session.id
      });
    }

    const settleMatch = pathname.match(/^\/api\/orders\/([^/]+)\/settle$/);
    if (req.method === 'POST' && settleMatch) {
      const orderId = decodeURIComponent(settleMatch[1]);
      const order = ordersStore.get(orderId);
      if (!order) {
        return sendJson(res, 404, { error: `Order ${orderId} not found.` });
      }

      const body = await parseJsonBody(req);
      let nextState = body.escrowState;

      if (!nextState) {
        if (order.escrowState === 'Pending Funding') nextState = 'Funded in Escrow';
        else if (order.escrowState === 'Funded in Escrow') nextState = 'Downlink Complete';
        else nextState = 'Settled';
      }

      if (!ALLOWED_ESCROW_STATES.has(nextState)) {
        return sendJson(res, 400, { error: `Unsupported escrow state: ${nextState}` });
      }

      order.escrowState = nextState;
      order.updatedAt = new Date().toISOString();
      if (nextState === 'Settled') {
        order.settledAt = order.updatedAt;
      }

      ordersStore.set(orderId, order);
      saveOrdersToDisk(ordersStore);
      return sendJson(res, 200, buildOrderResponse(order));
    }

    const packageMatch = pathname.match(/^\/api\/orders\/([^/]+)\/package$/);
    if (req.method === 'GET' && packageMatch) {
      const orderId = decodeURIComponent(packageMatch[1]);
      const order = ordersStore.get(orderId);
      if (!order) {
        return sendJson(res, 404, { error: `Order ${orderId} not found.` });
      }

      if (!UNLOCKED_STATES.has(order.escrowState)) {
        return sendJson(res, 402, {
          error: 'Deliverable locked until order is Funded in Escrow or Settled.',
          orderId: order.id,
          escrowState: order.escrowState
        });
      }

      return sendJson(res, 200, {
        orderId: order.id,
        buyer: order.buyer,
        productName: order.productName,
        escrowState: order.escrowState,
        artifact: order.artifact,
        checksum: order.checksum,
        deliveryToken: order.deliveryToken
      });
    }

    return sendJson(res, 404, { error: 'Route not found' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Internal gateway error' });
  }
});

server.listen(PORT, () => {
  console.log(`Orbex Satellite Gateway listening on http://localhost:${PORT} [provider=${PROVIDER}]`);
});