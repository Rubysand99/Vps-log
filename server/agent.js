'use strict';
// Đọc log từ PM2 và phục vụ cho app điện thoại qua HTTPS.
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFile, execFileSync, spawn } = require('child_process');
const readline = require('readline');
const { promisify } = require('util');

const DATA = path.join(__dirname, 'data');
const KEY = path.join(DATA, 'key.pem');
const CERT = path.join(DATA, 'cert.pem');
const TOKEN = path.join(DATA, 'token');
const PORT = Number(process.env.PORT || 8787);
const SELF = 'vps-log';
const STORE = path.join(DATA, 'store');
const OFFSETS = path.join(DATA, 'offsets.json');
const SEGMENT_LINES = 5000;
const MAX_STORE = Number(process.env.MAX_STORE_MB || 1000) * 1024 * 1024;
const CHUNK = 1024 * 1024;
const NGINX_DIR = process.env.NGINX_DIR || '/var/log/nginx';
const DOCKER_DIR = process.env.DOCKER_DIR || '/var/lib/docker/containers';
const CURSOR = path.join(DATA, 'journal.cursor');
const UPDATE_MS = Number(process.env.UPDATE_MS || 5 * 60 * 1000);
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
const waiters = new Set();

// Log được ghi xuống đĩa thành nhiều file nhỏ, tên file là id dòng đầu tiên
fs.mkdirSync(STORE, { recursive: true, mode: 0o700 });
const segPath = (first) => path.join(STORE, `${first}.jsonl`);
const segments = fs.readdirSync(STORE).filter((f) => f.endsWith('.jsonl'))
  .map((f) => Number(f.slice(0, -6))).sort((a, b) => a - b);

function readSegment(first) {
  const out = [];
  for (const row of fs.readFileSync(segPath(first), 'utf8').split('\n')) {
    if (!row) continue;
    try { out.push(JSON.parse(row)); } catch { /* dòng ghi dở khi VPS tắt đột ngột */ }
  }
  return out;
}

let segCount = 0;
let lastId = 0;
if (segments.length) {
  const tail = readSegment(segments[segments.length - 1]);
  lastId = tail.length ? tail[tail.length - 1].id : segments[segments.length - 1];
  segCount = SEGMENT_LINES; // luôn mở file mới sau khi khởi động lại
}
// id luôn tăng, kể cả sau khi agent khởi động lại
let nextId = Math.max(Date.now() * 1000, lastId + 1);

function prune() {
  const sizes = segments.map((f) => fs.statSync(segPath(f)).size);
  let total = sizes.reduce((a, b) => a + b, 0);
  while (total > MAX_STORE && segments.length > 1) {
    fs.unlinkSync(segPath(segments.shift()));
    total -= sizes.shift();
  }
}

function add(items) {
  let i = 0;
  while (i < items.length) {
    if (!segments.length || segCount >= SEGMENT_LINES) {
      prune(); // dọn trước khi thêm file mới (file mới chưa có trên đĩa)
      segments.push(nextId);
      segCount = 0;
    }
    const part = items.slice(i, i + SEGMENT_LINES - segCount);
    const rows = part.map((l) => JSON.stringify({ id: nextId++, ...l }) + '\n').join('');
    fs.appendFileSync(segPath(segments[segments.length - 1]), rows, { mode: 0o600 });
    segCount += part.length;
    lastId = nextId - 1;
    i += part.length;
  }
  if (items.length) for (const w of waiters) w();
}

function linesAfter(after, limit) {
  let start = 0;
  while (start + 1 < segments.length && segments[start + 1] <= after) start++;
  const out = [];
  for (let i = start; i < segments.length && out.length < limit; i++) {
    for (const l of readSegment(segments[i])) {
      if (l.id > after && out.length < limit) out.push(l);
    }
  }
  return out;
}

// Đọc thẳng file log của PM2 và nhớ vị trí đã đọc, nên không sót khi vps-log tạm tắt
const firstRun = !fs.existsSync(OFFSETS);
let offsets = {};
try { offsets = JSON.parse(fs.readFileSync(OFFSETS, 'utf8')); } catch { /* chưa có */ }
let files = new Map(); // đường dẫn -> { service, kind, format, skipOld }

// Đổi một dòng trong file thành { text, level }
function parseLine(raw, format) {
  let line = raw;
  let kind;
  if (format === 'docker') {
    try {
      const o = JSON.parse(raw);
      line = String(o.log);
      kind = o.stream === 'stderr' ? 'err' : 'out';
    } catch { /* giữ nguyên dòng */ }
  }
  const text = line.replace(ANSI_RE, '').trimEnd().slice(0, MAX_TEXT);
  // log truy cập web: chỉ coi là lỗi khi máy chủ trả mã 5xx
  const bad = format === 'access' ? /" 5\d\d /.test(text) : ERROR_RE.test(text);
  return { text, kind, level: bad ? 'error' : 'info' };
}

function follow(file, { service, kind, format, skipOld: ignoreOld }, skipOld) {
  let stat;
  try { stat = fs.statSync(file); } catch { return false; }
  if (!stat.isFile()) return false;
  let pos = offsets[file];
  if (!pos) pos = offsets[file] = { ino: stat.ino, at: skipOld || ignoreOld ? stat.size : 0 };
  // file bị xoá trắng hoặc thay mới (pm2 flush, logrotate)
  if (pos.ino !== stat.ino || stat.size < pos.at) { pos.ino = stat.ino; pos.at = 0; }
  if (stat.size === pos.at) return false;

  const buf = Buffer.alloc(Math.min(stat.size - pos.at, CHUNK));
  const fd = fs.openSync(file, 'r');
  let got;
  try { got = fs.readSync(fd, buf, 0, buf.length, pos.at); } finally { fs.closeSync(fd); }
  let end = buf.lastIndexOf(10, got - 1) + 1;
  if (!end) {
    if (got < CHUNK) return false; // chờ cho dòng được ghi xong
    end = got;
  }
  const t = Date.now();
  const items = [];
  for (const raw of buf.toString('utf8', 0, end).split('\n')) {
    const line = parseLine(raw, format);
    if (line.text) items.push({ t, service, kind: line.kind || kind, level: line.level, text: line.text });
  }
  add(items);
  pos.at += end;
  return true;
}

let saved = JSON.stringify(offsets);
function readFiles(skipOld) {
  for (const [file, info] of files) {
    try { follow(file, info, skipOld); } catch (e) { console.error(e.message); }
  }
  const next = JSON.stringify(offsets);
  if (next !== saved || !fs.existsSync(OFFSETS)) {
    fs.writeFileSync(OFFSETS, next, { mode: 0o600 });
    saved = next;
  }
}

async function findFiles() {
  const found = new Map();
  for (const p of await pm2List()) {
    if (p.name === SELF) continue;
    const env = p.pm2_env;
    for (const [file, kind] of [[env.pm_out_log_path, 'out'], [env.pm_err_log_path, 'err']]) {
      if (file) found.set(file, { service: p.name, kind });
    }
  }
  // nginx ghi log ra file riêng, không qua journal
  for (const name of listDir(NGINX_DIR)) {
    if (!name.endsWith('.log')) continue;
    found.set(path.join(NGINX_DIR, name), {
      service: `nginx-${name.slice(0, -4)}`, kind: 'out',
      format: name.includes('access') ? 'access' : undefined, skipOld: true,
    });
  }
  for (const id of listDir(DOCKER_DIR)) {
    let name = id.slice(0, 12);
    try {
      name = JSON.parse(fs.readFileSync(path.join(DOCKER_DIR, id, 'config.v2.json'), 'utf8')).Name.replace(/^\//, '');
    } catch { /* dùng tạm mã container */ }
    found.set(path.join(DOCKER_DIR, id, `${id}-json.log`),
      { service: `docker:${name}`, kind: 'out', format: 'docker', skipOld: true });
  }
  files = found;
}

function listDir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

// Một dòng journal -> log. Bỏ qua PM2 (đã đọc từ file) và log chặn cổng của tường lửa.
function journalItem(o) {
  const unit = o._SYSTEMD_UNIT || '';
  if (unit.startsWith('pm2-')) return null;
  const message = Array.isArray(o.MESSAGE) ? Buffer.from(o.MESSAGE).toString('utf8') : String(o.MESSAGE || '');
  const text = message.replace(ANSI_RE, '').trimEnd().slice(0, MAX_TEXT);
  if (!text || text.includes('[UFW ')) return null;
  const service = unit.endsWith('.service') && !unit.startsWith('user@')
    ? unit.slice(0, -8) : o.SYSLOG_IDENTIFIER || o._COMM || 'system';
  // máy chủ SSH công khai bị dò mật khẩu liên tục, không coi là lỗi để khỏi báo dồn dập
  const bad = !/^sshd?(@|$)/.test(service) && (Number(o.PRIORITY) <= 3 || ERROR_RE.test(text));
  const t = Math.floor(Number(o.__REALTIME_TIMESTAMP) / 1000) || Date.now();
  return { t, service, kind: 'journal', level: bad ? 'error' : 'info', text };
}

let journal;
process.on('exit', () => journal && journal.kill());

// Đọc journal của systemd, nhớ vị trí để không sót khi vps-log tạm tắt
function followJournal() {
  let cursor = '';
  try { cursor = fs.readFileSync(CURSOR, 'utf8').trim(); } catch { /* lần đầu */ }
  const args = ['-f', '-o', 'json', '--no-pager',
    ...(cursor ? ['--no-tail', `--after-cursor=${cursor}`] : ['-n', '0'])];
  const child = spawn('journalctl', args, { stdio: ['ignore', 'pipe', 'ignore'] });
  let items = [];
  let timer;
  let got = false;
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    add(items);
    items = [];
    if (cursor) fs.writeFileSync(CURSOR, cursor, { mode: 0o600 });
  };
  const safeFlush = () => { try { flush(); } catch (e) { console.error(e.message); } };
  readline.createInterface({ input: child.stdout }).on('line', (row) => {
    let o;
    try { o = JSON.parse(row); } catch { return; }
    got = true;
    cursor = o.__CURSOR || cursor;
    const item = journalItem(o);
    if (item) items.push(item);
    if (items.length >= 1000) safeFlush();
    else if (!timer) timer = setTimeout(safeFlush, 500);
  });
  child.on('error', (e) => console.error('Không đọc được journal:', e.message));
  child.on('close', (code) => {
    safeFlush();
    // vị trí cũ không còn hợp lệ thì bỏ, đọc từ hiện tại
    if (code && !got && cursor) fs.rmSync(CURSOR, { force: true });
    setTimeout(followJournal, 10000);
  });
  journal = child;
}

async function watch() {
  // Lần chạy đầu tiên chỉ lấy log mới, không nhập lại log cũ
  await findFiles();
  readFiles(firstRun);
  let ticks = 0;
  const loop = async () => {
    try {
      if (++ticks % 5 === 0) await findFiles();
      readFiles(false);
    } catch (e) { console.error(e.message); }
    setTimeout(loop, 1000);
  };
  setTimeout(loop, 1000);
}

function onEvent(packet) {
  const service = packet.process && packet.process.name;
  if (!service || service === SELF) return;
  const event = (level, text) => add([{ t: packet.at || Date.now(), service, kind: 'event', level, text }]);
  if (packet.event === 'exit' && !packet.manually) event('alert', 'Dịch vụ bị tắt đột ngột');
  else if (packet.event === 'stop') event('alert', 'Dịch vụ đã bị dừng');
  else if (packet.event === 'online') event('info', 'Dịch vụ đã chạy');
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
  const pick = () => linesAfter(after, 1000);
  if (!wait || lastId > after) {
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
    add([{ t: Date.now(), service: proc.name, kind: 'event', level: 'info', text: 'Đã khởi động lại từ app' }]);
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Không có' });
}

const run = promisify(execFile);
const sh = async (cmd, args) =>
  (await run(cmd, args, { cwd: __dirname, timeout: 180000 })).stdout.trim();
let badCommit = '';

// Kéo commit mới từ GitHub; nếu phần chạy trên VPS thay đổi thì thoát để PM2 chạy lại bản mới
async function update() {
  await sh('git', ['fetch', '--quiet']);
  const before = await sh('git', ['rev-parse', 'HEAD']);
  const target = await sh('git', ['rev-parse', '@{u}']);
  if (before === target || target === badCommit) return;
  const changed = (await sh('git', ['diff', '--name-only', `${before}...${target}`, '--', '.']))
    .split('\n').filter(Boolean);
  // npm install có thể tự sửa package-lock.json, bỏ thay đổi đó để không chặn việc pull
  await sh('git', ['checkout', '--', 'package-lock.json']);
  await sh('git', ['merge', '--ff-only', '--quiet', target]);
  if (!changed.length) return; // chỉ app điện thoại hoặc tài liệu thay đổi
  try {
    if (changed.some((f) => /package(-lock)?\.json$/.test(f))) {
      await sh('npm', ['install', '--no-audit', '--no-fund']);
    }
    await sh(process.execPath, ['--check', 'agent.js']);
  } catch (e) {
    badCommit = target;
    await sh('git', ['reset', '--keep', before]);
    throw e;
  }
  console.log(`Đã cập nhật lên ${target.slice(0, 7)}, khởi động lại`);
  add([{ t: Date.now(), service: SELF, kind: 'event', level: 'info', text: `Đã tự cập nhật lên ${target.slice(0, 7)}` }]);
  process.exit(0);
}

function autoUpdate() {
  setTimeout(async () => {
    try { await update(); } catch (e) { console.error('Không tự cập nhật được:', e.message); }
    autoUpdate();
  }, UPDATE_MS);
}

pm2.connect((err) => {
  if (err) { console.error(err); process.exit(1); }
  pm2.launchBus((busErr, bus) => {
    if (busErr) { console.error(busErr); process.exit(1); }
    bus.on('process:event', onEvent);
    watch().catch((e) => { console.error(e); process.exit(1); });
    followJournal();
    if (process.env.AUTO_UPDATE === '1') autoUpdate(); // mặc định tắt: chạy code mới từ GitHub phải do bạn bật
    https.createServer({ key: fs.readFileSync(KEY), cert: fs.readFileSync(CERT) }, (req, res) => {
      handle(req, res).catch((e) => { console.error(e); send(res, 500, { error: 'Lỗi máy chủ' }); });
    }).listen(PORT, () => console.log(`vps-log đang nghe ở cổng ${PORT}. Xem mã kết nối: npm run pair`));
  });
});
