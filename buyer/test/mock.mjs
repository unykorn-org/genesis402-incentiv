import http from 'node:http';

export const USDC = '0x16e43840d8D79896A389a3De85aB0B0210C05685';
export const PAYTO = '0x2222222222222222222222222222222222222222';

export function option(over = {}) {
  return { scheme: 'incentiv-eoa-tx', network: 'eip155:24101', asset: USDC, amount: '10000', payTo: PAYTO, maxTimeoutSeconds: 120, extra: {}, ...over };
}

function listen(server) {
  return new Promise((res) => server.listen(0, '127.0.0.1', () => res(`http://127.0.0.1:${server.address().port}`)));
}

export async function startFacilitator() {
  const state = { settles: 0, verifies: 0, bodies: [] };
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      const j = b ? JSON.parse(b) : {};
      state.bodies.push({ url: req.url, body: j });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/verify') { state.verifies++; return res.end(JSON.stringify({ isValid: true })); }
      if (req.url === '/settle') { state.settles++; return res.end(JSON.stringify({ success: true, transaction: '0x' + 'cd'.repeat(32), network: 'eip155:24101' })); }
      res.statusCode = 404; res.end('{}');
    });
  });
  const url = await listen(server);
  return { url, state, close: () => new Promise((r) => server.close(r)) };
}

// Mock seller: 402 until a PAYMENT-SIGNATURE arrives, then asks the mock facilitator to settle and returns 200.
// alwaysRefuse: keep answering 402 even with a payment (tests that the client never pays twice).
export async function startSeller({ accepts, facilitatorUrl, alwaysRefuse = false }) {
  const state = { requests: [], payments: [] };
  const server = http.createServer(async (req, res) => {
    const sig = req.headers['payment-signature'];
    state.requests.push({ method: req.method, url: req.url, hasPayment: !!sig });
    if (!sig || alwaysRefuse) {
      if (sig) state.payments.push(JSON.parse(Buffer.from(sig, 'base64').toString()));
      const body = { x402Version: 2, error: 'payment_required', resource: { url: req.url }, accepts };
      res.statusCode = 402;
      res.setHeader('content-type', 'application/json');
      res.setHeader('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(body)).toString('base64'));
      return res.end(JSON.stringify(body));
    }
    const payment = JSON.parse(Buffer.from(sig, 'base64').toString());
    state.payments.push(payment);
    await fetch(facilitatorUrl + '/settle', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x402Version: 2, paymentPayload: payment, paymentRequirements: payment.accepted }) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, delivered: 'task-result' }));
  });
  const url = await listen(server);
  return { url, state, close: () => new Promise((r) => server.close(r)) };
}

export async function startRpc({ chainId = 24101, gasPrice = '0x3b9aca00' } = {}) {
  const state = { calls: [] };
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      const { id, method, params } = JSON.parse(b);
      state.calls.push({ method, params });
      const table = {
        eth_chainId: '0x' + chainId.toString(16),
        eth_getTransactionCount: '0x7',
        eth_gasPrice: gasPrice,
        eth_maxPriorityFeePerGas: '0x3b9aca00'
      };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: table[method] ?? null }));
    });
  });
  const url = await listen(server);
  return { url, state, close: () => new Promise((r) => server.close(r)) };
}
