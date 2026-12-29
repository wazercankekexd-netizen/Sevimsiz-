const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const express = require('express');
const multer = require('multer');

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const SESSION_FILE = path.join(DATA_DIR, 'session.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.use(express.json({ limit: '10mb' }));
app.use('/uploads', express.static(UPLOAD_DIR));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_, __, cb) => cb(null, UPLOAD_DIR),
    filename: (_, file, cb) => {
      const ext = path.extname(file.originalname || '.jpg') || '.jpg';
      cb(null, `photo_${Date.now()}${ext}`);
    }
  })
});

const defaultSession = {
  token: '',
  chatId: '',
  delayMs: 2000,
  loop: true,
  lines: [],
  photoFile: '',
  running: false,
  index: 0,
  chatIndex: 0,
  renderUrl: process.env.RENDER_EXTERNAL_URL || '',
  logs: []
};

function loadSession() {
  try {
    if (fs.existsSync(SESSION_FILE)) {
      const raw = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
      return {
        ...defaultSession,
        ...raw,
        loop: raw.loop === undefined ? true : Boolean(raw.loop),
        delayMs: Math.max(300, Number(raw.delayMs) || 2000),
        index: Math.max(0, Number(raw.index) || 0),
        chatIndex: Math.max(0, Number(raw.chatIndex) || 0),
        renderUrl: process.env.RENDER_EXTERNAL_URL || raw.renderUrl || ''
      };
    }
  } catch (_) {}
  return { ...defaultSession };
}

let session = loadSession();
let sendTimer = null;
let pingTimer = null;
let isSending = false;
let saveTimer = null;

function saveSession(immediate = false) {
  const write = () => {
    try {
      fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));
    } catch (_) {}
  };
  if (immediate) {
    clearTimeout(saveTimer);
    write();
    return;
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(write, 400);
}

function addLog(status, text, persist = true) {
  session.logs.unshift({
    time: new Date().toLocaleTimeString('tr-TR'),
    status,
    text
  });
  if (session.logs.length > 200) session.logs.length = 200;
  if (persist) saveSession(false);
}

function parseChatIds(raw) {
  return String(raw || '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeToken(raw) {
  return String(raw || '').replace(/^bot/i, '').trim();
}

function postJson(urlStr, bodyObj) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const payload = JSON.stringify(bodyObj);
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve({ ok: false, description: data || 'Gecersiz JSON' });
          }
        });
      }
    );
    req.setTimeout(15000, () => req.destroy(new Error('Telegram zaman asimi')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function sendTelegramPhoto(token, chatId, filePath, caption) {
  return new Promise((resolve, reject) => {
    const boundary = '----WazerBoundary' + Date.now();
    const fileName = path.basename(filePath);
    const fileBuf = fs.readFileSync(filePath);
    const parts = [];

    const addField = (name, val) => {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${val}\r\n`
        )
      );
    };

    addField('chat_id', chatId);
    if (caption) addField('caption', caption.slice(0, 1024));

    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`
      )
    );
    parts.push(fileBuf);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

    const body = Buffer.concat(parts);
    const u = new URL(`https://api.telegram.org/bot${token}/sendPhoto`);

    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname,
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length
        }
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve({ ok: false, description: data || 'Gecersiz JSON' });
          }
        });
      }
    );
    req.setTimeout(20000, () => req.destroy(new Error('Foto yukleme zaman asimi')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function detectUrl(req) {
  if (process.env.RENDER_EXTERNAL_URL) {
    return process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, '');
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  if (!host || host.includes('localhost') || host.startsWith('127.0.0.1')) return '';
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  return `${proto}://${host}`;
}

function pingOnce(targetUrl) {
  return new Promise((resolve) => {
    try {
      const base = targetUrl.replace(/\/+$/, '');
      const u = new URL(`${base}/health`);
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.get(u, (res) => {
        res.resume();
        resolve(res.statusCode || 200);
      });
      req.setTimeout(4000, () => {
        req.destroy();
        resolve('TIMEOUT');
      });
      req.on('error', () => resolve('ERR'));
    } catch {
      resolve('ERR');
    }
  });
}

function startAutoPing() {
  clearInterval(pingTimer);
  pingTimer = setInterval(async () => {
    const target = session.renderUrl || process.env.RENDER_EXTERNAL_URL || '';
    if (!target) return;
    const code = await pingOnce(target);
    if (code !== 200) {
      addLog('PING_ERR', `${target} -> ${code}`, false);
    }
  }, 5000);
}

function scheduleNext(delayOverride) {
  clearTimeout(sendTimer);
  if (!session.running) return;
  const wait = Math.max(300, Number(delayOverride ?? session.delayMs) || 2000);
  sendTimer = setTimeout(sendTick, wait);
}

async function sendTick() {
  if (!session.running) return;
  if (isSending) {
    scheduleNext(500);
    return;
  }

  isSending = true;
  let nextDelay = session.delayMs;

  try {
    const token = normalizeToken(session.token);
    const chatIds = parseChatIds(session.chatId);

    if (!token || !chatIds.length) {
      session.running = false;
      saveSession(true);
      addLog('ERR', 'Bot Token veya Chat ID eksik. Durduruldu.');
      return;
    }

    const photoPath = session.photoFile ? path.join(UPLOAD_DIR, session.photoFile) : '';
    const hasPhoto = Boolean(photoPath && fs.existsSync(photoPath));

    if (!session.lines.length && !hasPhoto) {
      session.running = false;
      saveSession(true);
      addLog('WARN', 'Gonderilecek metin veya fotograf yok.');
      return;
    }

    const lines = session.lines.length ? session.lines : [''];
    if (session.index >= lines.length) {
      if (session.loop) {
        session.index = 0;
      } else {
        session.running = false;
        saveSession(true);
        addLog('DONE', 'Kuyruk tamamlandi.');
        return;
      }
    }

    if (session.chatIndex >= chatIds.length) {
      session.chatIndex = 0;
    }

    const chatId = chatIds[session.chatIndex];
    const text = lines[session.index];

    const tgRes = hasPhoto
      ? await sendTelegramPhoto(token, chatId, photoPath, text)
      : await postJson(`https://api.telegram.org/bot${token}/sendMessage`, {
          chat_id: chatId,
          text: text || ' '
        });

    if (tgRes && tgRes.ok) {
      addLog(
        hasPhoto ? 'PHOTO+TXT' : 'MSG',
        `[${chatId}] #${session.index + 1}: ${text || '(altyazisiz)'}`
      );
      session.chatIndex += 1;
      if (session.chatIndex >= chatIds.length) {
        session.chatIndex = 0;
        session.index += 1;
        if (session.index >= lines.length && session.loop) {
          session.index = 0;
        }
      }
      saveSession(false);
    } else {
      const desc = (tgRes && tgRes.description) || 'Telegram hatasi';
      const retryAfter = tgRes?.parameters?.retry_after;
      addLog('TG_ERR', `[${chatId}] ${desc}`);
      if (retryAfter) {
        nextDelay = Math.max(nextDelay, (Number(retryAfter) + 1) * 1000);
      } else {
        session.chatIndex += 1;
        if (session.chatIndex >= chatIds.length) {
          session.chatIndex = 0;
          session.index += 1;
        }
      }
      saveSession(false);
    }
  } catch (err) {
    addLog('ERR', err?.message || 'Ag hatasi');
    nextDelay = Math.max(nextDelay, 3000);
  } finally {
    isSending = false;
    if (session.running) {
      scheduleNext(nextDelay);
    }
  }
}

app.get('/health', (req, res) => {
  const detected = detectUrl(req);
  if (detected && detected !== session.renderUrl) {
    session.renderUrl = detected;
    saveSession(true);
  }
  res.json({ ok: true, running: session.running, renderUrl: session.renderUrl });
});

app.get('/api/state', (req, res) => {
  const detected = detectUrl(req);
  if (detected && detected !== session.renderUrl) {
    session.renderUrl = detected;
    saveSession(true);
  }
  res.json({
    ...session,
    token: session.token
  });
});

function applyConfig(body) {
  if (!body || typeof body !== 'object') return;
  if (typeof body.token === 'string') session.token = normalizeToken(body.token);
  if (typeof body.chatId === 'string') session.chatId = body.chatId.trim();
  if (body.delayMs !== undefined) session.delayMs = Math.max(300, Number(body.delayMs) || 2000);
  if (body.loop !== undefined) session.loop = Boolean(body.loop);
  if (Array.isArray(body.lines)) {
    session.lines = body.lines.map((s) => String(s).trim()).filter(Boolean);
    if (session.index >= session.lines.length) session.index = 0;
  }
  if (typeof body.renderUrl === 'string' && body.renderUrl.trim()) {
    session.renderUrl = body.renderUrl.trim().replace(/\/+$/, '');
  }
}

app.post('/api/save', (req, res) => {
  applyConfig(req.body);
  saveSession(true);
  addLog('SAVE', 'Oturum kaydedildi.');
  res.json({ ok: true });
});

app.post('/api/photo', upload.single('photo'), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: 'Dosya yok' });
  if (session.photoFile) {
    const oldPath = path.join(UPLOAD_DIR, session.photoFile);
    if (fs.existsSync(oldPath)) {
      try { fs.unlinkSync(oldPath); } catch (_) {}
    }
  }
  session.photoFile = req.file.filename;
  saveSession(true);
  addLog('PHOTO', `Fotograf yuklendi: ${req.file.filename}`);
  res.json({ ok: true, photoFile: session.photoFile });
});

app.delete('/api/photo', (req, res) => {
  if (session.photoFile) {
    const oldPath = path.join(UPLOAD_DIR, session.photoFile);
    if (fs.existsSync(oldPath)) {
      try { fs.unlinkSync(oldPath); } catch (_) {}
    }
  }
  session.photoFile = '';
  saveSession(true);
  addLog('PHOTO', 'Fotograf kaldirildi.');
  res.json({ ok: true });
});

app.post('/api/start', (req, res) => {
  applyConfig(req.body);
  session.loop = true;
  session.running = true;
  saveSession(true);
  clearTimeout(sendTimer);
  addLog('START', `Sonsuz dongu baslatildi (${session.delayMs}ms)`);
  scheduleNext(100);
  res.json({ ok: true });
});

app.post('/api/stop', (req, res) => {
  session.running = false;
  clearTimeout(sendTimer);
  saveSession(true);
  addLog('STOP', 'Durduruldu.');
  res.json({ ok: true });
});

app.post('/api/clear', (req, res) => {
  session.logs = [];
  session.index = 0;
  session.chatIndex = 0;
  saveSession(true);
  res.json({ ok: true });
});

app.get('/', (req, res) => {
  const detected = detectUrl(req);
  if (detected && detected !== session.renderUrl) {
    session.renderUrl = detected;
    saveSession(true);
  }

  res.type('html').send(`<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>WAZER TG PANEL</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; background: #070709; color: #f4f4f5; padding: 14px; }
    .wrap { max-width: 780px; margin: 0 auto; display: grid; gap: 12px; }
    .card { background: #111115; border: 1px solid #26262e; border-radius: 12px; padding: 14px; }
    h1 { margin: 0 0 10px; font-size: 18px; }
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    @media (max-width: 600px) { .grid2 { grid-template-columns: 1fr; } }
    input, select, textarea {
      width: 100%; background: #09090c; color: #f4f4f5;
      border: 1px solid #27272f; border-radius: 8px; padding: 10px; font-size: 13px;
    }
    textarea { min-height: 130px; margin-top: 8px; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 10px; }
    button { border: 0; border-radius: 8px; padding: 10px 14px; font-weight: 700; cursor: pointer; }
    .start { background: #16a34a; color: #fff; }
    .stop { background: #dc2626; color: #fff; }
    .save { background: #2563eb; color: #fff; }
    .ghost { background: #27272f; color: #e4e4e7; }
    .pill { padding: 4px 8px; border-radius: 999px; background: #1d1d24; font-size: 12px; }
    .preview { margin-top: 8px; display: flex; align-items: center; gap: 10px; }
    .preview img { width: 68px; height: 68px; object-fit: cover; border-radius: 8px; border: 1px solid #27272f; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { border-bottom: 1px solid #1d1d24; padding: 7px 6px; text-align: left; }
    .muted { color: #a1a1aa; font-size: 12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>WAZER TG PANEL (SONSUZ DONGU)</h1>
      <div class="grid2">
        <input id="token" type="password" placeholder="Telegram Bot Token" />
        <input id="chatId" type="text" placeholder="Chat ID (virgulle birden fazla da olur)" />
      </div>

      <div class="row">
        <select id="speedPreset" style="width:auto">
          <option value="1000">1 sn (1000ms)</option>
          <option value="2000" selected>2 sn (2000ms)</option>
          <option value="3500">3.5 sn (3500ms)</option>
          <option value="5000">5 sn (5000ms)</option>
          <option value="custom">Ozel ms</option>
        </select>
        <input id="delayMs" type="number" value="2000" min="300" step="100" style="width:120px" />
        <span class="pill">Sonsuz Dongu: ACIK</span>
        <label class="pill" style="cursor:pointer">.txt Yukle <input id="txtFile" type="file" accept=".txt" hidden /></label>
      </div>

      <textarea id="lines" placeholder="Her satira bir mesaj yaz. Fotograf varsa bu satirlar caption olarak gider."></textarea>

      <div class="row">
        <label class="ghost" style="padding:9px 12px;border-radius:8px;cursor:pointer">
          Fotograf Sec <input id="photoFile" type="file" accept="image/*" hidden />
        </label>
        <button class="ghost" onclick="removePhoto()">Fotografi Kaldir</button>
        <div id="photoPreview" class="preview"></div>
      </div>

      <div class="row">
        <button class="start" onclick="start()">BASLAT</button>
        <button class="stop" onclick="stop()">DURDUR</button>
        <button class="save" onclick="save()">KAYDET</button>
        <button class="ghost" onclick="clearLogs()">SIFIRLA</button>
        <span id="status" class="pill">HAZIR</span>
      </div>
      <div class="muted" style="margin-top:8px">
        Ping (5 sn): <span id="renderUrl">algilaniyor...</span>
      </div>
    </div>

    <div class="card">
      <table>
        <thead><tr><th>Saat</th><th>Durum</th><th>Detay</th></tr></thead>
        <tbody id="logs"></tbody>
      </table>
    </div>
  </div>

  <script>
    const $ = (id) => document.getElementById(id);
    let initialized = false;

    $('speedPreset').addEventListener('change', () => {
      if ($('speedPreset').value !== 'custom') $('delayMs').value = $('speedPreset').value;
    });

    $('txtFile').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (f) $('lines').value = await f.text();
    });

    $('photoFile').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const fd = new FormData();
      fd.append('photo', f);
      await fetch('/api/photo', { method: 'POST', body: fd });
      sync(true);
    });

    function payload() {
      return {
        token: $('token').value.trim(),
        chatId: $('chatId').value.trim(),
        delayMs: Number($('delayMs').value) || 2000,
        loop: true,
        lines: $('lines').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
        renderUrl: location.origin
      };
    }

    async function save() {
      await fetch('/api/save', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload()) });
      sync(true);
    }

    async function start() {
      await fetch('/api/start', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload()) });
      sync(true);
    }

    async function stop() {
      await fetch('/api/stop', { method: 'POST' });
      sync(true);
    }

    async function removePhoto() {
      await fetch('/api/photo', { method: 'DELETE' });
      sync(true);
    }

    async function clearLogs() {
      await fetch('/api/clear', { method: 'POST' });
      sync(true);
    }

    async function sync(force = false) {
      const r = await fetch('/api/state');
      const d = await r.json();
      if (!initialized || force) {
        $('token').value = d.token || '';
        $('chatId').value = d.chatId || '';
        $('delayMs').value = d.delayMs || 2000;
        if (!$('lines').value || force) $('lines').value = (d.lines || []).join('\n');
        initialized = true;
      }
      $('renderUrl').textContent = d.renderUrl || location.origin;
      $('status').textContent = d.running
        ? 'CALISIYOR (' + (d.index + 1) + '/' + Math.max(1, (d.lines || []).length) + ')'
        : 'DURDU';
      $('photoPreview').innerHTML = d.photoFile
        ? '<img src="/uploads/' + encodeURIComponent(d.photoFile) + '?t=' + Date.now() + '" /><span class="muted">' + d.photoFile + '</span>'
        : '<span class="muted">Fotograf yok (sadece metin gider)</span>';
      $('logs').innerHTML = (d.logs || []).slice(0, 60).map(x =>
        '<tr><td>' + x.time + '</td><td><span class="pill">' + x.status + '</span></td><td>' +
        String(x.text).replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c])) + '</td></tr>'
      ).join('');
    }

    setInterval(() => sync(false), 1500);
    sync(true);
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log('WAZER TG PANEL listening on', PORT);
  startAutoPing();
  if (session.running) {
    addLog('BOOT', 'Kalici oturumdan sonsuz dongu devam ediyor.');
    scheduleNext(500);
  }
});
