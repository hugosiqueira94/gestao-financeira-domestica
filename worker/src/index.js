/* Gestão Financeira Doméstica v2 — API (Cloudflare Worker + D1)
   JS puro, sem dependências. Usuários só com apelido + senha (sem dados
   pessoais), apelido único global, dados isolados por usuário no banco. */

const ALLOWED_ORIGINS = [
  "https://hugosiqueira94.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
];

const PBKDF2_ITERATIONS = 100_000; // limite de CPU do Workers Free
const SESSION_DAYS = 30;
const MAX_LOGIN_FAILURES = 10;
const LOGIN_LOCK_MINUTES = 15;

const DEFAULT_CATEGORIES = [
  { slug: "moradia",       name: "Moradia",             color: "#f97316", goal: 25, kind: "saida" },
  { slug: "transporte",    name: "Transporte",          color: "#0ea5e9", goal: 10, kind: "saida" },
  { slug: "alimentacao",   name: "Alimentação",         color: "#22c55e", goal: 15, kind: "saida" },
  { slug: "contas-fixas",  name: "Contas Fixas",        color: "#eab308", goal: 15, kind: "saida" },
  { slug: "lazer",         name: "Lazer",               color: "#ec4899", goal: 10, kind: "saida" },
  { slug: "saude",         name: "Saúde",               color: "#14b8a6", goal: 5,  kind: "saida" },
  { slug: "salario",       name: "Salário/Renda Extra", color: "#16a34a", goal: 0,  kind: "receita" },
  { slug: "investimentos", name: "Investimentos",       color: "#7c3aed", goal: 15, kind: "saida" },
  { slug: "outros",        name: "Outros",              color: "#94a3b8", goal: 5,  kind: "saida" },
];

const PALETTE = ["#f97316", "#0ea5e9", "#22c55e", "#eab308", "#ec4899", "#14b8a6",
                 "#7c3aed", "#ef4444", "#6366f1", "#84cc16", "#f59e0b", "#06b6d4"];

/* ---------------- utilidades ---------------- */

function normalizeUsername(username) {
  return String(username == null ? "" : username)
    .trim().replace(/\s+/g, " ")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function cleanUsername(username) {
  return String(username == null ? "" : username).trim().replace(/\s+/g, " ");
}

function validateUsername(username) {
  const value = cleanUsername(username);
  if (!value) return { ok: false, error: "Informe um apelido." };
  if (value.length < 2) return { ok: false, error: "O apelido deve ter pelo menos 2 caracteres." };
  if (value.length > 30) return { ok: false, error: "O apelido deve ter no máximo 30 caracteres." };
  return { ok: true, value, norm: normalizeUsername(value) };
}

function validatePassword(password) {
  const value = String(password == null ? "" : password);
  if (value.length < 6) return { ok: false, error: "A senha deve ter pelo menos 6 caracteres." };
  if (value.length > 128) return { ok: false, error: "A senha é longa demais (máximo 128 caracteres)." };
  return { ok: true, value };
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function randomHex(byteCount) {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}
function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : randomHex(16);
}
function nowIso() { return new Date().toISOString(); }

/** PBKDF2-SHA256 via WebCrypto. Retorna hash hex (32 bytes). */
async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(String(password)), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: hexToBytes(saltHex), iterations: PBKDF2_ITERATIONS },
    key, 256);
  return bytesToHex(new Uint8Array(bits));
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return bytesToHex(new Uint8Array(buf));
}

/** Comparação em tempo (quase) constante para hashes hex de mesmo tamanho. */
function safeEqual(a, b) {
  const sa = String(a), sb = String(b);
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

/* ---------------- respostas / CORS ---------------- */

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function json(request, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(request) },
  });
}
function fail(request, status, message) {
  return json(request, status, { error: message });
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return null;
  }
}

/* ---------------- sessão / autenticação ---------------- */

async function createSession(db, userId) {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await db.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)"
  ).bind(tokenHash, userId, expires, nowIso()).run();
  return token;
}

/** Retorna { user, tokenHash } ou null. */
async function authenticate(request, db) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const tokenHash = await sha256Hex(match[1].trim());
  const row = await db.prepare(
    `SELECT u.id, u.username, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`
  ).bind(tokenHash).first();
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    return null;
  }
  return { user: { id: row.id, username: row.username }, tokenHash };
}

async function verifyUserPassword(db, userId, password) {
  const row = await db.prepare(
    "SELECT password_hash, salt FROM users WHERE id = ?"
  ).bind(userId).first();
  if (!row) return false;
  const hash = await hashPassword(password, row.salt);
  return safeEqual(hash, row.password_hash);
}

function isUniqueViolation(err) {
  return /UNIQUE constraint failed/i.test(String(err && err.message || err));
}

/* ---------------- seed (categorias + exemplos) ---------------- */

function exampleRows(year, month, categoryIdBySlug) {
  const d = (day) =>
    `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const raw = [
    ["receita",      "Salário",                 850000, "salario",       5],
    ["receita",      "Renda extra (freelance)", 120000, "salario",       18],
    ["despesa",      "Aluguel",                 220000, "moradia",       5],
    ["despesa",      "Condomínio",               45000, "moradia",       10],
    ["despesa",      "Supermercado",             98050, "alimentacao",   8],
    ["despesa",      "Feira e padaria",          32000, "alimentacao",   15],
    ["despesa",      "Combustível",              40000, "transporte",    12],
    ["despesa",      "Aplicativo de transporte", 15075, "transporte",    20],
    ["despesa",      "Energia elétrica",         28000, "contas-fixas",  14],
    ["despesa",      "Internet e celular",       19990, "contas-fixas",  14],
    ["despesa",      "Plano de saúde",           52000, "saude",         10],
    ["despesa",      "Cinema e jantar fora",     35000, "lazer",         21],
    ["investimento", "Tesouro Selic",           100000, "investimentos", 6],
    ["investimento", "Fundo de emergência",      50000, "investimentos", 6],
  ];
  return raw.map(([type, description, cents, slug, day]) => ({
    type, description, amount_cents: cents,
    category_id: categoryIdBySlug[slug], date: d(day),
  }));
}

async function seedUserData(db, userId, withExamples, year, month) {
  const ts = nowIso();
  const categoryIdBySlug = {};
  const stmts = DEFAULT_CATEGORIES.map((cat) => {
    const id = newId();
    categoryIdBySlug[cat.slug] = id;
    return db.prepare(
      `INSERT INTO categories (id, user_id, name, slug, kind, color, goal_percent, is_default, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
    ).bind(id, userId, cat.name, cat.slug, cat.kind, cat.color, cat.goal, ts);
  });
  if (withExamples) {
    for (const e of exampleRows(year, month, categoryIdBySlug)) {
      stmts.push(db.prepare(
        `INSERT INTO entries (id, user_id, type, description, amount_cents, category_id, date, is_example, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
      ).bind(newId(), userId, e.type, e.description, e.amount_cents, e.category_id, e.date, ts));
    }
  }
  await db.batch(stmts);
  return categoryIdBySlug;
}

/* ---------------- handlers: conta ---------------- */

async function handleRegister(request, db) {
  const body = await readJson(request);
  if (!body) return fail(request, 400, "Dados inválidos.");
  const username = validateUsername(body.username);
  if (!username.ok) return fail(request, 400, username.error);
  const password = validatePassword(body.password);
  if (!password.ok) return fail(request, 400, password.error);

  const now = new Date();
  const year = Number.isInteger(body.year) ? body.year : now.getFullYear();
  const month = Number.isInteger(body.month) && body.month >= 0 && body.month <= 11
    ? body.month : now.getMonth();

  const userId = newId();
  const salt = randomHex(16);
  const passwordHash = await hashPassword(password.value, salt);
  try {
    await db.prepare(
      `INSERT INTO users (id, username, username_norm, password_hash, salt, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(userId, username.value, username.norm, passwordHash, salt, nowIso()).run();
  } catch (err) {
    if (isUniqueViolation(err)) return fail(request, 409, "Esse apelido já está em uso. Escolha outro.");
    throw err;
  }
  await seedUserData(db, userId, body.withExamples !== false, year, month);
  const token = await createSession(db, userId);
  return json(request, 201, { token, user: { id: userId, username: username.value } });
}

async function handleLogin(request, db) {
  const body = await readJson(request);
  if (!body) return fail(request, 400, "Dados inválidos.");
  const norm = normalizeUsername(body.username);
  const password = String(body.password == null ? "" : body.password);
  if (!norm || !password) return fail(request, 400, "Informe apelido e senha.");

  const attempt = await db.prepare(
    "SELECT failures, locked_until FROM login_attempts WHERE username_norm = ?"
  ).bind(norm).first();
  if (attempt && attempt.locked_until &&
      new Date(attempt.locked_until).getTime() > Date.now()) {
    return fail(request, 429,
      "Muitas tentativas de login. Aguarde alguns minutos e tente de novo.");
  }

  const user = await db.prepare(
    "SELECT id, username, password_hash, salt FROM users WHERE username_norm = ?"
  ).bind(norm).first();

  // Hash mesmo sem usuário, para não vazar quais apelidos existem pelo tempo de resposta.
  const hash = await hashPassword(password, user ? user.salt : "0".repeat(32));
  const ok = !!user && safeEqual(hash, user.password_hash);

  if (!ok) {
    const failures = (attempt ? attempt.failures : 0) + 1;
    const lockedUntil = failures >= MAX_LOGIN_FAILURES
      ? new Date(Date.now() + LOGIN_LOCK_MINUTES * 60 * 1000).toISOString()
      : null;
    await db.prepare(
      `INSERT INTO login_attempts (username_norm, failures, locked_until, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(username_norm) DO UPDATE SET
         failures = excluded.failures,
         locked_until = excluded.locked_until,
         updated_at = excluded.updated_at`
    ).bind(norm, lockedUntil ? 0 : failures, lockedUntil, nowIso()).run();
    return fail(request, 401, "Apelido ou senha incorretos.");
  }

  await db.prepare("DELETE FROM login_attempts WHERE username_norm = ?").bind(norm).run();
  const token = await createSession(db, user.id);
  return json(request, 200, { token, user: { id: user.id, username: user.username } });
}

async function handleLogout(request, db, auth) {
  await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(auth.tokenHash).run();
  return json(request, 200, { ok: true });
}

async function handleRename(request, db, auth) {
  const body = await readJson(request);
  if (!body) return fail(request, 400, "Dados inválidos.");
  const username = validateUsername(body.username);
  if (!username.ok) return fail(request, 400, username.error);
  if (!(await verifyUserPassword(db, auth.user.id, body.password || ""))) {
    return fail(request, 401, "Senha atual incorreta.");
  }
  try {
    await db.prepare(
      "UPDATE users SET username = ?, username_norm = ? WHERE id = ?"
    ).bind(username.value, username.norm, auth.user.id).run();
  } catch (err) {
    if (isUniqueViolation(err)) return fail(request, 409, "Esse apelido já está em uso. Escolha outro.");
    throw err;
  }
  return json(request, 200, { user: { id: auth.user.id, username: username.value } });
}

async function handleChangePassword(request, db, auth) {
  const body = await readJson(request);
  if (!body) return fail(request, 400, "Dados inválidos.");
  const password = validatePassword(body.newPassword);
  if (!password.ok) return fail(request, 400, password.error);
  if (!(await verifyUserPassword(db, auth.user.id, body.currentPassword || ""))) {
    return fail(request, 401, "Senha atual incorreta.");
  }
  const salt = randomHex(16);
  const passwordHash = await hashPassword(password.value, salt);
  await db.batch([
    db.prepare("UPDATE users SET password_hash = ?, salt = ? WHERE id = ?")
      .bind(passwordHash, salt, auth.user.id),
    // Derruba as outras sessões, mantém a atual.
    db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?")
      .bind(auth.user.id, auth.tokenHash),
  ]);
  return json(request, 200, { ok: true });
}

async function handleDeleteAccount(request, db, auth) {
  const body = await readJson(request);
  if (!body) return fail(request, 400, "Dados inválidos.");
  if (!(await verifyUserPassword(db, auth.user.id, body.password || ""))) {
    return fail(request, 401, "Senha atual incorreta.");
  }
  // ON DELETE CASCADE apaga sessões, categorias e lançamentos.
  await db.prepare("DELETE FROM users WHERE id = ?").bind(auth.user.id).run();
  return json(request, 200, { ok: true });
}

/* ---------------- handlers: dados ---------------- */

function publicCategory(row) {
  return {
    id: row.id, name: row.name, slug: row.slug, color: row.color,
    goalPercent: row.goal_percent, isDefault: !!row.is_default,
  };
}
function publicEntry(row) {
  return {
    id: row.id, type: row.type, description: row.description,
    amountCents: row.amount_cents, categoryId: row.category_id,
    date: row.date, example: !!row.is_example,
  };
}

async function handleGetData(request, db, auth, url) {
  const yearParam = Number(url.searchParams.get("year"));
  const year = Number.isInteger(yearParam) && yearParam >= 2000 && yearParam <= 2100
    ? yearParam : new Date().getFullYear();
  const categories = await db.prepare(
    "SELECT * FROM categories WHERE user_id = ? ORDER BY created_at, name"
  ).bind(auth.user.id).all();
  const entries = await db.prepare(
    `SELECT * FROM entries
      WHERE user_id = ? AND date >= ? AND date <= ?
      ORDER BY date, created_at`
  ).bind(auth.user.id, `${year}-01-01`, `${year}-12-31`).all();
  return json(request, 200, {
    user: auth.user,
    year,
    categories: (categories.results || []).map(publicCategory),
    entries: (entries.results || []).map(publicEntry),
  });
}

async function findOwnCategory(db, userId, categoryId) {
  return db.prepare("SELECT * FROM categories WHERE id = ? AND user_id = ?")
    .bind(categoryId, userId).first();
}

async function handleCreateCategory(request, db, auth) {
  const body = await readJson(request);
  if (!body) return fail(request, 400, "Dados inválidos.");
  const name = String(body.name || "").trim().replace(/\s+/g, " ");
  if (!name) return fail(request, 400, "Informe o nome da categoria.");
  if (name.length > 40) return fail(request, 400, "O nome da categoria deve ter no máximo 40 caracteres.");

  const existing = await db.prepare(
    "SELECT name FROM categories WHERE user_id = ?"
  ).bind(auth.user.id).all();
  const duplicate = (existing.results || []).some(
    (c) => normalizeUsername(c.name) === normalizeUsername(name));
  if (duplicate) return fail(request, 409, "Já existe uma categoria com esse nome.");

  const count = (existing.results || []).length;
  const id = newId();
  await db.prepare(
    `INSERT INTO categories (id, user_id, name, slug, kind, color, goal_percent, is_default, created_at)
     VALUES (?, ?, ?, NULL, 'geral', ?, 0, 0, ?)`
  ).bind(id, auth.user.id, name, PALETTE[count % PALETTE.length], nowIso()).run();
  const row = await findOwnCategory(db, auth.user.id, id);
  return json(request, 201, { category: publicCategory(row) });
}

async function handleUpdateCategory(request, db, auth, categoryId) {
  const category = await findOwnCategory(db, auth.user.id, categoryId);
  if (!category) return fail(request, 404, "Categoria não encontrada.");
  const body = await readJson(request);
  if (!body) return fail(request, 400, "Dados inválidos.");

  let name = category.name;
  let goal = category.goal_percent;
  if (body.name != null) {
    name = String(body.name).trim().replace(/\s+/g, " ");
    if (!name) return fail(request, 400, "Informe o nome da categoria.");
    if (name.length > 40) return fail(request, 400, "O nome da categoria deve ter no máximo 40 caracteres.");
    const existing = await db.prepare(
      "SELECT id, name FROM categories WHERE user_id = ?"
    ).bind(auth.user.id).all();
    const duplicate = (existing.results || []).some(
      (c) => c.id !== categoryId && normalizeUsername(c.name) === normalizeUsername(name));
    if (duplicate) return fail(request, 409, "Já existe uma categoria com esse nome.");
  }
  if (body.goalPercent != null) {
    goal = Number(body.goalPercent);
    if (!Number.isFinite(goal) || goal < 0 || goal > 100) {
      return fail(request, 400, "A meta deve ser um percentual entre 0 e 100.");
    }
    goal = Math.round(goal * 100) / 100;
  }
  await db.prepare(
    "UPDATE categories SET name = ?, goal_percent = ? WHERE id = ? AND user_id = ?"
  ).bind(name, goal, categoryId, auth.user.id).run();
  const row = await findOwnCategory(db, auth.user.id, categoryId);
  return json(request, 200, { category: publicCategory(row) });
}

async function handleDeleteCategory(request, db, auth, categoryId) {
  const category = await findOwnCategory(db, auth.user.id, categoryId);
  if (!category) return fail(request, 404, "Categoria não encontrada.");
  if (category.slug === "outros") {
    return fail(request, 400, 'A categoria "Outros" não pode ser excluída.');
  }
  const outros = await db.prepare(
    "SELECT id FROM categories WHERE user_id = ? AND slug = 'outros'"
  ).bind(auth.user.id).first();
  if (!outros) return fail(request, 500, "Categoria \"Outros\" não encontrada para realocar os lançamentos.");
  await db.batch([
    db.prepare("UPDATE entries SET category_id = ? WHERE user_id = ? AND category_id = ?")
      .bind(outros.id, auth.user.id, categoryId),
    db.prepare("DELETE FROM categories WHERE id = ? AND user_id = ?")
      .bind(categoryId, auth.user.id),
  ]);
  return json(request, 200, { ok: true, movedToCategoryId: outros.id });
}

function validateEntryBody(body) {
  const type = String(body.type || "");
  if (!["receita", "despesa", "investimento"].includes(type)) {
    return { ok: false, error: "Tipo de lançamento inválido." };
  }
  const description = String(body.description || "").trim();
  if (!description) return { ok: false, error: "Informe a descrição do lançamento." };
  if (description.length > 120) return { ok: false, error: "A descrição deve ter no máximo 120 caracteres." };
  const amountCents = Number(body.amountCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > 999_999_999) {
    return { ok: false, error: "Informe um valor maior que zero." };
  }
  const date = String(body.date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + "T12:00:00Z"))) {
    return { ok: false, error: "Informe uma data válida." };
  }
  const categoryId = String(body.categoryId || "");
  if (!categoryId) return { ok: false, error: "Selecione uma categoria." };
  return { ok: true, value: { type, description, amountCents, date, categoryId } };
}

async function handleCreateEntry(request, db, auth) {
  const body = await readJson(request);
  if (!body) return fail(request, 400, "Dados inválidos.");
  const check = validateEntryBody(body);
  if (!check.ok) return fail(request, 400, check.error);
  const category = await findOwnCategory(db, auth.user.id, check.value.categoryId);
  if (!category) return fail(request, 404, "Categoria não encontrada.");

  const id = newId();
  await db.prepare(
    `INSERT INTO entries (id, user_id, type, description, amount_cents, category_id, date, is_example, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`
  ).bind(id, auth.user.id, check.value.type, check.value.description,
         check.value.amountCents, check.value.categoryId, check.value.date, nowIso()).run();
  const row = await db.prepare("SELECT * FROM entries WHERE id = ? AND user_id = ?")
    .bind(id, auth.user.id).first();
  return json(request, 201, { entry: publicEntry(row) });
}

async function handleUpdateEntry(request, db, auth, entryId) {
  const existing = await db.prepare(
    "SELECT * FROM entries WHERE id = ? AND user_id = ?"
  ).bind(entryId, auth.user.id).first();
  if (!existing) return fail(request, 404, "Lançamento não encontrado.");
  const body = await readJson(request);
  if (!body) return fail(request, 400, "Dados inválidos.");
  const check = validateEntryBody(body);
  if (!check.ok) return fail(request, 400, check.error);
  const category = await findOwnCategory(db, auth.user.id, check.value.categoryId);
  if (!category) return fail(request, 404, "Categoria não encontrada.");

  await db.prepare(
    `UPDATE entries SET type = ?, description = ?, amount_cents = ?,
       category_id = ?, date = ?, is_example = 0
     WHERE id = ? AND user_id = ?`
  ).bind(check.value.type, check.value.description, check.value.amountCents,
         check.value.categoryId, check.value.date, entryId, auth.user.id).run();
  const row = await db.prepare("SELECT * FROM entries WHERE id = ? AND user_id = ?")
    .bind(entryId, auth.user.id).first();
  return json(request, 200, { entry: publicEntry(row) });
}

async function handleDeleteEntry(request, db, auth, entryId) {
  const result = await db.prepare(
    "DELETE FROM entries WHERE id = ? AND user_id = ?"
  ).bind(entryId, auth.user.id).run();
  const changes = result && result.meta ? result.meta.changes : 0;
  if (!changes) return fail(request, 404, "Lançamento não encontrado.");
  return json(request, 200, { ok: true });
}

async function handleClearExamples(request, db, auth) {
  const result = await db.prepare(
    "DELETE FROM entries WHERE user_id = ? AND is_example = 1"
  ).bind(auth.user.id).run();
  return json(request, 200, { ok: true, removed: result && result.meta ? result.meta.changes : 0 });
}

async function handleReloadExamples(request, db, auth) {
  const body = await readJson(request);
  if (!body) return fail(request, 400, "Dados inválidos.");
  const now = new Date();
  const year = Number.isInteger(body.year) ? body.year : now.getFullYear();
  const month = Number.isInteger(body.month) && body.month >= 0 && body.month <= 11
    ? body.month : now.getMonth();

  const categories = await db.prepare(
    "SELECT id, slug FROM categories WHERE user_id = ? AND slug IS NOT NULL"
  ).bind(auth.user.id).all();
  const categoryIdBySlug = {};
  for (const c of categories.results || []) categoryIdBySlug[c.slug] = c.id;
  const missing = DEFAULT_CATEGORIES.some((c) => !categoryIdBySlug[c.slug]);
  if (missing) {
    return fail(request, 400,
      "Algumas categorias padrão foram excluídas; não dá para recarregar os exemplos.");
  }
  const ts = nowIso();
  const stmts = [
    db.prepare("DELETE FROM entries WHERE user_id = ? AND is_example = 1").bind(auth.user.id),
  ];
  for (const e of exampleRows(year, month, categoryIdBySlug)) {
    stmts.push(db.prepare(
      `INSERT INTO entries (id, user_id, type, description, amount_cents, category_id, date, is_example, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
    ).bind(newId(), auth.user.id, e.type, e.description, e.amount_cents, e.category_id, e.date, ts));
  }
  await db.batch(stmts);
  return json(request, 200, { ok: true });
}

/* ---------------- roteador ---------------- */

async function route(request, env) {
  const db = env.DB;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }
  if (path === "/" || path === "/api/health") {
    return json(request, 200, { ok: true, service: "gestao-financeira-api", version: 2 });
  }

  // Rotas públicas
  if (method === "POST" && path === "/api/auth/register") return handleRegister(request, db);
  if (method === "POST" && path === "/api/auth/login") return handleLogin(request, db);

  // Daqui em diante, tudo exige sessão válida.
  const auth = await authenticate(request, db);
  if (!auth) return fail(request, 401, "Sessão expirada ou inválida. Entre novamente.");

  if (method === "POST" && path === "/api/auth/logout") return handleLogout(request, db, auth);
  if (method === "GET" && path === "/api/me") return json(request, 200, { user: auth.user });
  if (method === "PATCH" && path === "/api/me") return handleRename(request, db, auth);
  if (method === "POST" && path === "/api/me/password") return handleChangePassword(request, db, auth);
  if (method === "DELETE" && path === "/api/me") return handleDeleteAccount(request, db, auth);

  if (method === "GET" && path === "/api/data") return handleGetData(request, db, auth, url);

  if (method === "POST" && path === "/api/categories") return handleCreateCategory(request, db, auth);
  const categoryMatch = path.match(/^\/api\/categories\/([^/]+)$/);
  if (categoryMatch && method === "PATCH") {
    return handleUpdateCategory(request, db, auth, decodeURIComponent(categoryMatch[1]));
  }
  if (categoryMatch && method === "DELETE") {
    return handleDeleteCategory(request, db, auth, decodeURIComponent(categoryMatch[1]));
  }

  if (method === "POST" && path === "/api/entries") return handleCreateEntry(request, db, auth);
  const entryMatch = path.match(/^\/api\/entries\/([^/]+)$/);
  if (entryMatch && method === "PATCH") {
    return handleUpdateEntry(request, db, auth, decodeURIComponent(entryMatch[1]));
  }
  if (entryMatch && method === "DELETE") {
    return handleDeleteEntry(request, db, auth, decodeURIComponent(entryMatch[1]));
  }

  if (method === "DELETE" && path === "/api/examples") return handleClearExamples(request, db, auth);
  if (method === "POST" && path === "/api/examples") return handleReloadExamples(request, db, auth);

  return fail(request, 404, "Rota não encontrada.");
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      console.error("Erro na API:", err && err.stack || err);
      return fail(request, 500, "Erro interno do servidor. Tente de novo em instantes.");
    }
  },
};
