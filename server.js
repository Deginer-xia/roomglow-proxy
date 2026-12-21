// RoomGlow SenseNova proxy — key stays server-side (env only).
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8080;
const KEY = process.env.SENSENOVA_API_KEY || '';
const UPSTREAM = process.env.SENSENOVA_UPSTREAM || 'https://token.sensenova.cn/v1/images/edits';
const CHAT_UPSTREAM = process.env.SENSENOVA_CHAT_UPSTREAM || 'https://token.sensenova.cn/v1/chat/completions';
const PROMPT_GLOBAL_DAY = parseInt(process.env.PROMPT_GLOBAL_PER_DAY || '300', 10);
const PER_DAY = parseInt(process.env.PER_DEVICE_PER_DAY || '3', 10);
const GLOBAL_DAY = parseInt(process.env.GLOBAL_PER_DAY || '60', 10);
const MAX_BODY = parseInt(process.env.MAX_BODY_BYTES || String(6 * 1024 * 1024), 10);

let day = '', counts = new Map(), globalCount = 0, promptGlobal = 0;
function roll() {
  const d = new Date().toISOString().slice(0, 10);
  if (d !== day) { day = d; counts = new Map(); globalCount = 0; promptGlobal = 0; }
}
const PROMPT_SYSTEM = `你是室内设计图生图提示词专家。看房间照片，分析用户意图（想改什么、保留什么、风格、预算感），提炼一条精准的图生图编辑提示词。
硬约束必须写进提示词：保持同一房间、同一墙体门窗位置尺寸、同一相机视角与构图，只改造装修与软装；材质、颜色、灯光、家具款式写具体；符合预算档位（低预算写平价可落地材料，高预算才写高端材质）；写明负面约束：不要改结构、不要增减门窗、不要变形扭曲、不要多余家具、不要文字水印、不要人物。
有参考图时：只借鉴参考图的风格配色材质，不照搬其空间结构。
只输出 JSON：{"intent":"一句话中文意图研判","prompt":"最终图生图提示词（中文，200-400字，具体可执行）"}，不要其它文字。`;
function cors(req, res) {
  // No cookies/credentials on this API; rate limit is IP+device+global.
  // Allow any origin: in-app WebView origin is not reliably null/muse.ai,
  // and a narrow whitelist made the CORS preflight fail (Failed to fetch).
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Device-Id');
  res.setHeader('Access-Control-Max-Age', '86400');
  // Allow embedding in the Merry Shipmas app (feedback preview iframe).
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://app.merryshipmas.com https://*.merryshipmas.com");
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
  if (req.method === 'GET' || req.method === 'HEAD') {
    const routes = { '/': 'index.html', '/index.html': 'index.html' };
    const asset = /^\/assets\/([a-z]+\.jpg)$/.exec(req.url || '');
    const file = routes[req.url] || (asset && path.join('assets', asset[1]));
    if (file) {
      const full = path.join(__dirname, 'public', file);
      return fs.readFile(full, (err, data) => {
        if (err) return json(res, 404, { error: 'not found' });
        res.writeHead(200, { 'Content-Type': file.endsWith('.jpg') ? 'image/jpeg' : 'text/html; charset=utf-8', 'Cache-Control': file.endsWith('.jpg') ? 'public, max-age=86400' : 'no-cache', 'Content-Length': data.length });
        res.end(req.method === 'HEAD' ? undefined : data);
      });
    }
  }
  if (req.method !== 'POST' || !['/api/edit', '/api/prompt'].includes(req.url)) return json(res, 404, { error: 'not found' });
  if (!KEY) return json(res, 503, { error: 'proxy not configured' });

  let size = 0; const chunks = [];
  req.on('data', c => { size += c.length; if (size > MAX_BODY) { json(res, 413, { error: 'image too large' }); req.destroy(); } else chunks.push(c); });
  req.on('end', async () => {
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { return json(res, 400, { error: 'bad json' }); }
    const prompt = String(body.prompt || '').slice(0, 2000);
    const image = String(body.image || '');
    if (!image.startsWith('data:image/')) return json(res, 400, { error: 'image required' });
    if (req.url === '/api/edit' && !prompt) return json(res, 400, { error: 'prompt and image required' });

    roll();
    if (req.url === '/api/prompt') {
      // Intent analysis does not consume a trial; only a global daily fuse.
      if (promptGlobal >= PROMPT_GLOBAL_DAY) return json(res, 429, { error: 'daily analysis quota reached' });
      promptGlobal++;
      const wish = String(body.wish || body.prompt || '').slice(0, 1000);
      const ctx = [
        wish && '用户想改：' + wish,
        body.style && '风格：' + String(body.style).slice(0, 100),
        body.budget && '预算：' + String(body.budget).slice(0, 100),
        body.room && '空间：' + String(body.room).slice(0, 100),
        body.referenceNote && '参考图说明：' + String(body.referenceNote).slice(0, 300)
      ].filter(Boolean).join('\n') || '用户未写具体要求，按照片现状做合理焕新。';
      const content = [{ type: 'text', text: ctx }, { type: 'image_url', image_url: { url: image } }];
      const ref = String(body.referenceImage || '');
      if (ref.startsWith('data:image/')) content.push({ type: 'image_url', image_url: { url: ref } });
      try {
        const r = await fetch(CHAT_UPSTREAM, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
          body: JSON.stringify({
            model: 'sensenova-6.8-flash',
            messages: [{ role: 'system', content: PROMPT_SYSTEM }, { role: 'user', content }],
            temperature: 0.4, max_tokens: 1200
          })
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) { promptGlobal--; return json(res, 502, { error: 'analysis upstream failed', status: r.status }); }
        let rawContent = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || '';
        if (Array.isArray(rawContent)) rawContent = rawContent.map(p => (p && (p.text || p.content)) || '').join('');
        const text = String(rawContent || '');
        // Loose parse: fences anywhere, prose around JSON, trailing commas,
        // truncated output. A parse miss must never surface as an error —
        // salvage fields, else use plain prose, else let client fall back.
        const looseParse = (raw) => {
          const candidates = [raw.trim()];
          const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
          if (fence) candidates.push(fence[1].trim());
          const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
          if (a >= 0 && b > a) candidates.push(raw.slice(a, b + 1));
          for (const c of candidates) {
            try { return JSON.parse(c); } catch {}
            try { return JSON.parse(c.replace(/,\s*([}\]])/g, '$1')); } catch {}
          }
          const out = {}; let found = false;
          for (const k of ['intent', 'prompt']) {
            const m = raw.match(new RegExp('"' + k + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*?)(?:"|\\s*[,}]|\\s*$)'));
            if (m) { try { out[k] = JSON.parse('"' + m[1] + '"'); } catch { out[k] = m[1]; } found = true; }
          }
          return found ? out : null;
        };
        const parsed = looseParse(text);
        let finalPrompt = String((parsed && (parsed.prompt || parsed.refinedPrompt)) || '').trim();
        if (!finalPrompt) {
          const plain = text.replace(/```(?:json)?/gi, '').trim();
          if (plain && !plain.startsWith('{') && plain.length > 20) finalPrompt = plain;
        }
        finalPrompt = finalPrompt.slice(0, 2000);
        if (!finalPrompt) { promptGlobal--; return json(res, 502, { error: 'analysis empty' }); }
        return json(res, 200, { prompt: finalPrompt, intent: String((parsed && parsed.intent) || '').slice(0, 200) });
      } catch { promptGlobal--; return json(res, 502, { error: 'analysis unreachable' }); }
    }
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
