/* Testes da API do Worker sem Cloudflare: simula o binding D1
   (prepare/bind/first/all/run/batch) sobre node:sqlite em memória.
   Rode com: node worker/test/api.test.mjs */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const worker = (await import(join(here, "..", "src", "index.js"))).default;

/* ----- fake do binding D1 ----- */
function makeD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(join(here, "..", "schema.sql"), "utf8"));

  function statement(sql, params = []) {
    return {
      bind(...args) { return statement(sql, args); },
      async first() {
        const row = sqlite.prepare(sql).get(...params);
        return row === undefined ? null : row;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...params) };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(info.changes) } };
      },
      _sql: sql, _params: params,
    };
  }
  return {
    _sqlite: sqlite,
    prepare(sql) { return statement(sql); },
    async batch(stmts) {
      sqlite.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

const db = makeD1();
const env = { DB: db };
const ORIGIN = "https://hugosiqueira94.github.io";

async function call(method, path, { body, token, origin = ORIGIN } = {}) {
  const headers = { Origin: origin };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://api.test${path}`, {
    method, headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }), env);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* 204 etc. */ }
  return { status: res.status, data, headers: res.headers };
}

let passed = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  passed++;
  console.log("  ok -", label);
}

/* ----- cadastro / apelido único ----- */
console.log("cadastro e apelido único");
let r = await call("POST", "/api/auth/register",
  { body: { username: "Hugo", password: "senha123", withExamples: true, year: 2026, month: 11 } });
ok(r.status === 201 && r.data.token && r.data.user.username === "Hugo", "cadastro ok (201 + token)");
const hugoToken = r.data.token;

r = await call("POST", "/api/auth/register", { body: { username: "hugo", password: "outra123" } });
ok(r.status === 409 && /já está em uso/.test(r.data.error), "apelido duplicado (caixa) -> 409");

r = await call("POST", "/api/auth/register", { body: { username: "Húgo", password: "outra123" } });
ok(r.status === 409, "apelido duplicado (acento) -> 409");

r = await call("POST", "/api/auth/register", { body: { username: "Alice", password: "123" } });
ok(r.status === 400, "senha curta -> 400");

r = await call("POST", "/api/auth/register",
  { body: { username: "Alice", password: "alice456", withExamples: false, year: 2026, month: 11 } });
ok(r.status === 201, "segundo usuário cadastrado");
const aliceToken = r.data.token;

/* ----- login ----- */
console.log("login");
r = await call("POST", "/api/auth/login", { body: { username: "HUGO", password: "errada1" } });
ok(r.status === 401, "login senha errada -> 401");
r = await call("POST", "/api/auth/login", { body: { username: "ninguem", password: "senha123" } });
ok(r.status === 401, "login usuário inexistente -> 401 (mesma mensagem)");
r = await call("POST", "/api/auth/login", { body: { username: "hugo", password: "senha123" } });
ok(r.status === 200 && r.data.token, "login certo (apelido sem diferenciar caixa)");
const hugoToken2 = r.data.token;

r = await call("GET", "/api/data?year=2026");
ok(r.status === 401, "sem token -> 401");
r = await call("GET", "/api/data?year=2026", { token: "token-invalido" });
ok(r.status === 401, "token inválido -> 401");

/* ----- dados iniciais / isolamento ----- */
console.log("dados e isolamento");
r = await call("GET", "/api/data?year=2026", { token: hugoToken });
ok(r.status === 200 && r.data.categories.length === 9, "Hugo: 9 categorias padrão");
ok(r.data.entries.length === 14 && r.data.entries.every((e) => e.example),
   "Hugo: 14 lançamentos de exemplo");
const hugoCats = Object.fromEntries(r.data.categories.map((c) => [c.slug, c]));
ok(hugoCats.moradia.goalPercent === 25, "meta padrão de Moradia = 25%");
const hugoEntry = r.data.entries[0];

r = await call("GET", "/api/data?year=2026", { token: aliceToken });
ok(r.data.entries.length === 0, "Alice (sem exemplos): nenhum lançamento — isolada do Hugo");
const aliceCats = Object.fromEntries(r.data.categories.map((c) => [c.slug, c]));
ok(aliceCats.moradia.id !== hugoCats.moradia.id, "categorias são registros distintos por usuário");

/* ----- CRUD lançamentos ----- */
console.log("CRUD lançamentos");
r = await call("POST", "/api/entries", { token: aliceToken, body: {
  type: "despesa", description: "Mercado", amountCents: 12345,
  categoryId: aliceCats.alimentacao.id, date: "2026-12-10" } });
ok(r.status === 201 && r.data.entry.amountCents === 12345, "Alice cria lançamento");
const aliceEntry = r.data.entry;

r = await call("PATCH", `/api/entries/${aliceEntry.id}`, { token: hugoToken, body: {
  type: "despesa", description: "Invasão", amountCents: 1,
  categoryId: hugoCats.outros.id, date: "2026-12-10" } });
ok(r.status === 404, "Hugo NÃO edita lançamento da Alice -> 404");
r = await call("DELETE", `/api/entries/${aliceEntry.id}`, { token: hugoToken });
ok(r.status === 404, "Hugo NÃO exclui lançamento da Alice -> 404");
r = await call("POST", "/api/entries", { token: hugoToken, body: {
  type: "despesa", description: "X", amountCents: 100,
  categoryId: aliceCats.outros.id, date: "2026-12-10" } });
ok(r.status === 404, "Hugo NÃO usa categoria da Alice -> 404");

r = await call("PATCH", `/api/entries/${aliceEntry.id}`, { token: aliceToken, body: {
  type: "despesa", description: "Mercado grande", amountCents: 20000,
  categoryId: aliceCats.alimentacao.id, date: "2026-12-11" } });
ok(r.status === 200 && r.data.entry.description === "Mercado grande", "Alice edita o próprio lançamento");

r = await call("POST", "/api/entries", { token: aliceToken, body: {
  type: "despesa", description: "Valor zero", amountCents: 0,
  categoryId: aliceCats.outros.id, date: "2026-12-10" } });
ok(r.status === 400, "valor zero -> 400");

/* ----- CRUD categorias / metas ----- */
console.log("CRUD categorias e metas");
r = await call("POST", "/api/categories", { token: aliceToken, body: { name: "Pets" } });
ok(r.status === 201 && r.data.category.goalPercent === 0, "Alice cria categoria Pets");
const pets = r.data.category;
r = await call("POST", "/api/categories", { token: aliceToken, body: { name: "pets" } });
ok(r.status === 409, "categoria duplicada -> 409");
r = await call("POST", "/api/categories", { token: hugoToken, body: { name: "Pets" } });
ok(r.status === 201, "Hugo pode ter categoria com mesmo nome (isolamento)");

r = await call("PATCH", `/api/categories/${pets.id}`, { token: aliceToken,
  body: { goalPercent: 7.5 } });
ok(r.status === 200 && r.data.category.goalPercent === 7.5, "editar meta % da categoria");
r = await call("PATCH", `/api/categories/${pets.id}`, { token: hugoToken,
  body: { goalPercent: 99 } });
ok(r.status === 404, "Hugo NÃO edita categoria da Alice -> 404");

r = await call("POST", "/api/entries", { token: aliceToken, body: {
  type: "despesa", description: "Ração", amountCents: 9000,
  categoryId: pets.id, date: "2026-12-12" } });
const racao = r.data.entry;
r = await call("DELETE", `/api/categories/${pets.id}`, { token: aliceToken });
ok(r.status === 200 && r.data.movedToCategoryId === aliceCats.outros.id,
   "excluir categoria realoca para Outros");
r = await call("GET", "/api/data?year=2026", { token: aliceToken });
const racaoAfter = r.data.entries.find((e) => e.id === racao.id);
ok(racaoAfter && racaoAfter.categoryId === aliceCats.outros.id,
   "lançamento foi movido para Outros");
r = await call("DELETE", `/api/categories/${aliceCats.outros.id}`, { token: aliceToken });
ok(r.status === 400, "excluir 'Outros' -> 400");

/* ----- exemplos ----- */
console.log("exemplos");
r = await call("DELETE", "/api/examples", { token: hugoToken });
ok(r.status === 200 && r.data.removed === 14, "limpar exemplos remove os 14");
r = await call("POST", "/api/examples", { token: hugoToken, body: { year: 2026, month: 11 } });
ok(r.status === 200, "recarregar exemplos");
r = await call("GET", "/api/data?year=2026", { token: hugoToken });
ok(r.data.entries.filter((e) => e.example).length === 14, "exemplos de volta (14)");

/* ----- conta: renomear / senha / excluir ----- */
console.log("conta");
r = await call("PATCH", "/api/me", { token: aliceToken,
  body: { username: "Hugo", password: "alice456" } });
ok(r.status === 409, "renomear para apelido existente -> 409");
r = await call("PATCH", "/api/me", { token: aliceToken,
  body: { username: "Alice F", password: "errada" } });
ok(r.status === 401, "renomear com senha errada -> 401");
r = await call("PATCH", "/api/me", { token: aliceToken,
  body: { username: "Alice F", password: "alice456" } });
ok(r.status === 200 && r.data.user.username === "Alice F", "renomear ok");
r = await call("POST", "/api/auth/login", { body: { username: "alice f", password: "alice456" } });
ok(r.status === 200, "login com novo apelido");

r = await call("POST", "/api/me/password", { token: aliceToken,
  body: { currentPassword: "alice456", newPassword: "novaSenha9" } });
ok(r.status === 200, "trocar senha ok");
r = await call("POST", "/api/auth/login", { body: { username: "Alice F", password: "alice456" } });
ok(r.status === 401, "senha antiga não entra mais");

/* ----- senha nunca em texto puro ----- */
console.log("segurança do banco");
const dump = JSON.stringify(
  db._sqlite.prepare("SELECT * FROM users").all()) +
  JSON.stringify(db._sqlite.prepare("SELECT * FROM sessions").all());
ok(!dump.includes("senha123") && !dump.includes("novaSenha9") && !dump.includes("alice456"),
   "nenhuma senha em texto puro no banco");
ok(!dump.includes(hugoToken) && !dump.includes(aliceToken),
   "tokens de sessão guardados só como hash");
const hugoRow = db._sqlite.prepare(
  "SELECT password_hash, salt FROM users WHERE username_norm = 'hugo'").get();
ok(/^[0-9a-f]{64}$/.test(hugoRow.password_hash) && hugoRow.salt.length === 32,
   "password_hash PBKDF2 (64 hex) + salt aleatório");

/* ----- rate limit ----- */
console.log("rate limit de login");
for (let i = 0; i < 10; i++) {
  await call("POST", "/api/auth/login", { body: { username: "Hugo", password: "errada" + i } });
}
r = await call("POST", "/api/auth/login", { body: { username: "Hugo", password: "senha123" } });
ok(r.status === 429, "após 10 falhas, login bloqueado (429) mesmo com senha certa");

/* ----- logout / excluir conta ----- */
console.log("logout e exclusão");
r = await call("POST", "/api/auth/logout", { token: hugoToken2 });
ok(r.status === 200, "logout ok");
r = await call("GET", "/api/me", { token: hugoToken2 });
ok(r.status === 401, "token do logout não vale mais");

r = await call("DELETE", "/api/me", { token: aliceToken, body: { password: "errada" } });
ok(r.status === 401, "excluir conta com senha errada -> 401");
r = await call("DELETE", "/api/me", { token: aliceToken, body: { password: "novaSenha9" } });
ok(r.status === 200, "excluir conta ok");
const leftovers = db._sqlite.prepare(
  "SELECT (SELECT COUNT(*) FROM entries e JOIN users u ON u.id = e.user_id WHERE u.username_norm='alice f') AS e," +
  " (SELECT COUNT(*) FROM categories c JOIN users u ON u.id = c.user_id WHERE u.username_norm='alice f') AS c," +
  " (SELECT COUNT(*) FROM users WHERE username_norm='alice f') AS u").get();
ok(leftovers.u === 0 && leftovers.e === 0 && leftovers.c === 0,
   "cascade apagou usuário, categorias e lançamentos");
r = await call("POST", "/api/auth/register",
  { body: { username: "Alice F", password: "devolta123", withExamples: false } });
ok(r.status === 201, "apelido liberado após exclusão pode ser reutilizado");

/* ----- CORS ----- */
console.log("CORS");
r = await call("OPTIONS", "/api/auth/login");
ok(r.status === 204 && r.headers.get("access-control-allow-origin") === ORIGIN,
   "preflight libera a origem do GitHub Pages");
r = await call("GET", "/api/health", { origin: "https://site-malicioso.example" });
ok(r.headers.get("access-control-allow-origin") === null,
   "origem desconhecida não recebe CORS");

console.log(`\nTODOS OS ${passed} TESTES PASSARAM`);
