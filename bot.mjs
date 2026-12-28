// Naiwa Perps — mean-reversion dip buyer for the predicted.gg crypto
// perps race. It does the opposite of a trend follower: it only buys
// BTC/ETH/SOL after price stretches well below its 4-hour mean (z-score
// of 5-minute closes, seeded from Coinbase candles so there is no
// warmup), adds a second tranche on a deeper stretch, and sells into
// the snap back toward the mean. A -3% hard stop and a 12-hour time
// stop keep a falling knife from becoming a position. Long/flat only,
// no shorting, no leverage, 14% total cap. UTC-day kill switches:
// halve at -0.5%, flat at -0.8%, halt at -2% from peak. Orders carry
// client_order_id "mf1.<commit8>.<n>" from a persistent counter; the
// API key comes from CT_API_KEY in the environment only.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));
const LIVE = process.env.DRY_RUN === '0';
const SINGLE = process.env.ONCE === '1';
const HOST = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const STATE_PATH = process.env.STATE_FILE || join(ROOT, '.state.json');
const CADENCE_MS = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || CFG.poll_sec || 300) * 1000;

const note = (...parts) => console.log(`[${new Date().toISOString()}]`, ...parts);
const todayUtc = () => new Date().toISOString().slice(0, 10);

function freshState() {
  return { seq: 0, entryAt: {}, entryTime: {}, bannedDay: {}, editsToday: {},
           dayKey: null, dayOpenEquity: null, peakEquity: null, halted: false };
}
function readState() {
  if (!existsSync(STATE_PATH)) return freshState();
  try { return { ...freshState(), ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; }
  catch { return freshState(); }
}
const persist = state => writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));

async function getJson(url, init = {}, budgetMs = 20000) {
  const reply = await fetch(url, { ...init, signal: AbortSignal.timeout(budgetMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers || {}) } });
  const body = await reply.text();
  if (!reply.ok) throw new Error(`HTTP ${reply.status} from ${new URL(url).host}: ${body.slice(0, 180)}`);
  return JSON.parse(body);
}
function authed(path, init = {}) {
  const key = process.env.CT_API_KEY;
  if (!key) throw new Error('CT_API_KEY is not set');
  return getJson(HOST + path, { ...init, headers: { authorization: `Bearer ${key}` } }, 30000);
}

// Coinbase 5-minute spot candles proxy the perp for signal purposes
// (basis is tiny); fills happen on predicted.gg at its own prices.
async function candleSeries(symbols) {
  const out = new Map();
  for (const sym of symbols) {
    const coin = sym.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
    const rows = await getJson(
      `https://api.exchange.coinbase.com/products/${coin}-USD/candles?granularity=300`);
    const closes = rows.map(r => Number(r[4])).filter(p => p > 0).reverse();
    if (closes.length >= 48) out.set(sym, closes.slice(-144));
  }
  return out;
}

// Z-score of the last close against the trailing 48-bar (4h) mean.
export function zScore(closes, window = 48) {
  if (!closes || closes.length < window) return null;
  const xs = closes.slice(-window);
  const mean = xs.reduce((a, b) => a + b, 0) / window;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / window);
  if (!(sd > 0)) return 0;
  return (closes[closes.length - 1] - mean) / sd;
}
// Target fraction of the per-symbol cap: nothing above z=-1, half size
// at z=-1.2, full size at z=-2 or deeper.
export function reversionTarget(z) {
  if (z === null) return null;
  if (z > -1.0) return 0;
  if (z > -2.0) return 0.5;
  return 1;
}

async function placeOrder(state, order) {
  state.seq += 1;
  const commit8 = (process.env.RACE_COMMIT8 || 'dryrun00').toLowerCase();
  const body = { client_order_id: `mf1.${commit8}.${state.seq}`,
                 asset_class: CFG.asset_class, time_in_force: CFG.time_in_force, ...order };
  if (!LIVE) { note('DRY-RUN order', JSON.stringify(body)); return { dry: true }; }
  const res = await authed('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  note('order', body.side, body.symbol, body.notional || body.qty,
       'id=' + body.client_order_id, 'status=' + (res.order?.status || 'accepted'));
  return res;
}

async function step(state) {
  const today = todayUtc();
  const [account, posList] = await Promise.all([authed('/v1/account'), authed('/v1/positions')]);
  const equity = Number(account.equity ?? account.equity_usd ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  if (state.dayKey !== today) {
    state.dayKey = today; state.dayOpenEquity = equity; state.editsToday = {};
  }
  state.peakEquity = Math.max(state.peakEquity || equity, equity);
  const dayDd = equity / state.dayOpenEquity - 1;
  const totalDd = equity / state.peakEquity - 1;
  if (totalDd <= -0.02) state.halted = true;
  const flattenAll = state.halted || dayDd <= -0.008;
  const halve = !flattenAll && dayDd <= -0.005;
  if (flattenAll) note(`kill switch dayDd=${(dayDd * 100).toFixed(2)}% totalDd=${(totalDd * 100).toFixed(2)}%`);

  const positions = new Map((posList.items || []).map(p =>
    [String(p.symbol), { qty: Number(p.qty || 0), qtyText: String(p.qty || '0') }]));
  const series = await candleSeries(CFG.symbols);
  let exposure = 0;
  for (const [sym, closes] of series) {
    const pos = positions.get(sym);
    if (pos) exposure += Math.abs(pos.qty * closes[closes.length - 1]);
  }

  for (const sym of CFG.symbols) {
    const closes = series.get(sym);
    if (!closes) { note(sym, 'no candles, skip'); continue; }
    const price = closes[closes.length - 1];
    const z = zScore(closes, CFG.z_window || 48);
    const pos = positions.get(sym) || { qty: 0, qtyText: '0' };
    const curValue = pos.qty * price;
    const capFrac = CFG.per_symbol_frac[sym] ?? CFG.per_symbol_frac.default ?? 0.03;
    let target = 0;
    const frac = reversionTarget(z);
    if (!flattenAll && frac && state.bannedDay[sym] !== today)
      target = equity * capFrac * frac * (halve ? 0.5 : 1);
    // Exit rules override the entry signal: snap-back done, hard stop,
    // or held too long without reverting.
    const entry = state.entryAt[sym];
    if (pos.qty > 0 && z !== null && z > -0.2) { target = 0; note(sym, `reverted z=${z.toFixed(2)}, exit`); }
    if (pos.qty > 0 && entry && price / entry - 1 <= -0.03) {
      target = 0; state.bannedDay[sym] = today; note(sym, 'hard stop -3%');
    }
    if (pos.qty > 0 && state.entryTime[sym] &&
        Date.now() - state.entryTime[sym] > 12 * 3600e3 && z !== null && z > -1.0) {
      target = 0; note(sym, 'time stop 12h');
    }
    if (exposure - curValue + target > equity * CFG.total_frac)
      target = Math.max(curValue, equity * CFG.total_frac - (exposure - curValue));
    note(sym, `price=${price} z=${z === null ? 'warmup' : z.toFixed(2)} target=${target.toFixed(0)} held=${curValue.toFixed(0)}`);
    const delta = target - curValue;
    if (Math.abs(delta) < equity * 0.005) continue;
    if ((state.editsToday[sym] || 0) >= (CFG.max_changes_per_day || 6) && target > 0) continue;
    try {
      if (delta > 0) {
        await placeOrder(state, { symbol: sym, side: 'buy', type: 'market', notional: delta.toFixed(2) });
        if (!entry) { state.entryAt[sym] = price; state.entryTime[sym] = Date.now(); }
      } else {
        const sellQty = target === 0 ? pos.qtyText
          : (Math.floor(Math.min(pos.qty, Math.abs(delta) / price) * 10000) / 10000).toFixed(4);
        if (!(Number(sellQty) > 0)) continue;
        await placeOrder(state, { symbol: sym, side: 'sell', type: 'market', qty: sellQty });
        if (target === 0) { delete state.entryAt[sym]; delete state.entryTime[sym]; }
      }
      state.editsToday[sym] = (state.editsToday[sym] || 0) + 1;
      exposure += delta;
    } catch (e) { note(sym, 'order refused:', e.message); }
  }
  persist(state);
}

async function main() {
  if (LIVE && !/^[0-9a-f]{8}$/i.test(process.env.RACE_COMMIT8 || ''))
    throw new Error('live mode requires RACE_COMMIT8 (8 hex chars of submitted commit)');
  note(`Naiwa Perps mean-reversion asset=${CFG.asset_class} live=${LIVE} poll=${CADENCE_MS / 1000}s`);
  const state = readState();
  while (true) {
    try { await step(state); } catch (e) { note('cycle error:', e.message); }
    persist(state);
    if (SINGLE) break;
    await new Promise(r => setTimeout(r, CADENCE_MS));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(e => { console.error(e.message); process.exit(1); });
