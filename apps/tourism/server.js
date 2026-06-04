/**
 * Tourism / Visitor passes — backend.
 *
 * Self-contained: turns paid Inkress orders (orders:read) into issued visitor
 * passes with a unique check-in code, lets staff redeem (check in) a pass, and
 * shows prices in both the merchant's currency and a tourist display currency
 * (e.g. USD) via a configurable FX rate. A public pass page lets a visitor show
 * their code at the door. State lives in its own Postgres schema (tourism).
 *
 *   GET  /api/overview            KPIs (issued, checked-in, revenue, today) + recent
 *   GET/POST /api/config          display currency + FX rate
 *   GET/POST /api/passes          pass catalogue (name, price, kind)
 *   POST /api/sync                paid orders → issued passes (one per order)
 *   GET  /api/visits?status=      issued passes + codes
 *   POST /api/visits/:id/redeem   check a visitor in
 *   GET  /pass/:code              public pass page (no session)
 */
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { mountAppCore } from "@inkress/apps-core";
import { openPg } from "@inkress/apps-core/pgdb";
import QRCode from "qrcode";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";
const BASE = process.env.PUBLIC_BASE_URL || "";

for (const k of ["OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET", "INKRESS_API_BASE"]) {
  if (!process.env[k]) {
    console.error(`[tourism] Missing env: ${k}`);
    process.exit(1);
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS config (
  merchant_id      bigint PRIMARY KEY,
  display_currency text NOT NULL DEFAULT 'USD',
  fx_rate          numeric NOT NULL DEFAULT 0.0064,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS passes (
  id          bigserial PRIMARY KEY,
  merchant_id bigint NOT NULL,
  name        text NOT NULL,
  kind        text NOT NULL DEFAULT 'pass',
  price       numeric NOT NULL DEFAULT 0,
  currency    text NOT NULL DEFAULT 'JMD',
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS visits (
  id           bigserial PRIMARY KEY,
  merchant_id  bigint NOT NULL,
  visitor_name text,
  contact      text,
  order_ref    text,
  code         text NOT NULL UNIQUE,
  amount       numeric NOT NULL DEFAULT 0,
  currency     text NOT NULL DEFAULT 'JMD',
  status       text NOT NULL DEFAULT 'issued',
  issued_at    timestamptz NOT NULL DEFAULT now(),
  redeemed_at  timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS visits_order_uidx ON visits (merchant_id, order_ref) WHERE order_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS visits_status_idx ON visits (merchant_id, status);
`;

const app = express();
const core = mountAppCore(app, {
  clientId: process.env.OAUTH_CLIENT_ID,
  clientSecret: process.env.OAUTH_CLIENT_SECRET,
  apiBaseUrl: process.env.INKRESS_API_BASE,
  frameAncestors: process.env.FRAME_ANCESTORS,
  staticDir: path.join(__dirname, "dist"),
});
app.use(express.json());
const db = await openPg("tourism", SCHEMA);

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : d;
};
const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const money = (n, cur) => `${cur || "JMD"} ${Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// short human code, e.g. VIS-7K2Q
const visitCode = () => `VIS-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
// Inkress order status codes: 3=paid, 4=confirmed, 9=completed.
const PAID = new Set([3, 4, 9]);
const isPaid = (o) => PAID.has(Number(o.status));
const custName = (c) =>
  [c?.first_name, c?.last_name].filter(Boolean).join(" ") || c?.username || c?.email || "Visitor";

async function getConfig(mid) {
  let c = await db.one("SELECT * FROM config WHERE merchant_id=$1", [mid]);
  if (!c) {
    await db.run("INSERT INTO config (merchant_id) VALUES ($1) ON CONFLICT DO NOTHING", [mid]);
    c = await db.one("SELECT * FROM config WHERE merchant_id=$1", [mid]);
  }
  return c;
}

app.get("/api/overview", core.requireSession, async (req, res) => {
  try {
    const mid = req.session.merchantId;
    const config = await getConfig(mid);
    const stats = await db.one(
      `SELECT
         (SELECT count(*) FROM visits WHERE merchant_id=$1) AS issued,
         (SELECT count(*) FROM visits WHERE merchant_id=$1 AND status='redeemed') AS checked_in,
         (SELECT count(*) FROM visits WHERE merchant_id=$1 AND issued_at::date = current_date) AS today,
         (SELECT coalesce(sum(amount),0) FROM visits WHERE merchant_id=$1) AS revenue`,
      [mid],
    );
    const recent = await db.q(
      "SELECT id, visitor_name, code, amount, currency, status, issued_at FROM visits WHERE merchant_id=$1 ORDER BY issued_at DESC LIMIT 12",
      [mid],
    );
    res.json({ config, stats, recent });
  } catch (err) {
    res.status(500).json({ error: "overview_failed", message: err?.message });
  }
});

app.get("/api/config", core.requireSession, async (req, res) => {
  res.json({ config: await getConfig(req.session.merchantId) });
});
app.post("/api/config", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  await getConfig(mid);
  const b = req.body || {};
  await db.run(
    "UPDATE config SET display_currency=$2, fx_rate=$3, updated_at=now() WHERE merchant_id=$1",
    [mid, String(b.display_currency || "USD").slice(0, 6).toUpperCase(), num(b.fx_rate, 0.0064)],
  );
  res.json({ config: await getConfig(mid) });
});

app.get("/api/passes", core.requireSession, async (req, res) => {
  res.json({ passes: await db.q("SELECT * FROM passes WHERE merchant_id=$1 ORDER BY created_at", [req.session.merchantId]) });
});
app.post("/api/passes", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  const b = req.body || {};
  const cur = req.session.merchant?.currency_code || "JMD";
  if (b.id) {
    await db.run("UPDATE passes SET name=$2, kind=$3, price=$4, active=$5 WHERE id=$1 AND merchant_id=$6", [
      int(b.id, 0), String(b.name || "Pass").slice(0, 80), b.kind || "pass", num(b.price, 0), b.active !== false, mid,
    ]);
  } else {
    await db.run("INSERT INTO passes (merchant_id, name, kind, price, currency) VALUES ($1,$2,$3,$4,$5)", [
      mid, String(b.name || "Pass").slice(0, 80), b.kind || "pass", num(b.price, 0), cur,
    ]);
  }
  res.json({ passes: await db.q("SELECT * FROM passes WHERE merchant_id=$1 ORDER BY created_at", [mid]) });
});

app.post("/api/sync", core.requireSession, async (req, res) => {
  try {
    const mid = req.session.merchantId;
    const fallbackCur = req.session.merchant?.currency_code || "JMD";
    const r = await core.callInkress(req.session, "orders?limit=200&order=id desc").catch(() => null);
    const orders = r?.result?.entries || r?.result || [];
    let issued = 0;
    for (const o of orders) {
      if (!isPaid(o)) continue;
      const ref = String(o.id ?? o.code ?? "");
      if (!ref) continue;
      const c = o.customer || {};
      const ins = await db.run(
        `INSERT INTO visits (merchant_id, visitor_name, contact, order_ref, code, amount, currency)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (merchant_id, order_ref) WHERE order_ref IS NOT NULL DO NOTHING`,
        [mid, custName(c), c.phone || c.email || null, ref, visitCode(), num(o.total ?? o.amount, 0), o.currency_code || fallbackCur],
      );
      if (ins.rowCount) issued += 1;
    }
    res.json({ issued });
  } catch (err) {
    res.status(502).json({ error: "sync_failed", message: err?.message });
  }
});

app.get("/api/visits", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  const status = (req.query.status || "").toString();
  let where = "merchant_id=$1";
  const params = [mid];
  if (status === "issued" || status === "redeemed") {
    where += " AND status=$2";
    params.push(status);
  }
  const rows = await db.q(
    `SELECT id, visitor_name, contact, code, amount, currency, status, issued_at, redeemed_at FROM visits WHERE ${where} ORDER BY issued_at DESC LIMIT 300`,
    params,
  );
  res.json({ visits: rows.map((v) => ({ ...v, pass_url: `${BASE}/pass/${v.code}` })) });
});

app.post("/api/visits/:id/redeem", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  const id = int(req.params.id, 0);
  const v = await db.one("UPDATE visits SET status='redeemed', redeemed_at=now() WHERE id=$1 AND merchant_id=$2 AND status='issued' RETURNING *", [id, mid]);
  if (!v) return res.status(409).json({ error: "not_redeemable" });
  res.json({ visit: v });
});

// ---- public pass page (no session) --------------------------------------
function page(body, accent = "#0369a1") {
  return `<!doctype html><html><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1">
  <title>Your pass</title><style>
  body{font:16px/1.5 system-ui,sans-serif;background:#eef6fd;margin:0;color:#172a3a;display:flex;min-height:100vh;align-items:center;justify-content:center}
  .card{background:#fff;border:1px solid #d8e8f6;border-radius:20px;padding:30px;max-width:420px;width:92%;box-shadow:0 10px 34px rgba(20,40,60,.08);text-align:center}
  h1{font-size:21px;margin:0 0 2px}.muted{color:#6b7e8f;font-size:13px}
  .code{font:700 30px ui-monospace,monospace;letter-spacing:2px;color:${accent};margin:14px 0;padding:14px;border:2px dashed ${accent};border-radius:14px}
  .badge{display:inline-block;padding:5px 12px;border-radius:999px;font-size:13px;font-weight:600}
  .ok{background:#e7f6ec;color:#16794a}.wait{background:#e8f1fb;color:${accent}}
  </style></head><body><div class=card>${body}</div></body></html>`;
}

app.get("/pass/:code", async (req, res) => {
  const v = await db.one("SELECT * FROM visits WHERE code=$1", [req.params.code]);
  if (!v) return res.status(404).send(page("<h1>Pass not found</h1><p class=muted>This pass code is invalid.</p>"));
  const redeemed = v.status === "redeemed";
  let qrSvg = "";
  try { qrSvg = await QRCode.toString(`${BASE}/pass/${v.code}`, { type: "svg", margin: 1, width: 184 }); } catch { /* QR is best-effort */ }
  res.send(page(`
    <div class=muted>Visitor pass</div>
    <h1>${esc(v.visitor_name || "Guest")}</h1>
    ${qrSvg ? `<div class=qr style="display:flex;justify-content:center;margin:12px 0">${qrSvg}</div>` : ""}
    <div class=code>${esc(v.code)}</div>
    <div class="badge ${redeemed ? "ok" : "wait"}">${redeemed ? "Checked in ✓" : "Scan or show this at entry"}</div>
    <p class=muted style="margin-top:16px">${esc(money(v.amount, v.currency))}${redeemed ? ` · checked in ${new Date(v.redeemed_at).toLocaleString()}` : ""}</p>`));
});

app.listen(PORT, HOST, () => console.log(`[tourism] listening on ${HOST}:${PORT}`));
