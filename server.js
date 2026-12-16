// RoomGlow SenseNova proxy — key stays server-side (env only).
const http = require('http');

const PORT = process.env.PORT || 8080;
const KEY = process.env.SENSENOVA_API_KEY || '';
const UPSTREAM = process.env.SENSENOVA_UPSTREAM || 'https://token.sensenova.cn/v1/images/edits';
const PER_DAY = parseInt(process.env.PER_DEVICE_PER_DAY || '3', 10);
const GLOBAL_DAY = parseInt(process.env.GLOBAL_PER_DAY || '60', 10);
const MAX_BODY = parseInt(process.env.MAX_BODY_BYTES || String(6 * 1024 * 1024), 10);

let day = '', counts = new Map(), globalCount = 0;
function roll() {
  const d = new Date().toISOString().slice(0, 10);
  if (d !== day) { day = d; counts = new Map(); globalCount = 0; }
}
function cors(req, res) {
  // No cookies/credentials on this API; rate limit is IP+device+global.
  // Allow any origin: in-app WebView origin is not reliably null/muse.ai,
  // and a narrow whitelist made the CORS preflight fail (Failed to fetch).
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Device-Id');
  res.setHeader('Access-Control-Max-Age', '86400');
}
function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
}

const server = http.createServer((req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.url === '/health') return json(res, 200, { ok: true, keyConfigured: !!KEY });
  if (req.method !== 'POST' || req.url !== '/api/edit') return json(res, 404, { error: 'not found' });
  if (!KEY) return json(res, 503, { error: 'proxy not configured' });

  let size = 0; const chunks = [];
  req.on('data', c => { size += c.length; if (size > MAX_BODY) { json(res, 413, { error: 'image too large' }); req.destroy(); } else chunks.push(c); });
  req.on('end', async () => {
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { return json(res, 400, { error: 'bad json' }); }
    const prompt = String(body.prompt || '').slice(0, 2000);
    const image = String(body.image || '');
    if (!prompt || !image.startsWith('data:image/')) return json(res, 400, { error: 'prompt and image required' });

    roll();
    // Railway appends the real client IP last; earlier XFF entries are client-supplied and spoofable.
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    const ip = xff[xff.length - 1] || req.socket.remoteAddress || '';
    const device = String(req.headers['x-device-id'] || body.deviceId || '').slice(0, 64);
    // Limit by IP alone and by device alone: rotating either one must not reset the quota.
    const ids = ['ip:' + ip];
    if (device) ids.push('dev:' + device);
    if (globalCount >= GLOBAL_DAY) return json(res, 429, { error: 'daily quota reached, try tomorrow or use your own key' });
    if (ids.some(id => (counts.get(id) || 0) >= PER_DAY)) return json(res, 429, { error: 'free trial used up today, use your own SenseNova key' });
    // Reserve before calling upstream so parallel requests cannot all pass the check;
    // released again on failure so failed generations do not burn the trial.
    ids.forEach(id => counts.set(id, (counts.get(id) || 0) + 1));
    globalCount++;
    const release = () => { ids.forEach(id => counts.set(id, Math.max(0, (counts.get(id) || 1) - 1))); globalCount = Math.max(0, globalCount - 1); };

    try {
      const r = await fetch(UPSTREAM, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
        body: JSON.stringify({
          model: 'sensenova-u1.6-lite', prompt,
          images: [{ image_url: image }],
          size: 'auto', watermark: false, response_format: 'url'
        })
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) { release(); return json(res, 502, { error: 'upstream failed', status: r.status }); }
      const url = data && data.data && data.data[0] && data.data[0].url;
      if (!url) { release(); return json(res, 502, { error: 'upstream no image' }); }
      json(res, 200, { url, remainingToday: Math.max(0, PER_DAY - Math.max(...ids.map(id => counts.get(id) || 0))) });
    } catch { release(); json(res, 502, { error: 'upstream unreachable' }); }
  });
});
server.listen(PORT, () => console.log('roomglow-proxy on', PORT));
