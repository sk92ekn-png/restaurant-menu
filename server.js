// منيو متحرك مع طلبات فورية — Node.js بدون أي مكتبات خارجية
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const PIN = String(process.env.RESTAURANT_PIN || '0000');
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const STATUSES = ['جديد', 'قيد التحضير', 'جاهز', 'تم التسليم'];

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(ORDERS_FILE)) fs.writeFileSync(ORDERS_FILE, '[]');

function readOrders() {
  try { return JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8')); } catch { return []; }
}
function saveOrders(orders) { fs.writeFileSync(ORDERS_FILE, JSON.stringify(orders, null, 2)); }
function readMenu() { return JSON.parse(fs.readFileSync(path.join(ROOT, 'menu.json'), 'utf8')); }

// حماية بسيطة: قفل بعد 5 محاولات رمز خاطئة
const attempts = new Map();
function pinOk(req, res) {
  const ip = req.socket.remoteAddress || 'x';
  const rec = attempts.get(ip) || { n: 0, until: 0 };
  if (Date.now() < rec.until) { send(res, 429, { error: 'محاولات كثيرة، استنى دقيقة' }); return false; }
  const given = String(req.headers['x-restaurant-pin'] || '');
  if (given === PIN) { attempts.delete(ip); return true; }
  rec.n += 1;
  if (rec.n >= 5) { rec.until = Date.now() + 60000; rec.n = 0; }
  attempts.set(ip, rec);
  send(res, 401, { error: 'رمز غير صحيح' });
  return false;
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function sendFile(res, file, type) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}
function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 100000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  // الصفحات
  if (req.method === 'GET' && (p === '/' || p === '/menu')) return sendFile(res, path.join(ROOT, 'public', 'index.html'), 'text/html');
  if (req.method === 'GET' && p === '/restaurant') return sendFile(res, path.join(ROOT, 'public', 'restaurant.html'), 'text/html');
  if (req.method === 'GET' && p.startsWith('/img/')) {
    const name = path.basename(p);
    if (!/^[a-z0-9-]+\.jpg$/.test(name)) { res.writeHead(404); return res.end('Not found'); }
    return sendFile(res, path.join(ROOT, 'public', 'img', name), 'image/jpeg');
  }

  // API
  if (req.method === 'GET' && p === '/api/menu') return send(res, 200, readMenu());

  if (req.method === 'POST' && p === '/api/orders') {
    const body = await readBody(req);
    const menu = readMenu();
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) return send(res, 400, { error: 'السلة فارغة' });
    const lines = [];
    let totalCents = 0;
    for (const it of items.slice(0, 30)) {
      const dish = menu.dishes.find((d) => d.id === it.dishId);
      const qty = Math.min(50, Math.max(1, parseInt(it.qty, 10) || 1));
      if (!dish) return send(res, 400, { error: 'طبق غير معروف: ' + it.dishId });
      lines.push({ dishId: dish.id, name: dish.name, price: dish.price, qty });
      totalCents += Math.round(dish.price * 100) * qty;
    }
    const orders = readOrders();
    const order = {
      id: (orders.reduce((m, o) => Math.max(m, o.id), 0) || 0) + 1,
      items: lines,
      total: totalCents / 100,
      tableNumber: String(body.tableNumber || '').slice(0, 20),
      note: String(body.note || '').slice(0, 200),
      status: 'جديد',
      acknowledged: false,
      createdAt: new Date().toISOString(),
    };
    orders.push(order);
    saveOrders(orders);
    return send(res, 201, { orderId: order.id, total: order.total, items: lines, tableNumber: order.tableNumber });
  }

  if (req.method === 'GET' && p === '/api/orders') {
    if (!pinOk(req, res)) return;
    const orders = readOrders().slice().sort((a, b) => b.id - a.id);
    return send(res, 200, { orders });
  }

  if (req.method === 'GET' && p === '/api/summary') {
    if (!pinOk(req, res)) return;
    const today = new Date().toISOString().slice(0, 10);
    const todays = readOrders().filter((o) => o.createdAt.slice(0, 10) === today);
    return send(res, 200, { date: today, count: todays.length, revenue: Math.round(todays.reduce((s, o) => s + o.total, 0) * 100) / 100 });
  }

  if (req.method === 'POST' && p === '/api/orders/clear') {
    if (!pinOk(req, res)) return;
    saveOrders([]);
    return send(res, 200, { ok: true, orders: [] });
  }

  const m = p.match(/^\/api\/orders\/(\d+)\/(status|ack)$/);
  if (req.method === 'POST' && m) {
    if (!pinOk(req, res)) return;
    const body = await readBody(req);
    const orders = readOrders();
    const order = orders.find((o) => o.id === Number(m[1]));
    if (!order) return send(res, 404, { error: 'طلب غير موجود' });
    if (m[2] === 'ack') order.acknowledged = true;
    else {
      if (!STATUSES.includes(body.status)) return send(res, 400, { error: 'حالة غير صالحة' });
      order.status = body.status;
      order.acknowledged = true;
    }
    saveOrders(orders);
    return send(res, 200, { order });
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('غير موجود');
});

server.listen(PORT, () => console.log('المنيو شغال على http://localhost:' + PORT + '  |  صفحة المطعم: /restaurant'));
