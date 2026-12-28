import http from "node:http";
import https from "node:https";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import nodemailer from "nodemailer";
import QRCode from "qrcode";

const root = dirname(fileURLToPath(import.meta.url));

function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[key] = value;
  }
}

if (process.argv[2] === "setup") {
  const file = join(root, ".env");
  if (existsSync(file)) {
    console.log(`.env уже лежит рядом с проектом: ${file}`);
  } else {
    writeFileSync(
      file,
      `# Этот файл лежит рядом с server.mjs и в git не попадает.
PORT=3000
# Домен без порта. Пустая строка — сайт откроется по http://IP на порту 80.
SITE_HOST=
# Домен, с которого уходит код входа. Сайт при этом может открываться по IP.
MAIL_DOMAIN=lotvknp.top
# Необязательно. Если указан, при первом запуске строки один раз копируются в data/shop.db.
# DATABASE_URL=postgres://lot:password@127.0.0.1:5432/lot

PLATEGA_MERCHANT_ID=
PLATEGA_SECRET=
# 2 СБП, 11 карты, 12 международные карты, 13 криптовалюта, 14 SberPay
PLATEGA_PAYMENT_METHOD=2

XUI_BASE_URL=
XUI_API_TOKEN=
XUI_INBOUND_ID=
XUI_SUB_BASE_URL=
# XUI_USERNAME=
# XUI_PASSWORD=
# XUI_FLOW=xtls-rprx-vision
# XUI_INSECURE_TLS=1

# Почта, с которой открывается страница /admin. Несколько адресов через запятую.
ADMIN_EMAIL=

SMTP_HOST=
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
SMTP_FROM=
`,
      { mode: 0o600 },
    );
    console.log(`Создан ${file}`);
  }
  console.log("Впишите значения в .env и запустите ./install.sh start");
  process.exit(0);
}

loadEnv(join(root, ".env"));

const PORT = Number(process.env.PORT || 3000);
const IP_LIMIT = 10;
const DEVICE_LIMIT = 4;
const PAYMENT_MAX_RUB = 10_000;
const CATALOG_MARK = "2026-11-17-v1";
const CATALOG = [
  ["m1", "1 месяц", 30, 150, 1],
  ["m2", "2 месяца", 60, 300, 2],
  ["m3", "3 месяца", 90, 430, 3],
];
const BIND = process.env.BIND === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0";
const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
const DAY = 86400000;
const SESSION = "lot_session";
const PLAN_RE = /^[a-z0-9]{1,32}$/;
const ID_RE = /^[a-f0-9]{32}$/;

const globalDb = globalThis;
const state = (globalDb.__lotDb ??= {});
const panelMemory = globalThis;

const SCHEMA = [
  `create table if not exists users (
    id text primary key,
    email text not null unique,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists login_codes (
    id text primary key,
    email text not null,
    code_hash text not null,
    token_hash text not null,
    next_path text not null default '/cabinet',
    expires_at timestamptz not null,
    attempts integer not null default 0,
    used_at timestamptz,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists login_codes_email_idx on login_codes (email)`,
  `create table if not exists sessions (
    id text primary key,
    user_id text not null references users (id),
    token_hash text not null unique,
    expires_at timestamptz not null,
    created_at timestamptz not null default now()
  )`,
  `create table if not exists plans (
    id text primary key,
    title text not null,
    days integer not null,
    price_rub integer not null,
    traffic_gb integer not null default 0,
    sort integer not null,
    active boolean not null default true
  )`,
  `create table if not exists vpn_keys (
    id text primary key,
    user_id text not null references users (id),
    label text not null,
    client_email text not null unique,
    client_uuid text not null,
    sub_id text not null,
    inbound_id integer,
    expires_at timestamptz not null,
    traffic_gb integer not null default 0,
    subscription_url text not null,
    share_link text not null default '',
    demo boolean not null default false,
    panel_api text not null default 'demo',
    created_at timestamptz not null default now()
  )`,
  `alter table vpn_keys add column if not exists enabled boolean not null default true`,
  `alter table vpn_keys add column if not exists panel_id text not null default ''`,
  `alter table vpn_keys add column if not exists remind_for text not null default ''`,
  `create index if not exists vpn_keys_user_idx on vpn_keys (user_id)`,
  `create sequence if not exists order_inv_seq start with 1000`,
  `create table if not exists orders (
    id text primary key,
    inv_id bigint not null unique,
    user_id text not null references users (id),
    plan_id text not null references plans (id),
    key_id text references vpn_keys (id),
    kind text not null,
    amount_rub integer not null,
    status text not null,
    demo boolean not null default false,
    last_error text,
    claim_until timestamptz,
    extend_until_ms bigint,
    created_at timestamptz not null default now(),
    paid_at timestamptz,
    constraint orders_kind_check check (kind in ('new', 'renew')),
    constraint orders_status_check check (status in ('pending', 'paid'))
  )`,
  `alter table orders add column if not exists platega_id text`,
  `create index if not exists orders_user_idx on orders (user_id)`,
  `create table if not exists login_limits (
    id bigserial primary key,
    bucket text not null,
    created_at timestamptz not null default now()
  )`,
  `create index if not exists login_limits_bucket_idx on login_limits (bucket, created_at)`,
  `insert into plans (id, title, days, price_rub, traffic_gb, sort)
   values ('m1', '1 месяц', 30, 150, 0, 1), ('m2', '2 месяца', 60, 300, 0, 2), ('m3', '3 месяца', 90, 430, 0, 3)
   on conflict (id) do nothing`,
  `create table if not exists shop_meta (
    key text primary key,
    value text not null
  )`,
  `create table if not exists page_hits (
    day text not null,
    path text not null,
    views integer not null default 0,
    primary key (day, path)
  )`,
  `create table if not exists visitors (
    day text not null,
    visitor text not null,
    primary key (day, visitor)
  )`,
];

function env(name) {
  return process.env[name]?.trim() ?? "";
}

const panelStore = new AsyncLocalStorage();
const settingsFile = join(root, "data", "shop.json");
const sqliteFile = join(root, "data", "shop.db");
const paymentMethods = [2, 3, 11, 12, 13, 14];
let settingsCache = { mtime: -1, data: null };

function emptySettings() {
  return { payment: { merchantId: "", secret: "", method: "2", apiBase: "" }, panels: [], mail: { domain: "" } };
}

function envSettings() {
  const panels = [];
  if (env("XUI_BASE_URL")) {
    panels.push({
      id: "main",
      title: "Основная",
      baseUrl: env("XUI_BASE_URL"),
      apiToken: env("XUI_API_TOKEN"),
      username: env("XUI_USERNAME"),
      password: env("XUI_PASSWORD"),
      inboundIds: env("XUI_INBOUND_ID"),
      subBaseUrl: env("XUI_SUB_BASE_URL"),
      insecureTls: env("XUI_INSECURE_TLS") === "1",
      flow: process.env.XUI_FLOW === undefined ? "xtls-rprx-vision" : process.env.XUI_FLOW.trim(),
      maxClients: 100,
      enabled: true,
      sort: 1,
    });
  }
  return {
    payment: {
      merchantId: env("PLATEGA_MERCHANT_ID"),
      secret: env("PLATEGA_SECRET"),
      method: env("PLATEGA_PAYMENT_METHOD") || "2",
      apiBase: env("PLATEGA_API_BASE"),
    },
    panels,
    mail: { domain: cleanDomain(env("MAIL_DOMAIN")) },
  };
}

function normalizeSettings(raw) {
  const base = emptySettings();
  const payment = raw?.payment && typeof raw.payment === "object" ? raw.payment : {};
  base.payment = {
    merchantId: String(payment.merchantId || "").trim(),
    secret: String(payment.secret || "").trim(),
    method: String(payment.method || "2").trim(),
    apiBase: String(payment.apiBase || "").trim(),
  };
  base.panels = Array.isArray(raw?.panels) ? raw.panels.map(normalizePanel).filter(Boolean) : [];
  base.mail = { domain: cleanDomain(raw?.mail?.domain) };
  return base;
}

function panelBaseUrl(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  try {
    const url = new URL(text);
    let path = url.pathname.replace(/\/+$/, "");
    path = path.replace(/\/panel\/api(?:\/.*)?$/i, "");
    path = path.replace(/\/(?:panel|xui)$/i, "");
    url.pathname = path;
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return text.replace(/\/$/, "");
  }
}

function normalizePanel(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  const maxClients = Number(raw.maxClients);
  return {
    id,
    title: String(raw.title || "Сервер").trim().slice(0, 80) || "Сервер",
    baseUrl: panelBaseUrl(raw.baseUrl),
    apiToken: String(raw.apiToken || "").trim().replace(/^Bearer\s+/i, ""),
    username: String(raw.username || "").trim(),
    password: String(raw.password || ""),
    inboundIds: String(raw.inboundIds || "").trim(),
    subBaseUrl: String(raw.subBaseUrl || "").trim().replace(/\/$/, ""),
    insecureTls: raw.insecureTls === true,
    flow: String(raw.flow ?? "xtls-rprx-vision").trim(),
    maxClients: Number.isInteger(maxClients) && maxClients > 0 ? maxClients : 100,
    enabled: raw.enabled !== false,
    sort: Number.isInteger(Number(raw.sort)) ? Number(raw.sort) : 0,
  };
}

function loadSettings() {
  try {
    const stamp = statSync(settingsFile).mtimeMs;
    if (settingsCache.data && settingsCache.mtime === stamp) return settingsCache.data;
    const data = normalizeSettings(JSON.parse(readFileSync(settingsFile, "utf8")));
    settingsCache = { mtime: stamp, data };
    return data;
  } catch {
    const seeded = envSettings();
    if (seeded.panels.length || seeded.payment.merchantId || seeded.payment.secret) {
      saveSettings(seeded);
      return loadSettings();
    }
    return seeded;
  }
}

function saveSettings(data) {
  const next = normalizeSettings(data);
  mkdirSync(dirname(settingsFile), { recursive: true, mode: 0o700 });
  writeFileSync(settingsFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  chmodSync(settingsFile, 0o600);
  settingsCache = { mtime: statSync(settingsFile).mtimeMs, data: next };
  return next;
}

function paymentConfig() {
  if (existsSync(settingsFile)) return loadSettings().payment;
  return envSettings().payment;
}

function savedPanels() {
  return loadSettings().panels.slice().sort((a, b) => a.sort - b.sort || a.title.localeCompare(b.title, "ru"));
}

function panelReady(panel) {
  return Boolean(panel && panel.enabled && panel.baseUrl && (panel.apiToken || (panel.username && panel.password)) && parseInboundIds(panel.inboundIds).length && panel.maxClients > 0);
}

function readyPanels() {
  const saved = savedPanels().filter(panelReady);
  if (saved.length || existsSync(settingsFile)) return saved;
  return envSettings().panels.filter(panelReady);
}

function defaultPanel() {
  return readyPanels()[0] || null;
}

function runOnPanel(panel, fn) {
  return panelStore.run(panel, fn);
}

function panelState() {
  const active = panelStore.getStore();
  if (active) return describePanel(active);
  const fallback = defaultPanel();
  if (fallback) return describePanel(fallback);
  if (existsSync(settingsFile)) return describePanel({ id: "", baseUrl: "", inboundIds: "", flow: "xtls-rprx-vision" });
  return describePanel({
    id: "env",
    baseUrl: env("XUI_BASE_URL"),
    apiToken: env("XUI_API_TOKEN"),
    username: env("XUI_USERNAME"),
    password: env("XUI_PASSWORD"),
    inboundIds: env("XUI_INBOUND_ID"),
    subBaseUrl: env("XUI_SUB_BASE_URL"),
    insecureTls: env("XUI_INSECURE_TLS") === "1",
    flow: process.env.XUI_FLOW === undefined ? "xtls-rprx-vision" : process.env.XUI_FLOW.trim(),
  });
}

function describePanel(panel) {
  return {
    id: panel.id || "",
    baseUrl: String(panel.baseUrl || "").replace(/\/$/, ""),
    token: String(panel.apiToken || "").trim(),
    username: String(panel.username || "").trim(),
    password: String(panel.password || ""),
    inboundIds: parseInboundIds(panel.inboundIds),
    subBaseUrl: String(panel.subBaseUrl || "").replace(/\/$/, ""),
    insecure: panel.insecureTls === true,
    flow: panel.flow === "none" ? "" : String(panel.flow ?? "xtls-rprx-vision").trim(),
  };
}

function parseInboundIds(value) {
  return String(value || "").split(",").map((part) => Number(part.trim())).filter((item) => Number.isInteger(item) && item > 0);
}

function panelMemoryBucket() {
  const id = panelState().id || "env";
  panelMemory.__lotByPanel ??= {};
  panelMemory.__lotByPanel[id] ??= {};
  return panelMemory.__lotByPanel[id];
}

function plategaConfigured() {
  const payment = paymentConfig();
  return Boolean(payment.merchantId && payment.secret);
}

function plategaMethod() {
  const value = Number(paymentConfig().method || "2");
  return paymentMethods.includes(value) ? value : 2;
}

function plategaEndpoint() {
  const fallback = "https://api.payplatform.cc/transaction/process";
  const base = paymentConfig().apiBase;

  if (!base) return fallback;

  try {
    const url = new URL(base);

    if (
      url.protocol === "https:" &&
      url.hostname === "api.payplatform.cc"
    ) {
      return `${url.origin}/transaction/process`;
    }
  } catch {
    return fallback;
  }

  return fallback;
}

function inboundIds() {
  return panelState().inboundIds;
}

function xuiConfigured() {
  return readyPanels().length > 0;
}

function mailConfigured() {
  return Boolean(env("SMTP_HOST") && env("SMTP_FROM"));
}

function cleanDomain(value) {
  const host = String(value || "").trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) return "";
  if (host.includes("..") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return "";
  return host === "lotvkno.top" ? "lotvknp.top" : host;
}

function mailDomain() {
  const saved = existsSync(settingsFile) ? cleanDomain(loadSettings().mail?.domain) : "";
  return saved || cleanDomain(env("MAIL_DOMAIN")) || "lotvknp.top";
}

function loginFrom() {
  const domain = mailDomain();
  return domain ? `LotVPN <noreply@${domain}>` : "";
}

function cabinetUrl() {
  const host = cleanDomain(env("SITE_HOST")) || mailDomain();
  return host ? `https://${host}/cabinet` : "";
}

function sendPhpMail({ to, subject, text, from, html = "", qr }) {
  return new Promise((resolve, reject) => {
    const args = [];
    if (process.env.LOTWEB_SENDMAIL_PATH) args.push("-d", `sendmail_path=${process.env.LOTWEB_SENDMAIL_PATH}`);
    args.push(join(root, "mail", "send.php"));
    const child = spawn("php", args, { stdio: ["pipe", "ignore", "pipe"] });
    const timer = setTimeout(() => child.kill(), 15000);
    let errorText = "";
    child.stderr.on("data", (chunk) => {
      errorText += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(errorText.trim() || "mail failed"));
    });
    const payload = { to, subject, text, from };
    if (html) payload.html = html;
    if (qr) payload.qr = Buffer.from(qr).toString("base64");
    child.stdin.end(JSON.stringify(payload));
  });
}

function mailErrorText(error) {
  if (error instanceof Error && error.code === "ENOENT") return "На сервере нет PHP, письмо не отправилось.";
  const detail = error instanceof Error ? error.message : "";
  if (/mail\(\) failed|mail failed|sendmail/i.test(detail)) return "На сервере нет программы отправки почты. Запустите ./install.sh start от root: она ставит Postfix, и письмо уходит с noreply@lotvknp.top.";
  return "Не удалось отправить письмо. Попробуйте ещё раз.";
}

function adminEmails() {
  return env("ADMIN_EMAIL").split(/[,;\s]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
}

function isAdmin(user) {
  return Boolean(user && adminEmails().includes(String(user.email || "").toLowerCase()));
}

function liveCheckout() {
  return plategaConfigured() && xuiConfigured();
}

function xuiFlow() {
  return panelState().flow;
}

function subscriptionBase() {
  const state = panelState();
  if (state.subBaseUrl) return state.subBaseUrl;
  return state.baseUrl ? `${state.baseUrl}/sub` : "";
}

function cleanSubPath(value) {
  const text = String(value || "").trim();
  if (!text || text === "/") return "";
  const withSlash = text.startsWith("/") ? text : `/${text}`;
  return withSlash.replace(/\/+$/, "");
}

function panelSecretPath() {
  try {
    const part = new URL(panelState().baseUrl).pathname.split("/").filter(Boolean)[0] || "";
    if (!part || part === "panel" || part === "sub" || part === "json") return "";
    return `/${part}`;
  } catch {
    return "";
  }
}

function chosenSubPath(setting) {
  const configured = cleanSubPath(setting?.subPath);
  const secret = panelSecretPath();
  if (configured && configured !== "/sub") return configured;
  if (secret) return secret;
  return configured || "/sub";
}

function subscriptionLink(root, subId) {
  const id = String(subId || "").trim();
  if (!root || !id) return "";
  return safeHttp(`${String(root).replace(/\/$/, "")}/${encodeURIComponent(id)}`);
}

async function panelSettings() {
  const bucket = panelMemoryBucket();
  const cached = bucket.settings;
  if (cached && cached.until > Date.now()) return cached.value;
  let value = null;
  try {
    const result = await panel("/panel/api/setting/all", { method: "POST", body: "{}" });
    if (result.status === 200 && result.json?.success !== false && result.json.obj && typeof result.json.obj === "object") value = result.json.obj;
  } catch {
    value = null;
  }
  bucket.settings = { until: Date.now() + 60_000, value };
  return value;
}

function subscriptionFromSettings(settings, fallback) {
  if (!settings || settings.subEnable === false) return fallback;
  const port = Number(settings.subPort);
  const path = String(settings.subPath || "").trim();
  const uri = String(settings.subURI || fallback || "").trim();
  if (!uri) return fallback;
  try {
    const url = new URL(uri);
    if (path.startsWith("/")) url.pathname = path;
    if (Number.isInteger(port) && port > 0 && port !== 80 && port !== 443) url.port = String(port);
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return fallback;
  }
}

async function subscriptionRoot() {
  const bucket = panelMemoryBucket();
  const cached = bucket.subRoot;
  if (cached && cached.until > Date.now()) return cached.value;
  const typed = panelState().subBaseUrl;
  const value = typed || subscriptionFromSettings(await panelSettings(), subscriptionBase()) || subscriptionBase();
  bucket.subRoot = { until: Date.now() + (value ? 60_000 : 15_000), value };
  return value;
}

function toSqliteSchema(statement) {
  const text = statement.trim();
  if (/^create sequence\b/i.test(text)) return "";
  return text
    .replace(/timestamptz/gi, "text")
    .replace(/\bbigserial\b/gi, "integer")
    .replace(/\bboolean\b/gi, "integer")
    .replace(/\bdefault\s+now\(\)/gi, "default (lot_now())")
    .replace(/\btrue\b/gi, "1")
    .replace(/\bfalse\b/gi, "0")
    .replace(/\badd column if not exists\b/gi, "add column");
}

function adaptSql(text, params = []) {
  if (/^alter sequence order_inv_seq restart\b/i.test(text.trim())) {
    return { sqlText: "update order_inv set value = 1000 where id = 1", params: [] };
  }
  let sqlText = text.replace(/::text/gi, "").replace(/\bfor update\b/gi, "");
  sqlText = sqlText.replace(/now\(\)\s*([+-])\s*interval\s+'(\d+)\s+(\w+)'/gi, (_, sign, amount, unit) => `lot_shift('${sign}', ${amount}, '${unit}')`);
  sqlText = sqlText.replace(/\bnow\(\)/gi, "lot_now()");
  sqlText = sqlText.replace(/nextval\('order_inv_seq'\)/gi, "lot_next_inv()");
  const ordered = [];
  let seen = false;
  sqlText = sqlText.replace(/\$(\d+)/g, (_, index) => {
    seen = true;
    ordered.push(params[Number(index) - 1]);
    return "?";
  });
  return { sqlText, params: seen ? ordered : params };
}

function sqliteRows(db, text, params = []) {
  const adapted = adaptSql(text, params.map(sqliteValue));
  const statement = db.prepare(adapted.sqlText);
  const args = adapted.params;
  const reads = /^\s*(select|with|pragma)\b/i.test(adapted.sqlText) || /\breturning\b/i.test(adapted.sqlText);
  if (!reads) {
    if (args.length) statement.run(...args);
    else statement.run();
    return [];
  }
  const list = args.length ? statement.all(...args) : statement.all();
  return list.map((row) => ({ ...row }));
}

function shiftIso(sign, amount, unit) {
  const name = String(unit || "").toLowerCase().replace(/s$/, "");
  const scale = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 }[name] || 0;
  const direction = String(sign).includes("-") ? -1 : 1;
  return new Date(Date.now() + direction * Number(amount) * scale).toISOString();
}

function openSqlite() {
  mkdirSync(dirname(sqliteFile), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(sqliteFile);
  chmodSync(sqliteFile, 0o600);
  db.exec("pragma foreign_keys = on");
  db.function("lot_now", () => new Date().toISOString());
  db.function("lot_shift", (sign, amount, unit) => shiftIso(sign, amount, unit));
  db.function("lot_next_inv", () => {
    const row = db.prepare("select value from order_inv where id = 1").get();
    const next = Number(row?.value ?? 1000);
    db.prepare("update order_inv set value = ? where id = 1").run(next + 1);
    return next;
  });
  for (const statement of SCHEMA) {
    const text = toSqliteSchema(statement);
    if (!text) continue;
    try {
      db.exec(text);
    } catch (error) {
      if (!/duplicate column name/i.test(error instanceof Error ? error.message : "")) throw error;
    }
  }
  db.exec("create table if not exists order_inv (id integer primary key, value integer not null)");
  db.prepare("insert into order_inv (id, value) values (1, 1000) on conflict (id) do nothing").run();
  state.sqlite = db;
}

let sqliteQueue = Promise.resolve();

function enqueueSqlite(fn) {
  const run = sqliteQueue.then(fn, fn);
  sqliteQueue = run.then(() => {}, () => {});
  return run;
}

async function sql(text, params = []) {
  return enqueueSqlite(() => sqliteRows(state.sqlite, text, params));
}

async function transaction(fn) {
  return enqueueSqlite(async () => {
    const db = state.sqlite;
    db.exec("begin");
    try {
      const result = await fn(async (text, params = []) => sqliteRows(db, text, params));
      db.exec("commit");
      return result;
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  });
}

function sqliteValue(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return Number(value);
  return value ?? null;
}

async function importPostgres() {
  if (!databaseUrl || !state.sqlite) return;
  const marked = state.sqlite.prepare("select value from shop_meta where key = 'pg-import'").get();
  if (marked?.value === "1") return;
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL_UNPOOLED?.trim() || databaseUrl,
    connectionTimeoutMillis: 8000,
  });
  try {
    await client.connect();
  } catch {
    console.error("Postgres не прочитан, сайт продолжает работу с файлом data/shop.db");
    try { await client.end(); } catch { /* connection was not opened */ }
    return;
  }
  try {
    const users = await client.query("select count(*)::int as count from users");
    const orders = await client.query("select count(*)::int as count from orders");
    const hasRows = Number(users.rows[0]?.count || 0) + Number(orders.rows[0]?.count || 0) > 0;
    if (hasRows) {
      const tables = ["users", "plans", "vpn_keys", "orders", "sessions", "shop_meta"];
      state.sqlite.exec("pragma foreign_keys = off");
      state.sqlite.exec("begin");
      try {
        for (const table of ["orders", "sessions", "vpn_keys", "plans", "users", "shop_meta"]) state.sqlite.exec(`delete from ${table}`);
        for (const table of tables) {
          const result = await client.query(`select * from ${table}`);
          for (const row of result.rows) {
            const columns = Object.keys(row);
            const placeholders = columns.map(() => "?").join(",");
            const values = columns.map((column) => sqliteValue(row[column]));
            state.sqlite.prepare(`insert into ${table} (${columns.join(",")}) values (${placeholders})`).run(...values);
          }
        }
        const maxInv = state.sqlite.prepare("select max(inv_id) as max_inv from orders").get();
        const nextInv = Number(maxInv?.max_inv || 999) + 1;
        if (nextInv > 1000) state.sqlite.prepare("update order_inv set value = ? where id = 1").run(nextInv);
        state.sqlite.exec("commit");
      } catch (error) {
        state.sqlite.exec("rollback");
        throw error;
      } finally {
        state.sqlite.exec("pragma foreign_keys = on");
      }
    }
    state.sqlite.prepare("insert into shop_meta (key, value) values ('pg-import', '1') on conflict (key) do update set value = excluded.value").run();
  } finally {
    await client.end();
  }
}

const backupLimit = 32 * 1024 * 1024;
const backupTables = ["users", "plans", "vpn_keys", "orders", "sessions", "shop_meta", "order_inv"];

function readBodyBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function backupCounts(file) {
  const size = statSync(file).size;
  if (size === 0 || size > backupLimit) throw Object.assign(new Error("Файл копии пустой или больше 32 МБ"), { status: 400 });
  const header = readFileSync(file).subarray(0, 16);
  if (size < 16 || header.toString("utf8", 0, 15) !== "SQLite format 3") throw Object.assign(new Error("Это не файл базы SQLite"), { status: 400 });
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    throw Object.assign(new Error("Файл базы не открывается"), { status: 400 });
  }
  try {
    const integrity = db.prepare("pragma integrity_check").get();
    if (integrity?.integrity_check !== "ok") throw Object.assign(new Error("Файл базы повреждён"), { status: 400 });
    const names = new Set(db.prepare("select name from sqlite_master where type = 'table'").all().map((row) => row.name));
    if (backupTables.some((table) => !names.has(table))) throw Object.assign(new Error("В файле нет таблиц магазина"), { status: 400 });
    const count = (table) => Number(db.prepare(`select count(*) as count from ${table}`).get().count);
    return { users: count("users"), keys: count("vpn_keys"), orders: count("orders"), plans: count("plans") };
  } finally {
    db.close();
  }
}

async function createBackup() {
  return enqueueSqlite(() => {
    const dest = join(tmpdir(), `lotweb-${randomBytes(8).toString("hex")}.db`);
    try {
      state.sqlite.exec(`vacuum into '${dest.replaceAll("'", "''")}'`);
      return readFileSync(dest);
    } finally {
      if (existsSync(dest)) unlinkSync(dest);
    }
  });
}

async function restoreBackup(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 16 || bytes.length > backupLimit) {
    return { error: "Файл копии пустой или больше 32 МБ", status: 400 };
  }
  const incoming = join(tmpdir(), `lotweb-restore-${randomBytes(8).toString("hex")}.db`);
  writeFileSync(incoming, bytes, { mode: 0o600 });
  let counts;
  try {
    counts = backupCounts(incoming);
  } catch (error) {
    if (existsSync(incoming)) unlinkSync(incoming);
    return { error: error instanceof Error ? error.message : "Файл копии не подошёл", status: error.status || 400 };
  }
  const previous = `${sqliteFile}.previous`;
  try {
    await enqueueSqlite(() => {
      try { state.sqlite?.close(); } catch { /* The file is replaced below. */ }
      state.sqlite = null;
      if (existsSync(sqliteFile)) copyFileSync(sqliteFile, previous);
      copyFileSync(incoming, sqliteFile);
      chmodSync(sqliteFile, 0o600);
      try {
        openSqlite();
      } catch (error) {
        if (existsSync(previous)) copyFileSync(previous, sqliteFile);
        openSqlite();
        throw error;
      } finally {
        if (existsSync(previous)) unlinkSync(previous);
      }
    });
  } finally {
    if (existsSync(incoming)) unlinkSync(incoming);
  }
  return { ok: true, ...counts };
}

async function keepAdminSession(req, user) {
  const token = readCookies(req)[SESSION] || "";
  if (!token || !user?.email) return;
  const hash = sha(token);
  const existing = await sql("select id from sessions where token_hash = $1", [hash]);
  if (existing[0]) return;
  const owners = await sql("select id from users where email = $1", [user.email]);
  let userId = owners[0]?.id;
  if (!userId) {
    userId = nid();
    await sql("insert into users (id, email) values ($1, $2)", [userId, user.email]);
  }
  await sql("insert into sessions (id, user_id, token_hash, expires_at) values ($1,$2,$3,$4)", [
    nid(),
    userId,
    hash,
    new Date(Date.now() + 30 * DAY).toISOString(),
  ]);
}

async function ensureCatalog(query) {
  const mark = await query("select value from shop_meta where key = 'catalog'");
  if (mark[0]?.value === CATALOG_MARK) return;
  for (const [id, title, days, price, sort] of CATALOG) {
    await query(
      `insert into plans (id, title, days, price_rub, traffic_gb, sort, active)
       values ($1, $2, $3, $4, 0, $5, true)
       on conflict (id) do update set title = excluded.title, days = excluded.days, price_rub = excluded.price_rub,
         traffic_gb = 0, sort = excluded.sort, active = true`,
      [id, title, days, price, sort],
    );
  }
  await query("update plans set active = false where id not in ('m1', 'm2', 'm3')");
  await query(
    "insert into shop_meta (key, value) values ('catalog', $1) on conflict (key) do update set value = excluded.value",
    [CATALOG_MARK],
  );
}

function sha(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sameHash(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function nid() {
  return randomBytes(16).toString("hex");
}

function normalizeEmail(value) {
  if (typeof value !== "string") return "";
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "";
  return email;
}

function safeNext(value) {
  if (!value || typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\") || value.includes("://") || value.includes("<") || value.includes(">")) {
    return "/cabinet";
  }
  try {
    const url = new URL(value, "http://local");
    if (url.origin !== "http://local") return "/cabinet";
    if (url.pathname === "/cabinet" || url.pathname === "/admin" || url.pathname.startsWith("/pay/")) return `${url.pathname}${url.search}`;
  } catch {
    return "/cabinet";
  }
  return "/cabinet";
}

function nextExpiry(currentMs, nowMs, days) {
  return Math.max(Number.isFinite(currentMs) ? currentMs : 0, nowMs) + days * DAY;
}

function nextQuotaBytes(currentBytes, addGb) {
  if (addGb <= 0) return 0;
  return (Number.isFinite(currentBytes) ? currentBytes : 0) + addGb * 1024 * 1024 * 1024;
}

function headerEquals(got, expected) {
  const left = Buffer.from(String(got || ""));
  const right = Buffer.from(expected);
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

function amountsMatch(paid, expectedRubles) {
  const value = Number(paid);
  return Number.isFinite(value) && Math.abs(value - expectedRubles) < 0.001;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function formatDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric" }).format(date);
}

function truthy(value) {
  return value === true || value === "t" || value === "true" || value === 1;
}

function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

async function sendMail(to, subject, text, html) {
  if (!mailConfigured()) throw new Error("mail is not configured");
  const port = Number(process.env.SMTP_PORT || 587);
  const user = env("SMTP_USER");
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: user ? { user, pass: process.env.SMTP_PASS ?? "" } : undefined,
  });
  await transporter.sendMail({ from: process.env.SMTP_FROM, to, subject, text, html });
}

async function requestLogin({ emailRaw, next, ip }) {
  const email = normalizeEmail(emailRaw);
  if (!email) return { error: "Введите почту целиком, например name@mail.ru", status: 400 };
  const from = loginFrom();
  if (!from) return { error: "Не задан домен, с которого уходит письмо.", status: 503 };
  if (await limited(email, ip)) return { error: "Слишком много попыток. Попробуйте через 15 минут.", status: 429 };
  const code = String(randomInt(0, 1000000)).padStart(6, "0");
  const text = `Код для входа в LotVPN: ${code}\n\nОн действует 10 минут. Если вы не запрашивали вход, это письмо можно не читать.`;
  try {
    await sendPhpMail({ to: email, subject: "Код для входа в LotVPN", text, from });
  } catch (error) {
    console.error("login mail failed");
    return { error: mailErrorText(error), status: 502 };
  }
  await sql("update login_codes set used_at = now() where email = $1 and used_at is null", [email]);
  await sql(
    "insert into login_codes (id, email, code_hash, token_hash, next_path, expires_at) values ($1,$2,$3,$4,$5,$6)",
    [nid(), email, sha(`${email}:${code}`), sha(randomBytes(16).toString("hex")), safeNext(next), new Date(Date.now() + 10 * 60 * 1000).toISOString()],
  );
  return { ok: true, email };
}

async function limited(email, ip) {
  await sql("delete from login_limits where created_at < now() - interval '1 hour'");
  const count = async (bucket) => Number((await sql("select count(*)::text as count from login_limits where bucket = $1 and created_at > now() - interval '15 minutes'", [bucket]))[0]?.count ?? 0);
  if ((await count(`email:${email}`)) >= 5 || (await count(`ip:${ip}`)) >= 20) return true;
  await sql("insert into login_limits (bucket) values ($1), ($2)", [`email:${email}`, `ip:${ip}`]);
  return false;
}

async function openSession(email, nextPath) {
  const existing = await sql("select id from users where email = $1", [email]);
  const userId = existing[0]?.id ?? nid();
  if (!existing[0]) await sql("insert into users (id, email) values ($1, $2)", [userId, email]);
  const sessionToken = randomBytes(32).toString("base64url");
  await sql("insert into sessions (id, user_id, token_hash, expires_at) values ($1,$2,$3,$4)", [
    nid(),
    userId,
    sha(sessionToken),
    new Date(Date.now() + 30 * DAY).toISOString(),
  ]);
  return { sessionToken, nextPath: safeNext(nextPath), user: { id: userId, email } };
}

async function verifyCode(emailRaw, codeRaw) {
  const email = normalizeEmail(emailRaw);
  const code = String(codeRaw || "").replace(/\D/g, "");
  if (!email || code.length !== 6) return null;
  const rows = await sql(
    `select id, code_hash, next_path, attempts from login_codes
     where email = $1 and used_at is null and expires_at > now() order by created_at desc limit 1`,
    [email],
  );
  const row = rows[0];
  if (!row || Number(row.attempts) >= 5) return null;
  if (!sameHash(row.code_hash, sha(`${email}:${code}`))) {
    await sql("update login_codes set attempts = attempts + 1 where id = $1", [row.id]);
    return null;
  }
  const consumed = await sql("update login_codes set used_at = now() where id = $1 and used_at is null returning id", [row.id]);
  if (!consumed[0]) return null;
  return openSession(email, row.next_path);
}

async function verifyMagic(token) {
  if (!token || token.length < 20 || token.length > 200) return null;
  const rows = await sql(
    "select id, email, next_path from login_codes where token_hash = $1 and used_at is null and expires_at > now() limit 1",
    [sha(token)],
  );
  const row = rows[0];
  if (!row) return null;
  const consumed = await sql("update login_codes set used_at = now() where id = $1 and used_at is null returning id", [row.id]);
  if (!consumed[0]) return null;
  return openSession(row.email, row.next_path);
}

async function currentUser(req) {
  const token = readCookies(req)[SESSION] || "";
  if (!token) return null;
  const rows = await sql(
    `select users.id, users.email from sessions join users on users.id = sessions.user_id
     where sessions.token_hash = $1 and sessions.expires_at > now() limit 1`,
    [sha(token)],
  );
  return rows[0] ?? null;
}

async function destroySession(req) {
  const token = readCookies(req)[SESSION] || "";
  if (token) await sql("delete from sessions where token_hash = $1", [sha(token)]);
}

function assertOk(result, fallback) {
  if (result.status >= 200 && result.status < 300 && result.json?.success !== false) return;
  const msg = typeof result.json?.msg === "string" ? result.json.msg.replace(/\s+/g, " ").trim() : "";
  if (msg) throw new Error(msg.slice(0, 180));
  throw new Error(`${fallback}. Панель ответила HTTP ${result.status || 0}.`);
}

function safeHttp(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return "";
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    return url.toString();
  } catch {
    return "";
  }
}

function isShareLink(value) {
  return /^(vless|vmess|trojan|ss|hy2|hysteria2):\/\//.test(value) && !/[\s<>]/.test(value);
}

function panelFetch(url, init = {}) {
  if (!panelState().insecure || !url.startsWith("https:")) return fetch(url, init);
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const headers = {};
    new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
    const req = https.request({
      hostname: target.hostname,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method: init.method || "GET",
      headers,
      rejectUnauthorized: false,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const out = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) value.forEach((item) => out.append(key, item));
          else if (value != null) out.append(key, value);
        }
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode || 500, headers: out }));
      });
    });
    const abort = () => req.destroy(new Error("aborted"));
    init.signal?.addEventListener("abort", abort, { once: true });
    req.on("error", reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

async function panel(path, init, retry = true) {
  const state = panelState();
  const base = state.baseUrl;
  const headers = new Headers(init?.headers);
  headers.set("accept", "application/json");
  if (init?.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const token = state.token;
  if (token) headers.set("authorization", `Bearer ${token}`);
  else headers.set("cookie", await panelCookie());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await panelFetch(`${base}${path}`, { ...init, headers, cache: "no-store", redirect: "manual", signal: controller.signal });
    if ((response.status === 401 || response.status === 403 || response.status === 302) && retry && !token) {
      panelMemoryBucket().cookie = undefined;
      return panel(path, init, false);
    }
    const text = await response.text();
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch { json = null; }
    }
    return { status: response.status, json };
  } catch (error) {
    const code = error?.cause?.code || error?.name || "сеть";
    throw new Error(`Нет связи с панелью 3x-ui (${code}). Если сертификат самоподписанный, включите это в карточке панели.`);
  } finally {
    clearTimeout(timer);
  }
}

async function panelCookie() {
  const bucket = panelMemoryBucket();
  const cached = bucket.cookie;
  if (cached && cached.until > Date.now()) return cached.value;
  const state = panelState();
  const response = await panelFetch(`${state.baseUrl}/login`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ username: state.username, password: state.password }),
    cache: "no-store",
    redirect: "manual",
  });
  const pieces = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  const value = pieces.map((cookie) => cookie.split(";")[0]).filter(Boolean).join("; ");
  if (!value || response.status >= 400) throw new Error("Панель 3x-ui не приняла вход");
  bucket.cookie = { value, until: Date.now() + 20 * 60 * 1000 };
  return value;
}

function clientUuid(client) {
  const uuid = typeof client?.uuid === "string" ? client.uuid.trim() : "";
  if (uuid) return uuid;
  const id = client?.id;
  if (typeof id === "string" && id.trim() && !/^\d+$/.test(id.trim())) return id.trim();
  return "";
}

function present(client, email, inboundId, panelApi, shareLink, subRoot) {
  const uuid = clientUuid(client);
  const subId = String(client.subId || "");
  const base = subRoot || subscriptionBase();
  const panelEmail = typeof client.email === "string" && client.email ? client.email : email;
  return {
    email: panelEmail,
    uuid,
    subId,
    expiresAtMs: Number(client.expiryTime) || 0,
    subscriptionUrl: subscriptionLink(base, subId),
    shareLink: shareLink && isShareLink(shareLink) ? shareLink : "",
    inboundId,
    panelApi,
    comment: typeof client.comment === "string" ? client.comment : "",
    enable: client.enable !== false,
    raw: client,
  };
}

async function findClient(email) {
  if (!panelState().baseUrl) throw new Error("Панель 3x-ui не подключена");
  const bucket = panelMemoryBucket();
  if (!bucket.legacy) {
    const modern = await panel(`/panel/api/clients/get/${encodeURIComponent(email)}`);
    if (modern.status === 404 && !modern.json) bucket.legacy = true;
    else if (modern.status === 404) return null;
    else if (modern.status === 200 && modern.json?.success === true && modern.json.obj) {
      const obj = modern.json.obj;
      const client = obj.client ?? obj;
      if (!client || typeof client.email !== "string") return null;
      const links = Array.isArray(obj.externalLinks) ? obj.externalLinks : [];
      const share = links.find((item) => item && item.kind === "link" && typeof item.value === "string" && isShareLink(item.value));
      const inbound = Array.isArray(obj.inboundIds) ? Number(obj.inboundIds[0]) : inboundIds()[0];
      return present(client, email, Number.isInteger(inbound) ? inbound : null, "clients", share?.value, await subscriptionRoot());
    } else if (modern.json?.success === false) return null;
  }
  const legacy = await legacyInbound();
  if (!legacy) return null;
  const client = legacy.clients.find((item) => item.email === email);
  return client ? present(client, email, legacy.inboundId, "inbounds", "", await subscriptionRoot()) : null;
}

function dropPanelCache() {
  delete panelMemoryBucket().inbound;
}

async function legacyInbound() {
  const bucket = panelMemoryBucket();
  const cached = bucket.inbound;
  if (cached && cached.until > Date.now()) return cached.value;
  const inboundId = inboundIds()[0];
  const result = await panel(`/panel/api/inbounds/get/${inboundId}`);
  let value = null;
  if (result.status !== 404 && result.json?.success === true && result.json.obj?.settings != null) {
    try {
      const settings = typeof result.json.obj.settings === "string" ? JSON.parse(result.json.obj.settings) : result.json.obj.settings;
      value = settings && typeof settings === "object" ? { inboundId, clients: Array.isArray(settings.clients) ? settings.clients : [] } : null;
    } catch {
      value = null;
    }
  }
  bucket.inbound = { until: Date.now() + 4000, value };
  return value;
}

function panelName(email, index) {
  const normalized = String(email || "").trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  const local = (at > 0 ? normalized.slice(0, at) : "user").replace(/[^a-z0-9_.+-]/g, "").slice(0, 40) || "user";
  const domain = (at > 0 ? normalized.slice(at + 1) : "mail.local").replace(/[^a-z0-9.-]/g, "").slice(0, 48) || "mail.local";
  return index === 1 ? `${local}@${domain}` : `${local}+${index}@${domain}`;
}

function ownsPanelName(email, name) {
  for (let index = 1; index <= 40; index += 1) if (panelName(email, index) === name) return true;
  return false;
}

function namesFor(email, keys) {
  const assigned = new Map();
  const used = new Set();
  for (const key of keys) {
    if (ownsPanelName(email, key.client_email)) {
      assigned.set(key.id, key.client_email);
      used.add(key.client_email);
    }
  }
  for (const key of keys) {
    if (assigned.has(key.id)) continue;
    for (let index = 1; index <= 40; index += 1) {
      const name = panelName(email, index);
      if (used.has(name)) continue;
      used.add(name);
      assigned.set(key.id, name);
      break;
    }
  }
  return assigned;
}

async function freshClientEmail(userEmail) {
  const rows = await sql("select client_email from vpn_keys");
  const taken = new Set(rows.map((row) => String(row.client_email || "")));
  for (let index = 1; index <= 40; index += 1) {
    const name = panelName(userEmail, index);
    if (taken.has(name)) continue;
    if (panelState().baseUrl && (await findClient(name))) continue;
    return name;
  }
  throw new Error("Не удалось подобрать свободное имя ключа по этой почте");
}

async function firstShareLink(email) {
  try {
    const result = await panel(`/panel/api/clients/links/${encodeURIComponent(email)}`);
    const list = Array.isArray(result.json?.obj) ? result.json.obj : [];
    return list.find((item) => isShareLink(item)) || "";
  } catch {
    return "";
  }
}

async function issueClient(input) {
  const existing = await findClient(input.email);
  if (existing) {
    if (!input.reuse) throw new Error("В панели уже есть ключ с таким именем");
    return existing;
  }
  const flow = xuiFlow();
  const payload = {
    email: input.email,
    id: input.uuid,
    subId: input.subId,
    totalGB: input.totalBytes,
    expiryTime: input.expiryTime,
    limitIp: IP_LIMIT,
    limitHwid: DEVICE_LIMIT,
    tgId: 0,
    enable: true,
    comment: input.comment,
    ...(flow ? { flow } : {}),
  };
  const bucket = panelMemoryBucket();
  if (!bucket.legacyAdd) {
    const modern = await panel("/panel/api/clients/add", {
      method: "POST",
      body: JSON.stringify({ client: payload, inboundIds: inboundIds() }),
    });
    if (modern.status !== 404) {
      assertOk(modern, "Не удалось создать ключ в панели");
      dropPanelCache();
      const created = await findClient(input.email);
      if (!created) throw new Error("Панель не вернула созданный ключ");
      if (!created.shareLink) created.shareLink = await firstShareLink(input.email);
      return created;
    }
    bucket.legacyAdd = true;
  }
  const legacy = await panel("/panel/api/inbounds/addClient", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      id: String(inboundIds()[0]),
      settings: JSON.stringify({ clients: [{ ...payload, tgId: "", reset: 0 }] }),
    }).toString(),
  });
  assertOk(legacy, "Не удалось создать ключ в панели");
  dropPanelCache();
  const created = await findClient(input.email);
  if (!created) throw new Error("Панель не вернула созданный ключ");
  if (!created.shareLink) created.shareLink = await firstShareLink(input.email);
  return created;
}

function limitsReady(raw) {
  return Number(raw?.limitIp) === IP_LIMIT && Number(raw?.limitHwid) === DEVICE_LIMIT;
}

async function applyLimits(client) {
  if (!client || limitsReady(client.raw)) return client;
  const seen = panelMemory.__lotLimitOnce ??= new Set();
  if (seen.has(client.email)) return client;
  seen.add(client.email);
  try {
    return await updateClient(client, { limitIp: IP_LIMIT, limitHwid: DEVICE_LIMIT });
  } catch {
    return client;
  }
}

function editable(raw, overrides) {
  const body = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") body[key] = value;
  }
  return { ...body, ...overrides };
}

function allowedIPList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value !== "string") return [];
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function panelClientBody(raw, overrides) {
  const body = editable(raw, overrides);
  body.allowedIPs = allowedIPList(raw?.allowedIPs);
  if (typeof body.clientHostRuleIds === "string") {
    body.clientHostRuleIds = body.clientHostRuleIds.split(",").map((item) => Number(item.trim())).filter((item) => Number.isInteger(item));
  }
  if (typeof body.reverse === "string") delete body.reverse;
  for (const key of ["tgId", "limitIp", "limitHwid", "totalGB", "expiryTime", "reset"]) {
    if (typeof body[key] === "string") body[key] = Number(body[key]) || 0;
  }
  if (typeof body.keepAlive === "string" && /^-?\d+$/.test(body.keepAlive.trim())) body.keepAlive = Number(body.keepAlive);
  return body;
}

async function confirmClientUpdate(email, expiryTime) {
  const confirmed = await findClient(email);
  if (!confirmed) throw new Error("Панель не подтвердила обновление ключа");
  const want = Number(expiryTime);
  if (want > 0 && !(confirmed.expiresAtMs + 5000 >= want)) {
    throw new Error("Панель не сохранила новый срок ключа");
  }
  return confirmed;
}

async function updateClient(current, overrides) {
  const next = panelClientBody(current.raw, {
    email: current.email,
    subId: current.subId,
    expiryTime: current.expiresAtMs,
    enable: current.enable !== false,
    ...overrides,
  });
  if (current.uuid) next.id = current.uuid;
  else delete next.id;
  const bucket = panelMemoryBucket();
  if (current.panelApi === "clients" && !bucket.legacy) {
    const modern = await panel(`/panel/api/clients/update/${encodeURIComponent(current.email)}`, {
      method: "POST",
      body: JSON.stringify(next),
    });
    if (modern.status !== 404) {
      assertOk(modern, "Не удалось обновить ключ в панели");
      dropPanelCache();
      return confirmClientUpdate(next.email, next.expiryTime);
    }
    bucket.legacy = true;
  }
  if (!current.uuid) throw new Error("Панель не вернула идентификатор ключа");
  const legacy = await panel(`/panel/api/inbounds/updateClient/${encodeURIComponent(current.uuid)}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      id: String(current.inboundId ?? inboundIds()[0]),
      settings: JSON.stringify({ clients: [next] }),
    }).toString(),
  });
  assertOk(legacy, "Не удалось обновить ключ в панели");
  dropPanelCache();
  return confirmClientUpdate(next.email, next.expiryTime);
}

async function extendClientTo(input) {
  const current = await findClient(input.email);
  if (!current) throw new Error("Ключ не найден в панели");
  const totalBytes = input.addGb <= 0 ? 0 : (Number(current.raw.totalGB) || 0) + input.addGb * 1024 * 1024 * 1024;
  const sameTerm = current.expiresAtMs + 5000 >= input.expiryTime && current.enable !== false && limitsReady(current.raw);
  if (sameTerm && input.addGb <= 0) return current;
  return updateClient(current, {
    email: input.email,
    expiryTime: input.expiryTime,
    totalGB: totalBytes,
    enable: true,
    limitIp: IP_LIMIT,
    limitHwid: DEVICE_LIMIT,
    comment: input.comment,
  });
}

const ORDER_SELECT = `select orders.id, orders.inv_id::text, orders.user_id, orders.plan_id, orders.key_id, orders.kind,
  orders.amount_rub, orders.status, orders.demo, orders.last_error, orders.extend_until_ms::text,
  plans.title as plan_title, plans.days as plan_days
  from orders join plans on plans.id = orders.plan_id`;

function normalizeOrder(row) {
  return {
    ...row,
    inv_id: String(row.inv_id),
    amount_rub: Number(row.amount_rub),
    plan_days: Number(row.plan_days),
    kind: row.kind === "renew" ? "renew" : "new",
    status: row.status === "paid" ? "paid" : "pending",
    demo: truthy(row.demo),
  };
}

function normalizeKey(row) {
  return {
    ...row,
    expires_at: toIso(row.expires_at),
    created_at: toIso(row.created_at),
    demo: truthy(row.demo),
    traffic_gb: Number(row.traffic_gb),
    enabled: row.enabled === undefined ? true : truthy(row.enabled),
  };
}

function mapPlan(row) {
  return {
    ...row,
    days: Number(row.days),
    price_rub: Number(row.price_rub),
    traffic_gb: Number(row.traffic_gb),
    sort: Number(row.sort ?? 0),
    active: truthy(row.active),
  };
}

async function listPlans() {
  const rows = await sql("select id, title, days, price_rub, traffic_gb, sort, active from plans where active = true order by sort, days");
  return rows.map(mapPlan);
}

async function listPlansAll() {
  const rows = await sql("select id, title, days, price_rub, traffic_gb, sort, active from plans order by sort, days, id");
  return rows.map(mapPlan);
}

async function savePlan(input) {
  const id = String(input.id || "").trim().toLowerCase();
  const title = String(input.title || "").trim().replace(/\s+/g, " ");
  const days = Number(input.days);
  const price = Number(input.priceRub);
  const traffic = Number(input.trafficGb ?? 0);
  const sort = Number(input.sort ?? days);
  const active = input.active !== false && input.active !== "false" && input.active !== 0;
  if (!PLAN_RE.test(id)) return { error: "Код тарифа: латинские буквы и цифры, до 32 знаков", status: 400 };
  if (title.length < 1 || title.length > 80) return { error: "Название от 1 до 80 символов", status: 400 };
  if (!Number.isInteger(days) || days < 1 || days > 3650) return { error: "Срок от 1 до 3650 дней", status: 400 };
  if (!Number.isInteger(price) || price < 1 || price > PAYMENT_MAX_RUB) return { error: "Платёжная система не проводит платёж на эту сумму.", status: 400 };
  if (!Number.isInteger(traffic) || traffic < 0 || traffic > 100_000) return { error: "Трафик укажите числом гигабайт. 0 значит без лимита.", status: 400 };
  if (!Number.isInteger(sort) || sort < 0 || sort > 10_000) return { error: "Порядок от 0 до 10000", status: 400 };
  if (input.create) {
    const existing = await sql("select id from plans where id = $1", [id]);
    if (existing[0]) return { error: "Такой код тарифа уже есть", status: 409 };
    await sql(
      "insert into plans (id, title, days, price_rub, traffic_gb, sort, active) values ($1,$2,$3,$4,$5,$6,$7)",
      [id, title, days, price, traffic, sort, active],
    );
    return { ok: true };
  }
  const updated = await sql(
    "update plans set title=$2, days=$3, price_rub=$4, traffic_gb=$5, sort=$6, active=$7 where id=$1 returning id",
    [id, title, days, price, traffic, sort, active],
  );
  if (!updated[0]) return { error: "Тариф не найден", status: 404 };
  return { ok: true };
}

function publicPanel(panel, users) {
  return {
    id: panel.id,
    title: panel.title,
    baseUrl: panel.baseUrl,
    apiTokenSet: Boolean(panel.apiToken),
    username: panel.username,
    passwordSet: Boolean(panel.password),
    inboundIds: panel.inboundIds,
    subBaseUrl: panel.subBaseUrl,
    insecureTls: panel.insecureTls,
    flow: panel.flow,
    maxClients: panel.maxClients,
    enabled: panel.enabled,
    sort: panel.sort,
    users,
  };
}

async function adminSettingsView() {
  const settings = existsSync(settingsFile) ? loadSettings() : envSettings();
  const counts = await panelCounts();
  const unassigned = counts.get("") || 0;
  const panels = settings.panels.slice().sort((a, b) => a.sort - b.sort || a.title.localeCompare(b.title, "ru"));
  const home = Math.max(0, panels.findIndex((panel) => panelReady(panel)));
  return {
    payment: {
      merchantId: settings.payment.merchantId,
      secretSet: Boolean(settings.payment.secret),
      method: Number(settings.payment.method) || 2,
      apiBase: settings.payment.apiBase,
    },
    mail: { domain: mailDomain() },
    panels: panels.map((panel, index) => publicPanel(panel, (counts.get(panel.id) || 0) + (index === home ? unassigned : 0))),
  };
}

function savePayment(input) {
  const current = loadSettings();
  const merchantId = String(input.merchantId || "").trim();
  const secret = String(input.secret || "").trim() || current.payment.secret;
  const method = String(input.method ?? current.payment.method ?? "2").trim();
  const apiBase = String(input.apiBase || "").trim();
  if (merchantId && (merchantId.length < 8 || merchantId.length > 80)) return { error: "Проверьте идентификатор магазина", status: 400 };
  if (secret && secret.length < 8) return { error: "Секрет слишком короткий", status: 400 };
  if (!paymentMethods.includes(Number(method))) return { error: "Неизвестный способ оплаты", status: 400 };
  if (apiBase) {
    try {
      const url = new URL(apiBase);
      if (url.protocol !== "https:") return { error: "Адрес API должен начинаться с https://", status: 400 };
    } catch {
      return { error: "Адрес API указан неверно", status: 400 };
    }
  }
  saveSettings({ ...current, payment: { merchantId, secret, method, apiBase } });
  return { ok: true };
}

function saveMailDomain(input) {
  const domain = cleanDomain(input.domain);
  if (!domain) return { error: "Укажите домен, например lotvknp.top", status: 400 };
  const current = loadSettings();
  saveSettings({ ...current, mail: { domain } });
  return { ok: true, domain };
}

function panelFromInput(input, existing) {
  const baseUrl = String(input.baseUrl || "").trim();
  let parsed;
  try { parsed = new URL(baseUrl); } catch { return { error: "Адрес панели указан неверно", status: 400 }; }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return { error: "Адрес панели должен начинаться с http:// или https://", status: 400 };
  const inboundIds = parseInboundIds(input.inboundIds);
  if (!inboundIds.length) return { error: "Укажите номер входящего подключения", status: 400 };
  const maxClients = Number(input.maxClients);
  if (!Number.isInteger(maxClients) || maxClients < 1 || maxClients > 100000) return { error: "Лимит пользователей от 1 до 100000", status: 400 };
  const apiToken = String(input.apiToken || "").trim() || existing?.apiToken || "";
  const password = input.password ? String(input.password) : (existing?.password || "");
  const username = String(input.username || "").trim();
  if (!apiToken && !(username && password)) return { error: "Нужен токен панели или логин с паролем", status: 400 };
  const subBaseUrl = String(input.subBaseUrl || "").trim();
  if (subBaseUrl) {
    try {
      const url = new URL(subBaseUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") return { error: "Адрес подписки указан неверно", status: 400 };
    } catch {
      return { error: "Адрес подписки указан неверно", status: 400 };
    }
  }
  const sort = Number(input.sort ?? existing?.sort ?? 0);
  if (!Number.isInteger(sort) || sort < 0 || sort > 10000) return { error: "Порядок от 0 до 10000", status: 400 };
  return {
    panel: normalizePanel({
      id: existing?.id || String(input.id || "").trim() || nid(),
      title: String(input.title || "").trim() || "Сервер",
      baseUrl,
      apiToken,
      username,
      password,
      inboundIds: inboundIds.join(","),
      subBaseUrl,
      insecureTls: input.insecureTls === true || input.insecureTls === "true",
      flow: String(input.flow || existing?.flow || "xtls-rprx-vision").trim() || "xtls-rprx-vision",
      maxClients,
      enabled: input.enabled !== false && input.enabled !== "false" && input.enabled !== 0,
      sort,
    }),
  };
}

function savePanel(input) {
  const current = loadSettings();
  const id = String(input.id || "").trim();
  const existing = id ? current.panels.find((item) => item.id === id) : null;
  if (id && !existing) return { error: "Панель не найдена", status: 404 };
  const built = panelFromInput(input, existing);
  if (built.error) return built;
  const panels = existing ? current.panels.map((item) => item.id === existing.id ? built.panel : item) : [...current.panels, built.panel];
  saveSettings({ ...current, panels });
  return { ok: true };
}

function deletePanel(id) {
  const current = loadSettings();
  if (!current.panels.some((item) => item.id === id)) return { error: "Панель не найдена", status: 404 };
  saveSettings({ ...current, panels: current.panels.filter((item) => item.id !== id) });
  return { ok: true };
}

async function testPanel(input) {
  const current = existsSync(settingsFile) ? loadSettings() : envSettings();
  const existing = current.panels.find((item) => item.id === input.id);
  const built = panelFromInput({ ...input, enabled: true, maxClients: input.maxClients || existing?.maxClients || 100 }, existing);
  if (built.error) return built;
  try {
    const result = await runOnPanel(built.panel, () => panel("/panel/api/inbounds/list"));
    if (result.status >= 200 && result.status < 300 && result.json?.success !== false) {
      const count = Array.isArray(result.json?.obj) ? result.json.obj.length : 0;
      return { ok: true, message: count ? `Панель отвечает. Входящих подключений: ${count}.` : "Панель отвечает." };
    }
    return { error: "Панель не приняла запрос. Проверьте адрес, токен и номер входящего.", status: 502 };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Нет связи с панелью", status: 502 };
  }
}

async function listKeys(userId) {
  const rows = await sql(
    `select id, label, expires_at, subscription_url, share_link, demo, traffic_gb, created_at,
            client_email, client_uuid, sub_id, panel_api, panel_id, inbound_id, enabled
     from vpn_keys where user_id = $1 order by created_at`,
    [userId],
  );
  const keys = rows.map(normalizeKey);
  const users = await sql("select email from users where id = $1", [userId]);
  const plan = namesFor(users[0]?.email || "", keys);
  const synced = [];
  for (const key of keys) synced.push(await syncKey(key, plan.get(key.id)));
  return synced;
}

function keyState(expiresAtMs, enabled, unlimited) {
  if (enabled === false) return "disabled";
  if (!unlimited && expiresAtMs > 0 && expiresAtMs <= Date.now()) return "expired";
  return "active";
}

function storedView(key, stale = false) {
  const expiresAtMs = new Date(key.expires_at).getTime();
  const status = keyState(expiresAtMs, key.enabled !== false, false);
  return { ...key, status: stale ? "stale" : status, active: status === "active", unlimited: false };
}

async function panelCounts() {
  const rows = await sql("select coalesce(panel_id, '') as panel_id, count(*)::text as count from vpn_keys where demo = false group by panel_id");
  return new Map(rows.map((row) => [row.panel_id || "", Number(row.count)]));
}

async function choosePanel() {
  const panels = readyPanels();
  if (!panels.length) return null;
  const counts = await panelCounts();
  const unassigned = counts.get("") || 0;
  const open = panels.map((panel, index) => {
    const used = (counts.get(panel.id) || 0) + (index === 0 ? unassigned : 0);
    return { panel, used, load: used / panel.maxClients };
  }).filter((item) => item.used < item.panel.maxClients);
  open.sort((a, b) => a.load - b.load || a.panel.sort - b.panel.sort);
  return open[0]?.panel || null;
}

async function resolvePanelForKey(key) {
  const panels = readyPanels();
  const known = panels.find((item) => item.id === key?.panel_id);
  if (known) return known;
  if (key?.client_email && key.panel_api !== "demo") {
    for (const item of panels) {
      const found = await runOnPanel(item, async () => {
        try { return await findPanelClient(key); } catch { return null; }
      });
      if (found) {
        if (key.id) await sql("update vpn_keys set panel_id = $2 where id = $1 and panel_id = ''", [key.id, item.id]);
        return item;
      }
    }
  }
  return panels[0] || null;
}

async function findPanelClient(key) {
  if (key?.client_email) {
    const byEmail = await findClient(key.client_email);
    if (byEmail) return byEmail;
  }
  if (key?.sub_id) {
    const rows = await clientsBySubId(key.sub_id);
    if (rows?.length) return rows.find((item) => !key.client_uuid || item.uuid === key.client_uuid) || rows[0];
  }
  if (key?.client_uuid && !/^\d+$/.test(key.client_uuid)) {
    const email = await emailBySearch(key.client_uuid);
    if (email) return findClient(email);
  }
  return null;
}

async function pushPaidExpiry(key, client) {
  const panelMs = Number(client.expiresAtMs) || 0;
  const shopMs = new Date(key.expires_at).getTime();
  if (!(panelMs > 0) || !(shopMs > panelMs + 60000)) return client;
  const paid = await sql(
    "select extend_until_ms from orders where key_id = $1 and kind = 'renew' and status = 'paid'",
    [key.id],
  );
  const target = paid.reduce((max, row) => Math.max(max, Number(row.extend_until_ms) || 0), 0);
  if (!(target > panelMs + 60000) || shopMs + 60000 < target) return client;
  return extendClientTo({
    email: client.email,
    expiryTime: target,
    addGb: 0,
    comment: client.comment || "",
  });
}

async function syncKey(key, wantedName) {
  if (!key) return null;
  if (key.demo || key.panel_api === "demo" || !xuiConfigured()) return storedView(key);
  if (!panelStore.getStore()) {
    const panel = await resolvePanelForKey(key);
    if (!panel) return storedView(key, true);
    return runOnPanel(panel, () => syncKey(key, wantedName));
  }
  try {
    let client = await findPanelClient(key);
    if (!client) return { ...key, status: "missing", active: false, unlimited: false };
    if (client.email && client.email !== key.client_email) {
      key = { ...key, client_email: client.email };
      await sql("update vpn_keys set client_email = $2 where id = $1", [key.id, client.email]);
    }
    client = await pushPaidExpiry(key, client);
    if (wantedName && wantedName !== client.email) {
      const occupied = await findClient(wantedName);
      if (!occupied || (client.uuid && occupied.uuid === client.uuid)) {
        const previousUuid = client.uuid;
        const previousEmail = client.email;
        try {
          await updateClient(client, { email: wantedName });
          const confirmed = await findClient(wantedName);
          if (confirmed && (!previousUuid || confirmed.uuid === previousUuid)) {
            client = confirmed;
            key = { ...key, client_email: confirmed.email, label: confirmed.email };
            await sql("update vpn_keys set client_email = $2, label = $2 where id = $1", [key.id, confirmed.email]);
          } else {
            const still = await findClient(previousEmail);
            if (still) client = still;
          }
        } catch {
          const still = await findClient(previousEmail);
          if (still) client = still;
        }
      }
    }
    client = await applyLimits(client);
    const unlimited = !(Number(client.expiresAtMs) > 0);
    const enabled = client.enable !== false;
    const expiresAt = unlimited ? key.expires_at : new Date(client.expiresAtMs).toISOString();
    const subscription = client.subscriptionUrl || key.subscription_url;
    const share = client.shareLink || key.share_link || "";
    await sql(
      `update vpn_keys set expires_at = $2, subscription_url = $3, share_link = $4, sub_id = $5, client_uuid = $6,
       enabled = $7, inbound_id = $8, label = $9 where id = $1`,
      [key.id, expiresAt, subscription, share, client.subId || key.sub_id, client.uuid || key.client_uuid, enabled, client.inboundId ?? null, key.label],
    );
    const status = keyState(client.expiresAtMs, enabled, unlimited);
    return {
      ...key,
      expires_at: expiresAt,
      subscription_url: subscription,
      share_link: share,
      enabled,
      status,
      active: status === "active",
      unlimited,
    };
  } catch {
    return storedView(key, true);
  }
}

async function createOrder({ userId, planId, kind, keyId }) {
  if (!PLAN_RE.test(planId)) return { error: "Такого тарифа нет", status: 400 };
  const plans = await sql("select id, title, days, price_rub, traffic_gb from plans where id = $1 and active = true", [planId]);
  const plan = plans[0];
  if (!plan) return { error: "Такого тарифа нет", status: 400 };
  if (!Number.isInteger(Number(plan.price_rub)) || Number(plan.price_rub) < 1 || Number(plan.price_rub) > PAYMENT_MAX_RUB) {
    return { error: "Платёжная система не проводит платёж на эту сумму.", status: 400 };
  }
  let savedKey = null;
  if (kind === "renew") {
    if (!keyId || !ID_RE.test(keyId)) return { error: "Выберите ключ, который нужно продлить", status: 400 };
    const keys = await sql("select id from vpn_keys where id = $1 and user_id = $2", [keyId, userId]);
    if (!keys[0]) return { error: "Этот ключ вам не принадлежит", status: 404 };
    savedKey = keys[0].id;
  } else if (xuiConfigured() && !(await choosePanel())) {
    return { error: "Свободных мест на серверах нет. Напишите в поддержку.", status: 503 };
  }
  const pending = await sql(
    "select count(*)::text as count from orders where user_id = $1 and status = 'pending' and created_at > now() - interval '1 day'",
    [userId],
  );
  if (Number(pending[0]?.count ?? 0) >= 8) return { error: "Слишком много неоплаченных счетов. Оплатите открытый или подождите.", status: 429 };
  const rows = await sql(
    `insert into orders (id, inv_id, user_id, plan_id, key_id, kind, amount_rub, status, demo)
     values ($1, nextval('order_inv_seq'), $2, $3, $4, $5, $6, 'pending', $7) returning id, inv_id::text`,
    [nid(), userId, plan.id, savedKey, kind, Number(plan.price_rub), false],
  );
  return { ok: true, id: rows[0].id, demo: false };
}

async function getOrderForUser(orderId, userId) {
  if (!ID_RE.test(orderId)) return null;
  const rows = await sql(`${ORDER_SELECT} where orders.id = $1 and orders.user_id = $2`, [orderId, userId]);
  if (!rows[0]) return null;
  const order = normalizeOrder(rows[0]);
  const key = order.key_id ? await syncedKey(order.key_id, userId) : null;
  return { order, key };
}

async function getOrderByInv(invId) {
  if (!/^\d{1,18}$/.test(String(invId))) return null;
  const rows = await sql(`${ORDER_SELECT} where orders.inv_id = $1`, [invId]);
  return rows[0] ? normalizeOrder(rows[0]) : null;
}

async function getOrderById(orderId) {
  if (!ID_RE.test(orderId)) return null;
  const rows = await sql(`${ORDER_SELECT} where orders.id = $1`, [orderId]);
  return rows[0] ? normalizeOrder(rows[0]) : null;
}

function plategaRedirect(value) {
  try {
    const url = new URL(String(value || ""));

    if (
      url.protocol !== "https:" ||
      !url.hostname ||
      url.username ||
      url.password
    ) {
      return "";
    }

    return url.toString();
  } catch {
    return "";
  }
}

async function startPlatega(order, user, origin) {
  const email = normalizeEmail(user.email);
  if (!email) return { error: "Для оплаты нужна почта покупателя", status: 400 };
  if (!Number.isInteger(Number(order.amount_rub)) || Number(order.amount_rub) < 1 || Number(order.amount_rub) > PAYMENT_MAX_RUB) {
    return { error: "Платёжная система не проводит платёж на эту сумму.", status: 400 };
  }
  const response = await fetch(plategaEndpoint(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "X-MerchantId": paymentConfig().merchantId,
      "X-Secret": paymentConfig().secret,
    },
    body: JSON.stringify({
      paymentMethod: plategaMethod(),
      paymentDetails: { amount: order.amount_rub, currency: "RUB" },
      description: `Подписка LotVPN, ${order.plan_title}, ${order.plan_days} дней, до ${DEVICE_LIMIT} устройств`.slice(0, 180),
      return: `${origin}/pay/success?order=${order.id}`,
      failedUrl: `${origin}/pay/fail?order=${order.id}`,
      payload: order.id,
      orderId: order.id,
      metadata: { user_email: email, userId: user.id },
    }),
  });
const responseText = await response.text();

let data = null;
try {
  data = responseText ? JSON.parse(responseText) : null;
} catch {
  data = null;
}

const redirect = plategaRedirect(data?.redirect);

if (!response.ok || !redirect) {
  console.error("[Platega] Ошибка создания платежа:", {
    httpStatus: response.status,
    statusText: response.statusText,
    message: data?.message || data?.error || null,
    traceId: data?.traceId || data?.traceID || null,
    responseBody: responseText.slice(0, 1000),
  });

  return {
    error: `Не удалось создать платёж в Platega (HTTP ${response.status}). Подробности в логах сервера.`,
    status: 502,
  };
}
  await sql("update orders set platega_id = $2 where id = $1", [order.id, String(data.transactionId || "").slice(0, 80)]);
  return { redirect };
}

async function loadKey(id, userId) {
  const rows = await sql(
    `select id, label, expires_at, subscription_url, share_link, traffic_gb, client_email, client_uuid, sub_id, panel_api, panel_id, inbound_id, demo, enabled, created_at
     from vpn_keys where id = $1 and user_id = $2`,
    [id, userId],
  );
  return rows[0] ? normalizeKey(rows[0]) : null;
}

async function syncedKey(id, userId) {
  const key = await loadKey(id, userId);
  if (!key) return null;
  const users = await sql("select email from users where id = $1", [userId]);
  const siblings = await sql("select id, client_email from vpn_keys where user_id = $1 order by created_at", [userId]);
  return syncKey(key, namesFor(users[0]?.email || "", siblings).get(key.id));
}

function requireLink(url) {
  if (!String(url || "").startsWith("https://") && !String(url || "").startsWith("http://")) {
    throw new Error("Панель не вернула ссылку подписки");
  }
}

async function rememberExpiry(order, currentMs, days) {
  if (order.extend_until_ms) return Number(order.extend_until_ms);
  const target = nextExpiry(currentMs, Date.now(), days);
  await sql("update orders set extend_until_ms = $2 where id = $1 and extend_until_ms is null", [order.id, target]);
  const rows = await sql("select extend_until_ms::text from orders where id = $1", [order.id]);
  return Number(rows[0]?.extend_until_ms ?? target);
}

function demoIssue(email, expiryTime) {
  const subId = randomBytes(8).toString("hex");
  return {
    email,
    uuid: randomUUID(),
    subId,
    expiresAtMs: expiryTime,
    subscriptionUrl: `https://demo.invalid/sub/${subId}`,
    shareLink: "",
    inboundId: null,
    panelApi: "demo",
  };
}

async function rememberError(invId, error) {
  const message = error instanceof Error ? error.message : "Ошибка выдачи";
  await sql("update orders set last_error = $2 where inv_id = $1 and status = 'pending'", [invId, message.replace(/\s+/g, " ").slice(0, 180)]);
}

async function fulfillDemo(orderId, userId) {
  if (liveCheckout()) return { error: "Демо-оплата выключена: подключена Platega", status: 404 };
  const found = await getOrderForUser(orderId, userId);
  if (!found) return { error: "Счёт не найден", status: 404 };
  if (found.order.status === "paid") return { ok: true };
  if (!xuiConfigured()) {
    return { error: "Панель 3x-ui не подключена. Добавьте её в админке: адрес, токен и номер входящего.", status: 503 };
  }
  if (found.order.demo) await sql("update orders set demo = false where id = $1 and status = 'pending'", [found.order.id]);
  try {
    await provision(found.order.inv_id, false);
  } catch (error) {
    if (error instanceof Error && error.message === "Счёт уже обрабатывается") {
      return { error: "Счёт уже обрабатывается. Откройте кабинет через несколько секунд.", status: 409 };
    }
    await rememberError(found.order.inv_id, error);
    const message = error instanceof Error ? error.message : "Не удалось выдать ключ";
    return { error: message, status: 502 };
  }
  return { ok: true };
}

async function fulfillPaid(invId) {
  if (!xuiConfigured()) {
    await rememberError(invId, new Error("Панель 3x-ui не подключена"));
    return "retry";
  }
  try {
    await provision(invId, false);
    return "ok";
  } catch (error) {
    await rememberError(invId, error);
    return "retry";
  }
}

async function listPendingOrders(userId) {
  const rows = await sql(`${ORDER_SELECT} where orders.user_id = $1 and orders.status = 'pending' order by orders.created_at desc limit 8`, [userId]);
  return rows.map(normalizeOrder);
}

async function clearOrders() {
  await sql("delete from orders");
  await sql("alter sequence order_inv_seq restart with 1000");
  return { ok: true };
}

async function listRecentOrders() {
  const rows = await sql(
    `select orders.id, orders.inv_id::text, orders.status, orders.amount_rub, orders.demo, orders.last_error, orders.kind,
            users.email, plans.title as plan_title
     from orders join users on users.id = orders.user_id join plans on plans.id = orders.plan_id
     order by orders.created_at desc limit 20`,
  );
  return rows.map((row) => ({ ...row, inv_id: String(row.inv_id), amount_rub: Number(row.amount_rub), demo: truthy(row.demo) }));
}

async function reissue(invId) {
  const order = await getOrderByInv(String(invId || ""));
  if (!order) return { error: "Счёт с таким номером не найден", status: 404 };
  if (order.demo) return { error: "Это учебный счёт, Platega его не оплачивала", status: 400 };
  if (order.status === "paid") return { ok: true };
  const result = await fulfillPaid(order.inv_id);
  if (result !== "ok") {
    const again = await getOrderByInv(order.inv_id);
    return { error: again?.last_error || "Ключ не выдан. Проверьте панель и номер входящего подключения.", status: 502 };
  }
  return { ok: true };
}

function accessParts(raw) {
  const text = String(raw || "").trim();
  if (!text || text.length > 4000) return null;
  if (isShareLink(text)) {
    const uuid = decodeURIComponent(text.replace(/^[a-z0-9]+:\/\//i, "").split("@")[0] || "");
    if (!/^[0-9a-f-]{8,}/i.test(uuid)) return null;
    return { kind: "uuid", value: uuid, share: text, url: "" };
  }
  const http = safeHttp(text.split(/\s+/)[0]);
  if (http) {
    const id = decodeURIComponent(http.split("?")[0].split("#")[0].split("/").filter(Boolean).pop() || "");
    if (!id) return null;
    return { kind: "sub", value: id, share: "", url: http };
  }
  const email = normalizeEmail(text);
  if (email) return { kind: "email", value: email, share: "", url: "" };
  if (/^[A-Za-z0-9_-]{6,80}$/.test(text)) return { kind: "sub", value: text, share: "", url: "" };
  return null;
}

async function clientsBySubId(subId) {
  const result = await panel(`/panel/api/clients/get/subId/${encodeURIComponent(subId)}`);
  if (result.status === 404 && !result.json) return null;
  if (result.json?.success === false || !Array.isArray(result.json?.obj)) return [];
  const root = await subscriptionRoot();
  return result.json.obj.flatMap((item) => {
    const client = item?.client ?? item;
    if (!client || typeof client.email !== "string") return [];
    const links = Array.isArray(item.externalLinks) ? item.externalLinks : [];
    const share = links.find((link) => link && link.kind === "link" && typeof link.value === "string" && isShareLink(link.value));
    const inbound = Array.isArray(item.inboundIds) ? Number(item.inboundIds[0]) : inboundIds()[0];
    return [present(client, client.email, Number.isInteger(inbound) ? inbound : null, "clients", share?.value, root)];
  });
}

async function emailBySearch(query) {
  const result = await panel(`/panel/api/clients/list/paged?search=${encodeURIComponent(query)}&pageSize=5`);
  const items = result.json?.obj?.items;
  if (!Array.isArray(items)) return "";
  return String(items.find((item) => item?.email)?.email || "");
}

async function locateClient(parts) {
  const panels = readyPanels();
  if (!panels.length) return { error: "Панель 3x-ui не подключена. Добавьте её в админке: адрес, токен и номер входящего.", status: 503 };
  for (const item of panels) {
    const client = await runOnPanel(item, async () => {
      try {
        if (parts.kind === "email") return await findClient(parts.value);
        if (parts.kind === "sub") {
          const rows = await clientsBySubId(parts.value);
          if (rows?.length) return rows[0];
          if (rows === null) {
            const email = await emailBySearch(parts.value);
            return email ? findClient(email) : null;
          }
          return null;
        }
        const email = await emailBySearch(parts.value);
        return email ? findClient(email) : null;
      } catch {
        return null;
      }
    });
    if (client) return { panel: item, client };
  }
  return { error: "Такого ключа нет ни на одной панели. Проверьте ссылку или ключ доступа.", status: 404 };
}

async function importExistingKey({ emailRaw, access }) {
  const email = normalizeEmail(emailRaw);
  if (!email) return { error: "Введите почту покупателя", status: 400 };
  const parts = accessParts(access);
  if (!parts) return { error: "Вставьте ссылку подписки или ключ vless", status: 400 };
  const located = await locateClient(parts);
  if (located.error) return located;
  const { panel, client } = located;
  const expiresAt = client.expiresAtMs > 0 ? new Date(client.expiresAtMs).toISOString() : new Date(Date.now() + 3650 * DAY).toISOString();
  const subscription = parts.url || client.subscriptionUrl;
  if (!String(subscription || "").startsWith("http")) return { error: "Панель не вернула ссылку подписки. Вставьте полную ссылку, которой пользуется клиент.", status: 400 };
  const share = parts.share || client.shareLink || "";
  const enabled = client.enable !== false;
  let userId = (await sql("select id from users where email = $1", [email]))[0]?.id;
  if (!userId) {
    userId = nid();
    await sql("insert into users (id, email) values ($1, $2)", [userId, email]);
  }
  const existing = await sql("select id from vpn_keys where client_email = $1 or (client_uuid <> '' and client_uuid = $2) limit 1", [client.email, client.uuid || ""]);
  let keyId = existing[0]?.id;
  if (keyId) {
    await sql(
      `update vpn_keys set user_id = $1, expires_at = $2, subscription_url = $3, share_link = $4, sub_id = $5, client_uuid = $6,
       enabled = $7, inbound_id = $8, panel_id = $9, panel_api = $10, client_email = $11, label = $11, demo = 0 where id = $12`,
      [userId, expiresAt, subscription, share, client.subId || "", client.uuid || "", enabled ? 1 : 0, client.inboundId ?? null, panel.id, client.panelApi || "clients", client.email, keyId],
    );
  } else {
    keyId = nid();
    await sql(
      `insert into vpn_keys
        (id, user_id, label, client_email, client_uuid, sub_id, inbound_id, expires_at, traffic_gb, subscription_url, share_link, demo, panel_api, panel_id, enabled)
       values ($1,$2,$3,$3,$4,$5,$6,$7,0,$8,$9,0,$10,$11,$12)`,
      [keyId, userId, client.email, client.uuid || "", client.subId || "", client.inboundId ?? null, expiresAt, subscription, share, client.panelApi || "clients", panel.id, enabled ? 1 : 0],
    );
  }
  const saved = await loadKey(keyId, userId);
  const synced = saved ? await syncKey({ ...saved, panel_id: panel.id }, saved.client_email) : null;
  const when = synced?.expires_at || expiresAt;
  return { ok: true, email, expires: formatDate(when), updated: Boolean(existing[0]), active: synced?.active !== false };
}

async function deliverKeyMail(issued) {
  if (!issued?.email || !String(issued.subscriptionUrl || "").startsWith("http")) return;
  const from = loginFrom();
  if (!from) return;
  const verb = issued.renewed ? "Подписка продлена" : "Подписка оплачена";
  const text = `${verb}.\n\n${issued.label} действует до ${issued.expires}.\n\nСсылка для Happ и Incy:\n${issued.subscriptionUrl}\n\nQR-код в этом письме. Его можно сканировать из приложения.`;
  const html = `<div style="font-family:sans-serif;color:#111"><p>${esc(verb)}.</p><p>${esc(issued.label)} действует до <b>${esc(issued.expires)}</b>.</p><p>Ссылка для Happ и Incy:<br><a href="${esc(issued.subscriptionUrl)}">${esc(issued.subscriptionUrl)}</a></p><p><img src="cid:qr@lotvknp.top" alt="QR-код подписки" width="280" height="280"></p></div>`;
  const qr = await QRCode.toBuffer(issued.subscriptionUrl, { width: 280, margin: 1, color: { dark: "#14352c", light: "#ffffff" } });
  await sendPhpMail({ to: issued.email, subject: verb, text, from, html, qr });
}

async function deliverExpiryMail(row) {
  const from = loginFrom();
  if (!from || !row.email) return false;
  const expires = formatDate(row.expires_at);
  const left = Math.max(1, Math.ceil((new Date(row.expires_at).getTime() - Date.now()) / DAY));
  const link = String(row.subscription_url || "");
  const cabinet = cabinetUrl();
  const linkText = link.startsWith("http") ? `\n\nСсылка подписки:\n${link}` : "";
  const cabinetText = cabinet ? `\n\nПродлите её в личном кабинете:\n${cabinet}` : "\n\nПродлите её в личном кабинете, чтобы ключ не отключился.";
  const text = `Подписка LotVPN заканчивается ${expires}. Осталось ${left} дн.${cabinetText}${linkText}`;
  const image = link.startsWith("http") ? `<p><img src="cid:qr@lotvknp.top" alt="QR-код подписки" width="280" height="280"></p>` : "";
  const cabinetHtml = cabinet
    ? `<p>Продлите её в личном кабинете, чтобы ключ не отключился.</p><p><a href="${esc(cabinet)}" style="display:inline-block;background:#a94f79;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 18px;border-radius:999px">Открыть личный кабинет</a></p>`
    : `<p>Продлите её в личном кабинете, чтобы ключ не отключился.</p>`;
  const html = `<div style="font-family:sans-serif;color:#111"><p>Подписка заканчивается <b>${esc(expires)}</b>. Осталось ${left} дн.</p>${cabinetHtml}${link.startsWith("http") ? `<p><a href="${esc(link)}">${esc(link)}</a></p>${image}` : ""}</div>`;
  const qr = link.startsWith("http") ? await QRCode.toBuffer(link, { width: 280, margin: 1, color: { dark: "#14352c", light: "#ffffff" } }) : null;
  await sendPhpMail({ to: row.email, subject: "Подписка LotVPN заканчивается", text, from, html, qr });
  return true;
}

let reminding = false;

async function sendDueReminders() {
  if (reminding) return;
  reminding = true;
  try {
    const until = new Date(Date.now() + 3 * DAY).toISOString();
    const rows = await sql(
      `select vpn_keys.id, vpn_keys.expires_at, vpn_keys.subscription_url, users.email
       from vpn_keys join users on users.id = vpn_keys.user_id
       where vpn_keys.enabled = 1 and vpn_keys.demo = 0
         and vpn_keys.expires_at > lot_now() and vpn_keys.expires_at <= $1
         and vpn_keys.remind_for <> vpn_keys.expires_at
       limit 20`,
      [until],
    );
    for (const row of rows) {
      try {
        await deliverExpiryMail(row);
        await sql("update vpn_keys set remind_for = expires_at where id = $1 and expires_at = $2", [row.id, row.expires_at]);
      } catch {
        console.error("remind mail failed");
      }
    }
  } finally {
    reminding = false;
  }
}

function startReminders() {
  const delay = Number(process.env.LOTWEB_REMIND_DELAY_MS || 5000);
  const run = () => sendDueReminders().catch(() => {});
  setTimeout(run, Number.isFinite(delay) && delay >= 0 ? delay : 5000);
  setInterval(run, 15 * 60 * 1000);
}

async function provision(invId, demo) {
  const claimed = await sql(
    `update orders set claim_until = now() + interval '60 seconds'
     where inv_id = $1 and status = 'pending' and (claim_until is null or claim_until < now()) returning id`,
    [invId],
  );
  if (!claimed[0]) {
    const current = await getOrderByInv(invId);
    if (current?.status === "paid") return;
    throw new Error("Счёт уже обрабатывается");
  }
  try {
    const issued = await applyClaimed(invId, demo);
    if (issued) {
      try {
        await deliverKeyMail(issued);
      } catch {
        console.error("key mail failed");
      }
    }
  } catch (error) {
    await sql("update orders set claim_until = null where inv_id = $1 and status = 'pending'", [invId]);
    throw error;
  }
}

async function applyClaimed(invId, demo) {
  const order = await getOrderByInv(invId);
  if (!order) throw new Error("order missing");
  if (order.status === "paid") return null;
  if (demo !== order.demo) throw new Error("order mode mismatch");
  const traffic = await sql("select traffic_gb from plans where id = $1", [order.plan_id]);
  const plan = { days: order.plan_days, trafficGb: Number(traffic[0]?.traffic_gb ?? 0) };
  const owners = await sql("select email from users where id = $1", [order.user_id]);
  const ownerEmail = owners[0]?.email || "";
  const comment = `${ownerEmail} inv:${order.inv_id}`.trim().slice(0, 120);
  if (order.kind === "renew") {
    if (!order.key_id) throw new Error("renew without key");
    const stored = await loadKey(order.key_id, order.user_id);
    if (!stored) throw new Error("key missing");
    const issued = demo ? await demoRenew(order, stored, plan.days) : await liveRenew(order, stored, plan, comment);
    requireLink(issued.subscriptionUrl);
    const email = await transaction(async (query) => {
      const status = await query("select status from orders where id = $1 for update", [order.id]);
      if (status[0]?.status === "paid") return "";
      await query(
        `update vpn_keys set expires_at = $2, traffic_gb = $3, subscription_url = $4, share_link = $5, demo = $6,
         panel_api = $7, client_uuid = $8, sub_id = $9, inbound_id = $10,
         panel_id = case when $11 <> '' then $11 else panel_id end where id = $1`,
        [
          stored.id,
          new Date(issued.expiresAtMs).toISOString(),
          plan.trafficGb === 0 ? 0 : Number(stored.traffic_gb) + plan.trafficGb,
          issued.subscriptionUrl,
          issued.shareLink || "",
          demo,
          issued.panelApi,
          issued.uuid || stored.client_uuid,
          issued.subId || stored.sub_id,
          issued.inboundId ?? null,
          issued.shopPanelId || "",
        ],
      );
      await query("update orders set status = 'paid', key_id = $2, paid_at = now(), last_error = null where id = $1", [order.id, stored.id]);
      const users = await query("select email from users where id = $1", [order.user_id]);
      return users[0]?.email ?? "";
    });
    return { email, label: stored.label, expires: formatDate(new Date(issued.expiresAtMs)), subscriptionUrl: issued.subscriptionUrl, renewed: true, demo };
  }
  const target = await rememberExpiry(order, 0, plan.days);
  const panel = demo ? null : await choosePanel();
  if (!demo && !panel) throw new Error("Свободных мест на серверах нет. Напишите в поддержку.");
  const issued = demo
    ? demoIssue(await freshClientEmail(ownerEmail), target)
    : await runOnPanel(panel, async () => {
        const clientEmail = await freshClientEmail(ownerEmail);
        const created = await issueClient({
          email: clientEmail,
          subId: randomBytes(8).toString("hex"),
          uuid: randomUUID(),
          expiryTime: target,
          totalBytes: nextQuotaBytes(0, plan.trafficGb),
          comment,
        });
        created.shopPanelId = panel.id;
        return created;
      });
  requireLink(issued.subscriptionUrl);
  const created = await transaction(async (query) => {
    const status = await query("select status from orders where id = $1 for update", [order.id]);
    if (status[0]?.status === "paid") return null;
    const label = issued.email;
    const keyId = nid();
    await query(
      `insert into vpn_keys
        (id, user_id, label, client_email, client_uuid, sub_id, inbound_id, expires_at, traffic_gb, subscription_url, share_link, demo, panel_api, panel_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        keyId,
        order.user_id,
        label,
        issued.email,
        issued.uuid,
        issued.subId,
        issued.inboundId ?? null,
        new Date(issued.expiresAtMs || target).toISOString(),
        plan.trafficGb,
        issued.subscriptionUrl,
        issued.shareLink || "",
        demo,
        issued.panelApi,
        issued.shopPanelId || "",
      ],
    );
    await query("update orders set status = 'paid', key_id = $2, paid_at = now(), last_error = null where id = $1", [order.id, keyId]);
    const users = await query("select email from users where id = $1", [order.user_id]);
    return { label, email: users[0]?.email ?? "" };
  });
  if (!created) return null;
  return {
    email: created.email,
    label: created.label,
    expires: formatDate(new Date(issued.expiresAtMs || target)),
    subscriptionUrl: issued.subscriptionUrl,
    renewed: false,
    demo,
  };
}

async function liveRenew(order, key, plan, comment) {
  if (!panelStore.getStore()) {
    const panel = await resolvePanelForKey(key);
    if (!panel) throw new Error("Панель для этого ключа не найдена");
    const issued = await runOnPanel(panel, () => liveRenew(order, key, plan, comment));
    issued.shopPanelId = issued.shopPanelId || panel.id;
    return issued;
  }
  const peeked = key.panel_api === "demo" ? null : await findPanelClient(key);
  if (!peeked && key.panel_api !== "demo") throw new Error("Ключ не найден в панели");
  const target = await rememberExpiry(order, peeked ? peeked.expiresAtMs : 0, plan.days);
  if (!peeked) {
    const created = await issueClient({
      email: key.client_email,
      subId: key.sub_id || randomBytes(8).toString("hex"),
      uuid: key.client_uuid && !/^\d+$/.test(key.client_uuid) ? key.client_uuid : randomUUID(),
      expiryTime: target,
      totalBytes: nextQuotaBytes(0, plan.trafficGb),
      comment,
    });
    if (created.expiresAtMs + 5000 >= target) return created;
    return extendClientTo({ email: created.email, expiryTime: target, addGb: plan.trafficGb, comment });
  }
  return extendClientTo({ email: peeked.email, expiryTime: target, addGb: plan.trafficGb, comment });
}

async function demoRenew(order, key, days) {
  const current = new Date(key.expires_at).getTime();
  const target = await rememberExpiry(order, Number.isFinite(current) ? current : 0, days);
  return {
    email: key.client_email,
    uuid: key.client_uuid,
    subId: key.sub_id,
    expiresAtMs: target,
    subscriptionUrl: key.subscription_url,
    shareLink: key.share_link,
    inboundId: key.inbound_id ?? null,
    panelApi: "demo",
  };
}

function readCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function behindProxy() {
  return process.env.BIND === "127.0.0.1";
}

function requestOrigin(req) {
  const forwarded = behindProxy() ? String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() : "";
  const proto = forwarded || "http";
  const host = String((behindProxy() ? req.headers["x-forwarded-host"] : "") || req.headers.host || "").split(",")[0].trim();
  if ((proto !== "http" && proto !== "https") || !/^[a-zA-Z0-9.:-]+$/.test(host)) return `http://${req.headers.host}`;
  return `${proto}://${host}`;
}

function originBlocked(req) {
  const origin = req.headers.origin;
  if (!origin) {
    const site = req.headers["sec-fetch-site"];
    return !(site === "same-origin" || site === "same-site" || site === "none");
  }
  return origin !== requestOrigin(req);
}

function clientIp(req) {
  const forwarded = behindProxy() ? String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() : "";
  return (forwarded || String(req.socket?.remoteAddress || "local")).slice(0, 64);
}

function cookieHeader(req, token) {
  const secure = requestOrigin(req).startsWith("https://") ? "; Secure" : "";
  return `${SESSION}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}${secure}`;
}

function clearCookie() {
  return `${SESSION}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

function readBody(req, limit = 8000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

function orderJson(order, key) {
  return {
    id: order.id,
    invId: order.inv_id,
    status: order.status,
    kind: order.kind,
    amountRub: order.amount_rub,
    planTitle: order.plan_title,
    planDays: order.plan_days,
    deviceLimit: DEVICE_LIMIT,
    demo: order.demo,
    practice: !liveCheckout(),
    lastError: order.last_error,
    key: key
      ? {
          id: key.id,
          label: key.label,
          expiresAt: key.expires_at,
          subscriptionUrl: key.subscription_url,
          shareLink: key.share_link,
          demo: key.demo,
          active: key.active === true,
          status: key.status || (key.active ? "active" : "expired"),
          unlimited: key.unlimited === true,
        }
      : null,
  };
}


function shopNotice() {
  if (liveCheckout()) return "";
  if (xuiConfigured()) return "Platega ещё не подключена, деньги не списываются. Демо-оплата создаёт настоящего клиента в панели 3x-ui.";
  const gaps = [];
  if (!plategaConfigured()) gaps.push("В админке не задана платёжная система");
  if (!readyPanels().length) gaps.push("Нет подключённой панели 3x-ui");
  return `Оплата пока учебная, деньги не уходят в платёжную систему. ${gaps.join("; ")}. Настройки меняются в админке и начинают работать сразу.`;
}

function planJson(plan) {
  return { id: plan.id, title: plan.title, days: plan.days, priceRub: plan.price_rub, trafficGb: plan.traffic_gb, sort: plan.sort, active: plan.active };
}

function keyJson(key) {
  return {
    id: key.id,
    label: key.label,
    expiresAt: key.expires_at,
    subscriptionUrl: key.subscription_url,
    shareLink: key.share_link || "",
    demo: key.demo,
    active: key.active === true,
    status: key.status || "expired",
    unlimited: key.unlimited === true,
  };
}

function dayStamp(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function visitPath(path) {
  if (path === "/" || path === "") return "/";
  if (path.startsWith("/pay/")) return "/pay";
  if (["/login", "/cabinet", "/admin", "/privacy", "/terms", "/setup"].includes(path)) return path;
  return "прочее";
}

async function recordVisit(req, path) {
  const day = dayStamp();
  const visitor = sha(`${clientIp(req)}|${String(req.headers["user-agent"] || "").slice(0, 120)}|${day}`).slice(0, 24);
  await sql(
    "insert into page_hits (day, path, views) values ($1, $2, 1) on conflict (day, path) do update set views = views + 1",
    [day, visitPath(path)],
  );
  await sql("insert into visitors (day, visitor) values ($1, $2) on conflict (day, visitor) do nothing", [day, visitor]);
}

function recentDays(count) {
  const days = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) days.push(dayStamp(new Date(Date.now() - offset * DAY)));
  return days;
}

async function countOf(text, params = []) {
  return Number((await sql(text, params))[0]?.count || 0);
}

async function adminStats() {
  const days = recentDays(14);
  const today = days[days.length - 1];
  const weekStart = days[days.length - 7];
  const active = await countOf("select count(*) as count from vpn_keys where demo = 0 and enabled = 1 and expires_at > lot_now()");
  const expired = await countOf("select count(*) as count from vpn_keys where demo = 0 and expires_at <= lot_now()");
  const disabled = await countOf("select count(*) as count from vpn_keys where demo = 0 and enabled = 0");
  const users = await countOf("select count(*) as count from users");
  const usersToday = await countOf("select count(*) as count from users where created_at >= $1", [today]);
  const usersWeek = await countOf("select count(*) as count from users where created_at >= $1", [weekStart]);
  const pending = await countOf("select count(*) as count from orders where status = 'pending'");
  const paidToday = await countOf("select count(*) as count from orders where status = 'paid' and paid_at >= $1", [today]);
  const paidWeek = await countOf("select count(*) as count from orders where status = 'paid' and paid_at >= $1", [weekStart]);
  const revenueToday = await countOf("select coalesce(sum(amount_rub), 0) as count from orders where status = 'paid' and paid_at >= $1", [today]);
  const revenueWeek = await countOf("select coalesce(sum(amount_rub), 0) as count from orders where status = 'paid' and paid_at >= $1", [weekStart]);
  const loginsToday = await countOf("select count(*) as count from sessions where created_at >= $1", [today]);
  const settings = existsSync(settingsFile) ? loadSettings() : emptySettings();
  const counts = await panelCounts();
  const unassigned = counts.get("") || 0;
  const panels = settings.panels.slice().sort((a, b) => a.sort - b.sort).map((panel, index) => ({
    title: panel.title,
    used: (counts.get(panel.id) || 0) + (index === 0 ? unassigned : 0),
    max: panel.maxClients,
    enabled: panel.enabled,
  }));
  const hitRows = await sql("select day, sum(views) as views from page_hits where day >= $1 group by day", [days[0]]);
  const uniqueRows = await sql("select day, count(*) as count from visitors where day >= $1 group by day", [days[0]]);
  const hits = new Map(hitRows.map((row) => [row.day, Number(row.views)]));
  const uniques = new Map(uniqueRows.map((row) => [row.day, Number(row.count)]));
  const userDayRows = await sql("select substr(created_at, 1, 10) as day, count(*) as count from users where created_at >= $1 group by day", [days[0]]);
  const paidDayRows = await sql("select substr(paid_at, 1, 10) as day, count(*) as count from orders where status = 'paid' and paid_at >= $1 group by day", [days[0]]);
  const userDays = new Map(userDayRows.map((row) => [row.day, Number(row.count)]));
  const paidDays = new Map(paidDayRows.map((row) => [row.day, Number(row.count)]));
  const pages = await sql("select path, sum(views) as views from page_hits where day >= $1 group by path order by views desc limit 8", [weekStart]);
  const joinedUsers = await sql("select email, created_at as at from users order by created_at desc limit 6");
  const joinedOrders = await sql(
    "select users.email, orders.status, orders.amount_rub, orders.kind, coalesce(orders.paid_at, orders.created_at) as at from orders join users on users.id = orders.user_id order by at desc limit 6",
  );
  const joinedLogins = await sql(
    "select users.email, sessions.created_at as at from sessions join users on users.id = sessions.user_id order by sessions.created_at desc limit 6",
  );
  const activity = [
    ...joinedUsers.map((row) => ({ at: row.at, text: `Новый пользователь ${row.email}` })),
    ...joinedOrders.map((row) => ({ at: row.at, text: `${row.status === "paid" ? "Оплачен" : "Открыт"} счёт ${row.email}, ${row.amount_rub} ₽` })),
    ...joinedLogins.map((row) => ({ at: row.at, text: `Вход ${row.email}` })),
  ].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 10);
  return {
    keys: { active, expired, disabled },
    users: { total: users, today: usersToday, week: usersWeek },
    orders: { pending, paidToday, paidWeek, revenueToday, revenueWeek },
    loginsToday,
    panels,
    visits: {
      today: hits.get(today) || 0,
      week: days.slice(-7).reduce((sum, day) => sum + (hits.get(day) || 0), 0),
      uniqueToday: uniques.get(today) || 0,
      uniqueWeek: days.slice(-7).reduce((sum, day) => sum + (uniques.get(day) || 0), 0),
      days: days.map((day) => ({ day, views: hits.get(day) || 0, unique: uniques.get(day) || 0, users: userDays.get(day) || 0, paid: paidDays.get(day) || 0 })),
      pages: pages.map((row) => ({ path: row.path, views: Number(row.views) })),
    },
    activity,
  };
}

function sendPage(req, res) {
  const path = new URL(req.url || "/", "http://localhost").pathname;
  if (path !== "/favicon.ico" && !/\.[a-z0-9]{2,5}$/i.test(path)) recordVisit(req, path).catch(() => {});
  send(res, 200, readFileSync(join(root, "page.html")), { "content-type": "text/html; charset=utf-8" });
}

function send(res, status, body, headers = {}) {
  const all = {
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cache-control": "no-store",
    ...headers,
  };
  res.writeHead(status, all);
  res.end(body);
}

function json(res, data, status = 200, headers = {}) {
  send(res, status, JSON.stringify(data), { "content-type": "application/json; charset=utf-8", ...headers });
}

async function handle(req, res) {
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname;
  if (req.method === "HEAD") req.method = "GET";
  if (req.method === "GET" && (path === "/favicon.png" || path === "/favicon.ico" || path === "/favicon.svg")) {
    send(res, 200, readFileSync(join(root, "favicon.png")), { "content-type": "image/png" });
    return;
  }
  if (req.method === "POST" && path === "/api/platega/callback") {
    if (!plategaConfigured()) return send(res, 404, "shop is not configured", { "content-type": "text/plain; charset=utf-8" });
    if (!headerEquals(req.headers["x-merchantid"], paymentConfig().merchantId) || !headerEquals(req.headers["x-secret"], paymentConfig().secret)) {
      return send(res, 401, "unauthorized", { "content-type": "text/plain; charset=utf-8" });
    }
    let body = {};
    try { body = JSON.parse((await readBody(req, 20000)) || "{}"); } catch { return send(res, 400, "bad json", { "content-type": "text/plain; charset=utf-8" }); }
    if (body.status !== "CONFIRMED") return send(res, 200, "ignored", { "content-type": "text/plain; charset=utf-8" });
    if (body.currency && body.currency !== "RUB") return send(res, 200, "bad currency", { "content-type": "text/plain; charset=utf-8" });
    const order = await getOrderById(String(body.payload || ""));
    if (!order || order.demo) return send(res, 200, "order not found", { "content-type": "text/plain; charset=utf-8" });
    if (!amountsMatch(body.amount, order.amount_rub)) return send(res, 200, "bad sum", { "content-type": "text/plain; charset=utf-8" });
    if (body.id) await sql("update orders set platega_id = $2 where id = $1 and (platega_id is null or platega_id = '')", [order.id, String(body.id).slice(0, 80)]);
    if (order.status === "paid") return send(res, 200, "ok", { "content-type": "text/plain; charset=utf-8" });
    const result = await fulfillPaid(order.inv_id);
    if (result !== "ok") return send(res, 500, "temporary error", { "content-type": "text/plain; charset=utf-8" });
    return send(res, 200, "ok", { "content-type": "text/plain; charset=utf-8" });
  }
  if (req.method === "GET" && path === "/auth/verify") {
    const result = await verifyMagic(url.searchParams.get("token") ?? "");
    if (!result) {
      res.writeHead(303, { location: "/login?error=link" });
      res.end();
      return;
    }
    res.writeHead(303, { location: result.nextPath, "set-cookie": cookieHeader(req, result.sessionToken) });
    res.end();
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD" && originBlocked(req)) return json(res, { error: "Запрос отклонён" }, 403);

  if (req.method === "POST" && path === "/api/auth/request") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const result = await requestLogin({ emailRaw: body.email, next: body.next, ip: clientIp(req) });
    if (result.error) return json(res, { error: result.error }, result.status);
    return json(res, { ok: true, email: result.email });
  }
  if (req.method === "POST" && path === "/api/auth/verify") {
    const body = JSON.parse((await readBody(req)) || "{}");
    const result = await verifyCode(body.email, body.code);
    if (!result) return json(res, { error: "Код не подошёл или устарел" }, 401);
    return json(res, { ok: true, next: result.nextPath }, 200, { "set-cookie": cookieHeader(req, result.sessionToken) });
  }
  if (req.method === "POST" && path === "/api/auth/logout") {
    await destroySession(req);
    res.writeHead(303, { location: "/", "set-cookie": clearCookie() });
    res.end();
    return;
  }

  const user = await currentUser(req);
  if (req.method === "GET" && path === "/api/me") return json(res, { email: user?.email || "", admin: isAdmin(user) });
  if (req.method === "GET" && path === "/api/shop") return json(res, { live: liveCheckout(), notice: shopNotice(), build: "sync-mail" });
  if (req.method === "GET" && path === "/api/plans") return json(res, { plans: (await listPlans()).map(planJson) });
  if (req.method === "GET" && path === "/api/cabinet") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    const pending = await listPendingOrders(user.id);
    return json(res, {
      plans: (await listPlans()).map(planJson),
      keys: (await listKeys(user.id)).map(keyJson),
      pending: pending.map((order) => ({ invId: order.inv_id, amountRub: order.amount_rub, planTitle: order.plan_title, lastError: order.last_error || "" })),
    });
  }
  if (req.method === "GET" && path === "/api/admin/stats") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    return json(res, await adminStats());
  }
  if (req.method === "GET" && path === "/api/admin") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const orders = await listRecentOrders();
    const settings = await adminSettingsView();
    return json(res, {
      plans: (await listPlansAll()).map(planJson),
      payment: settings.payment,
      mail: settings.mail,
      panels: settings.panels,
      orders: orders.map((order) => ({
        invId: order.inv_id,
        email: order.email,
        planTitle: order.plan_title,
        amountRub: order.amount_rub,
        status: order.status,
        demo: order.demo,
        lastError: order.last_error || "",
      })),
    });
  }
  if (req.method === "GET" && path === "/pay/success" && !url.searchParams.get("order") && url.searchParams.get("InvId") && user) {
    const byInv = await getOrderByInv(url.searchParams.get("InvId"));
    if (byInv && byInv.user_id === user.id) {
      res.writeHead(303, { location: `/pay/success?order=${byInv.id}` });
      res.end();
      return;
    }
  }

  if (req.method === "GET" && path === "/api/admin/backup") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const file = await createBackup();
    const day = new Date().toISOString().slice(0, 10);
    return send(res, 200, file, {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="lotweb-${day}.db"`,
    });
  }
  if (req.method === "POST" && path === "/api/admin/restore") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const bytes = await readBodyBuffer(req, backupLimit);
    const restored = await restoreBackup(bytes);
    if (restored.error) return json(res, { error: restored.error }, restored.status);
    await keepAdminSession(req, user);
    return json(res, { ok: true, users: restored.users, keys: restored.keys, orders: restored.orders, plans: restored.plans });
  }
  if (req.method === "POST" && path === "/api/admin/orders/clear") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    return json(res, await clearOrders());
  }
  if (req.method === "POST" && path === "/api/admin/reissue") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const body = JSON.parse((await readBody(req)) || "{}");
    const issued = await reissue(body.invId);
    if (issued.error) return json(res, { error: issued.error }, issued.status);
    return json(res, { ok: true });
  }
  if (req.method === "POST" && path === "/api/admin/keys") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const body = JSON.parse((await readBody(req)) || "{}");
    const added = await importExistingKey({ emailRaw: body.email, access: body.access });
    if (added.error) return json(res, { error: added.error }, added.status);
    return json(res, { ok: true, email: added.email, expires: added.expires, updated: added.updated, active: added.active });
  }
  if (req.method === "POST" && path === "/api/admin/plans") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const body = JSON.parse((await readBody(req)) || "{}");
    const saved = await savePlan(body);
    if (saved.error) return json(res, { error: saved.error }, saved.status);
    return json(res, { ok: true });
  }
  if (req.method === "POST" && path === "/api/admin/payment") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const body = JSON.parse((await readBody(req, 20000)) || "{}");
    const saved = savePayment(body);
    if (saved.error) return json(res, { error: saved.error }, saved.status);
    return json(res, { ok: true });
  }
  if (req.method === "POST" && path === "/api/admin/mail") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const body = JSON.parse((await readBody(req)) || "{}");
    const saved = saveMailDomain(body);
    if (saved.error) return json(res, { error: saved.error }, saved.status);
    return json(res, { ok: true, domain: saved.domain });
  }
  if (req.method === "POST" && path === "/api/admin/mail-test") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const from = loginFrom();
    try {
      await sendPhpMail({
        to: user.email,
        subject: "Проверка почты LotVPN",
        text: `Это пробное письмо. Коды для входа уходят с адреса ${from}.`,
        from,
      });
    } catch (error) {
      console.error("test mail failed");
      return json(res, { error: mailErrorText(error) }, 502);
    }
    return json(res, { ok: true, from });
  }
  if (req.method === "POST" && path === "/api/admin/panels") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const body = JSON.parse((await readBody(req, 40000)) || "{}");
    const saved = savePanel(body);
    if (saved.error) return json(res, { error: saved.error }, saved.status);
    return json(res, { ok: true });
  }
  if (req.method === "POST" && path === "/api/admin/panels/delete") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const body = JSON.parse((await readBody(req)) || "{}");
    const removed = deletePanel(String(body.id || ""));
    if (removed.error) return json(res, { error: removed.error }, removed.status);
    return json(res, { ok: true });
  }
  if (req.method === "POST" && path === "/api/admin/panels/test") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!isAdmin(user)) return json(res, { error: "Нет доступа" }, 403);
    const body = JSON.parse((await readBody(req, 40000)) || "{}");
    const checked = await testPanel(body);
    if (checked.error) return json(res, { error: checked.error }, checked.status);
    return json(res, { ok: true, message: checked.message });
  }
  if (req.method === "POST" && path === "/api/orders") {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    const body = JSON.parse((await readBody(req)) || "{}");
    const kind = body.kind === "renew" ? "renew" : body.kind === "new" ? "new" : "";
    if (!kind) return json(res, { error: "Выберите новый ключ или продление" }, 400);
    const created = await createOrder({ userId: user.id, planId: String(body.planId || ""), kind, keyId: typeof body.keyId === "string" ? body.keyId : "" });
    if (created.error) return json(res, { error: created.error }, created.status);
    return json(res, { id: created.id, demo: created.demo });
  }
  const payStart = path.match(/^\/api\/orders\/([a-f0-9]{32})\/pay$/);
  if (req.method === "POST" && payStart) {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    if (!liveCheckout()) return json(res, { error: "Platega ещё не подключена" }, 404);
    const found = await getOrderForUser(payStart[1], user.id);
    if (!found) return json(res, { error: "Счёт не найден" }, 404);
    if (found.order.demo || found.order.status !== "pending") return json(res, { error: "Этот счёт уже нельзя оплатить" }, 400);
    const started = await startPlatega(found.order, user, requestOrigin(req));
    if (started.error) return json(res, { error: started.error }, started.status);
    return json(res, { redirect: started.redirect });
  }
  const demoPay = path.match(/^\/api\/orders\/([a-f0-9]{32})\/demo-pay$/);
  if (req.method === "POST" && demoPay) {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    const result = await fulfillDemo(demoPay[1], user.id);
    if (result.error) return json(res, { error: result.error }, result.status);
    return json(res, { ok: true });
  }
  const orderPath = path.match(/^\/api\/orders\/([a-f0-9]{32})$/);
  if (req.method === "GET" && orderPath) {
    if (!user) return json(res, { error: "Войдите по почте" }, 401);
    const found = await getOrderForUser(orderPath[1], user.id);
    if (!found) return json(res, { error: "Счёт не найден" }, 404);
    return json(res, orderJson(found.order, found.key));
  }
  const qr = path.match(/^\/api\/keys\/([a-f0-9]{32})\/qr$/);
  if (req.method === "GET" && qr) {
    if (!user) return send(res, 401, "unauthorized", { "content-type": "text/plain" });
    const rows = await sql("select subscription_url from vpn_keys where id = $1 and user_id = $2", [qr[1], user.id]);
    const stored = rows[0]?.subscription_url || "";
    const id = stored.split("?")[0].split("/").filter(Boolean).pop() || "";
    const link = subscriptionLink(await subscriptionRoot().catch(() => ""), id) || safeHttp(stored);
    if (!link) return send(res, 404, "not found", { "content-type": "text/plain" });
    const png = await QRCode.toBuffer(link, { width: 280, margin: 1, color: { dark: "#14352c", light: "#fffaf1" } });
    send(res, 200, png, { "content-type": "image/png" });
    return;
  }
  if (req.method === "GET" && !path.startsWith("/api/")) return sendPage(req, res);
  send(res, 404, "not found", { "content-type": "text/plain; charset=utf-8" });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (error?.status === 413) return json(res, { error: "Слишком большой запрос" }, 413);
    console.error(error instanceof Error ? error.message : "request failed");
    if (!res.headersSent) send(res, 500, "Ошибка сервера", { "content-type": "text/plain; charset=utf-8" });
  });
});

openSqlite();
await importPostgres();
await ensureCatalog(sql);
server.listen(PORT, BIND);
startReminders();
