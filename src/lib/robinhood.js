/**
 * robinhood.js — Robinhood auto-sync.
 *
 * Robinhood has no public API, so instead a small Google Apps Script runs in the owner's own Gmail every 15 minutes,
 * reads Robinhood's "Your order has been executed" emails, and sends each fill (stock, buy/sell, shares, price, date)
 * to Supabase (supabase/broker-fills.sql). The site then applies new fills to the portfolio here.
 * No Robinhood login or password is involved anywhere.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Apply new fills to the portfolio state. Pure: returns the same state object when nothing changed.
 * - buy  → add to the holding (blending the average cost) or create it
 * - sell → save to trade history with the real profit/loss, lower or remove the holding
 * Fills you already entered by hand (a holding added that day, or a sale saved that day) are skipped.
 */
export function applyFillsTo(s, fills, newId) {
  const done = new Set(s.fills || []);
  const fresh = (Array.isArray(fills) ? fills : [])
    .filter((f) => f && f.id && !done.has(f.id) && f.ticker && Number(f.shares) > 0 && Number(f.price) > 0 && DATE_RE.test(f.date) && (f.side === "buy" || f.side === "sell"))
    .sort((a, b) => (a.date + (a.time24 || "")).localeCompare(b.date + (b.time24 || "")));
  if (!fresh.length) return s;
  let holdings = [...s.holdings];
  let trades = [...(s.trades || [])];
  const closed = [...(s.closed || [])];
  for (const f of fresh) {
    done.add(f.id);
    const t = String(f.ticker).toUpperCase();
    const shares = Number(f.shares), price = Number(f.price);
    const i = holdings.findIndex((h) => h.ticker === t);
    if (f.side === "buy") {
      if (i >= 0 && holdings[i].added === f.date && !holdings[i].fill) continue; // you added it by hand that day
      if (i < 0) holdings.push({ id: newId(), ticker: t, shares, cost: price, added: f.date, fill: true });
      else {
        const h = holdings[i], total = h.shares + shares;
        holdings[i] = { ...h, shares: total, cost: (h.shares * h.cost + shares * price) / total };
      }
    } else {
      const handSaved = closed.some((c) => c.ticker === t && c.sellDate === f.date && !c.fill && Math.abs(c.shares - shares) <= shares * 0.01 + 1e-6);
      if (handSaved) continue; // you already tapped "Sold" for this one
      if (i < 0) { // not in your holdings: still record the sale; the buy price can be filled in from history
        closed.push({ id: newId(), ticker: t, term: "long", setup: null, buyDate: null, sellDate: f.date, shares, buyPrice: 0, sellPrice: price, fill: true });
        continue;
      }
      const h = holdings[i];
      const sold = Math.min(shares, h.shares);
      const trade = trades.find((x) => x.ticker === t);
      closed.push({ id: newId(), ticker: t, term: trade ? "short" : "long", setup: trade ? trade.setup : null,
        buyDate: (trade && trade.date) || h.added || null, sellDate: f.date, shares: sold, buyPrice: h.cost, sellPrice: price, fill: true });
      const left = h.shares - sold;
      if (left > 1e-6) holdings[i] = { ...h, shares: left };
      else { holdings = holdings.filter((_, j) => j !== i); trades = trades.filter((x) => x.ticker !== t); }
    }
  }
  return { ...s, holdings, trades, closed, fills: [...done].slice(-600), updatedAt: new Date().toISOString(), local: true };
}

/** appsscript.json: read-only Gmail, plus permission to send the fills to Supabase and to run on a timer. */
export const ROBINHOOD_MANIFEST = JSON.stringify({
  timeZone: "America/New_York",
  runtimeVersion: "V8",
  exceptionLogging: "STACKDRIVER",
  oauthScopes: [
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/script.external_request",
    "https://www.googleapis.com/auth/script.scriptapp",
  ],
}, null, 2);

/** The Apps Script, with this site's Supabase address and the portfolio's sync code filled in. */
export function robinhoodScript({ url, key, code, start }) {
  return `/**
 * Robinhood → Wealth Engine auto-sync
 * Every 15 minutes this reads Robinhood's "Your order has been executed" emails in this Gmail and sends
 * the stock, buy/sell, shares, price and date of each trade to your Wealth Engine portfolio.
 * It only reads (never sends, changes or deletes email) and never sees your Robinhood login.
 *
 * First time: pick "setup" in the menu above and press Run, then allow access.
 */
const SUPABASE_URL = ${JSON.stringify(url.replace(/\/$/, ""))};
const SUPABASE_KEY = ${JSON.stringify(key)}; // the site's public key (it's in the website too)
const SYNC_CODE = ${JSON.stringify(code)};   // private: this is what links the trades to your portfolio
const START = ${JSON.stringify(start)};       // emails before this day are ignored

function setup() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("syncRobinhood").timeBased().everyMinutes(15).create();
  syncRobinhood();
  Logger.log("All set: it will check for Robinhood trades every 15 minutes.");
}

function syncRobinhood() {
  var q = 'from:noreply@robinhood.com subject:"order has been executed" after:' + START + ' newer_than:30d';
  var fills = [];
  GmailApp.search(q, 0, 100).forEach(function (thread) {
    thread.getMessages().forEach(function (m) {
      if (!/@robinhood\\.com/i.test(m.getFrom())) return;
      var f = parseFill(m.getPlainBody() || m.getBody());
      if (f) { f.id = m.getId(); fills.push(f); }
    });
  });
  Logger.log("Found " + fills.length + " Robinhood trade email(s).");
  if (!fills.length) return;
  var headers = { apikey: SUPABASE_KEY };
  if (SUPABASE_KEY.indexOf("eyJ") === 0) headers.Authorization = "Bearer " + SUPABASE_KEY;
  var res = UrlFetchApp.fetch(SUPABASE_URL + "/rest/v1/rpc/add_fills", {
    method: "post", contentType: "application/json", headers: headers, muteHttpExceptions: true,
    payload: JSON.stringify({ p_code: SYNC_CODE, p_fills: fills }),
  });
  if (res.getResponseCode() >= 300) throw new Error("Sending trades failed: " + res.getResponseCode() + " " + res.getContentText());
  Logger.log("New trades sent: " + res.getContentText());
}

var MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };

/** "Your order to sell 3 shares of REPL ... was executed at an average price of $23.58 on December 28, 2026 at 11:31 AM ET" */
function parseFill(body) {
  var text = String(body).replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/&amp;/g, "&").replace(/\\s+/g, " ");
  var re = /order to (buy|sell) (?:\\$([\\d,]*\\.?\\d+) of|([\\d,]*\\.?\\d+) shares? of) ([A-Z][A-Z0-9.\\-]{0,9})\\b.{0,160}? was executed at an average price of \\$([\\d,]*\\.?\\d+) on ([A-Za-z]+) (\\d{1,2}), (\\d{4})(?: at (\\d{1,2}):(\\d{2}) ?([AP]M))?/;
  var m = re.exec(text);
  if (!m) return null;
  var num = function (s) { return Number(String(s).replace(/,/g, "")); };
  var price = num(m[5]);
  var shares = m[3] ? num(m[3]) : num(m[2]) / price; // dollar orders: "buy $50.00 of AAPL"
  var month = MONTHS[m[6].toLowerCase()];
  if (!month || !(price > 0) || !(shares > 0)) return null;
  var pad = function (n) { return (n < 10 ? "0" : "") + n; };
  var time24 = null;
  if (m[9]) { var h = Number(m[9]) % 12 + (m[11] === "PM" ? 12 : 0); time24 = pad(h) + ":" + m[10]; }
  return { side: m[1], ticker: m[4], shares: Math.round(shares * 1e6) / 1e6, price: price,
    date: m[8] + "-" + pad(month) + "-" + pad(Number(m[7])), time24: time24 };
}
`;
}
