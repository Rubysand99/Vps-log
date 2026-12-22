'use strict';
// Đọc log từ PM2 và phục vụ cho app điện thoại qua HTTPS.
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DATA = path.join(__dirname, 'data');
const KEY = path.join(DATA, 'key.pem');
const CERT = path.join(DATA, 'cert.pem');
const TOKEN = path.join(DATA, 'token');
const PORT = Number(process.env.PORT || 8787);
const SELF = 'vps-log';
const MAX_LINES = 20000;
const MAX_TEXT = 4000;
const ERROR_RE = /error|exception|traceback|fatal|critical|unhandled|lỗi/i;
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function setup() {
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(KEY) || !fs.existsSync(CERT)) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650',
      '-subj', '/CN=vps-log', '-keyout', KEY, '-out', CERT], { stdio: 'ignore' });
    fs.chmodSync(KEY, 0o600);
  }
  if (!fs.existsSync(TOKEN)) {
    fs.writeFileSync(TOKEN, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
  }
}

function pairingCode() {
  const ip = process.env.PUBLIC_HOST || Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && !i.internal && (i.family === 'IPv4' || i.family === 4))
    .map((i) => i.address)[0] || 'IP_VPS';
  const der = new crypto.X509Certificate(fs.readFileSync(CERT)).raw;
  const fp = crypto.createHash('sha256').update(der).digest('hex');
  return `vpslog://${ip}:${PORT}/${fs.readFileSync(TOKEN, 'utf8').trim()}/${fp}`;
}

setup();
if (process.argv.includes('--pair')) {
  console.log('\nMã kết nối (dán vào app, KHÔNG chia sẻ cho ai):\n\n' + pairingCode() + '\n');
  process.exit(0);
}

const pm2 = require('pm2');
const token = fs.readFileSync(TOKEN, 'utf8').trim();
const lines = [];
const waiters = new Set();
// id luôn tăng, kể cả sau khi agent khởi động lại
let nextId = Date.now() * 1000;

function add(service, kind, level, text, time) {
  lines.push({ id: nextId++, t: time || Date.now(), service, kind, level, text });
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
  for (const w of waiters) w();
}

function onLog(kind, packet) {
  const service = packet.process && packet.process.name;
  if (!service || service === SELF) return;
  for (const raw of String(packet.data).split('\n')) {
    const text = raw.replace(ANSI_RE, '').trimEnd().slice(0, MAX_TEXT);
    if (text) add(service, kind, ERROR_RE.test(text) ? 'error' : 'info', text, packet.at);
  }
}

function onEvent(packet) {
  const service = packet.process && packet.process.name;
  if (!service || service === SELF) return;
  if (packet.event === 'exit' && !packet.manually) {
    add(service, 'event', 'alert', 'Dịch vụ bị tắt đột ngột', packet.at);
  } else if (packet.event === 'stop') {
    add(service, 'event', 'alert', 'Dịch vụ đã bị dừng', packet.at);
  } else if (packet.event === 'online') {
    add(service, 'event', 'info', 'Dịch vụ đã chạy', packet.at);
  }
}

const pm2List = () => new Promise((ok, fail) => pm2.list((e, l) => (e ? fail(e) : ok(l))));
const pm2Restart = (id) => new Promise((ok, fail) => pm2.restart(id, (e) => (e ? fail(e) : ok())));

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function authorized(req) {
  const got = Buffer.from(req.headers.authorization || '');
  const want = Buffer.from('Bearer ' + token);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// Trả log mới hơn "after". Nếu chưa có thì giữ kết nối tối đa "wait" giây.
function logs(res, url) {
  const after = Number(url.searchParams.get('after')) || 0;
  const wait = Math.min(Number(url.searchParams.get('wait')) || 0, 30);
  const pick = () => lines.filter((l) => l.id > after).slice(0, 1000);
  if (!wait || (lines.length && lines[lines.length - 1].id > after)) {
    return send(res, 200, { lines: pick() });
  }
  let timer;
  let batch;
  const done = () => {
    clearTimeout(timer);
    clearTimeout(batch);
    waiters.delete(wake);
    if (!res.writableEnded) send(res, 200, { lines: pick() });
  };
  // gom thêm 300ms để không trả từng dòng một
  const wake = () => { if (!batch) batch = setTimeout(done, 300); };
  timer = setTimeout(done, wait * 1000);
  waiters.add(wake);
  res.on('close', () => { clearTimeout(timer); clearTimeout(batch); waiters.delete(wake); });
}

async function handle(req, res) {
  if (!authorized(req)) return send(res, 401, { error: 'Sai mã kết nối' });
  const url = new URL(req.url, 'https://localhost');
  if (req.method === 'GET' && url.pathname === '/logs') return logs(res, url);
  if (req.method === 'GET' && url.pathname === '/services') {
    const list = await pm2List();
    return send(res, 200, {
      services: list.filter((p) => p.name !== SELF)
        .map((p) => ({ id: p.pm_id, name: p.name, status: p.pm2_env.status })),
    });
  }
  if (req.method === 'POST' && url.pathname === '/restart') {
    const id = Number(url.searchParams.get('id'));
    const proc = url.searchParams.has('id') && (await pm2List()).find((p) => p.pm_id === id);
    if (!proc || proc.name === SELF) return send(res, 404, { error: 'Không tìm thấy dịch vụ' });
    await pm2Restart(proc.pm_id);
    add(proc.name, 'event', 'info', 'Đã khởi động lại từ app');
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Không có' });
}

pm2.connect((err) => {
  if (err) { console.error(err); process.exit(1); }
  pm2.launchBus((busErr, bus) => {
    if (busErr) { console.error(busErr); process.exit(1); }
    bus.on('log:out', (p) => onLog('out', p));
    bus.on('log:err', (p) => onLog('err', p));
    bus.on('process:event', onEvent);
    https.createServer({ key: fs.readFileSync(KEY), cert: fs.readFileSync(CERT) }, (req, res) => {
      handle(req, res).catch((e) => { console.error(e); send(res, 500, { error: 'Lỗi máy chủ' }); });
    }).listen(PORT, () => console.log(`vps-log đang nghe ở cổng ${PORT}. Xem mã kết nối: npm run pair`));
  });
});
