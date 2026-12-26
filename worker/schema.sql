-- Gestão Financeira Doméstica v2 — schema do banco D1 (SQLite)
-- Aplique com: wrangler d1 execute gestao-financeira --remote --file=./schema.sql

PRAGMA foreign_keys = ON;

-- Usuários: só apelido + senha (hash). Nenhum dado pessoal.
-- username_norm (minúsculas, sem acentos) é UNIQUE: garante apelido único global.
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL,
  username_norm TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt          TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

-- Sessões: guardamos só o hash SHA-256 do token enviado ao cliente.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- Rate limit de login: falhas recentes por apelido normalizado.
CREATE TABLE IF NOT EXISTS login_attempts (
  username_norm TEXT PRIMARY KEY,
  failures      INTEGER NOT NULL DEFAULT 0,
  locked_until  TEXT,
  updated_at    TEXT NOT NULL
);

-- Categorias do usuário (meta percentual fica aqui).
-- slug identifica as categorias padrão (ex.: 'outros', que não pode ser excluída).
CREATE TABLE IF NOT EXISTS categories (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  slug         TEXT,
  kind         TEXT NOT NULL DEFAULT 'geral',
  color        TEXT NOT NULL DEFAULT '#94a3b8',
  goal_percent REAL NOT NULL DEFAULT 0,
  is_default   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_categories_user ON categories(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_user_slug
  ON categories(user_id, slug) WHERE slug IS NOT NULL;

-- Lançamentos. Valor em centavos (inteiro) para evitar erro de ponto flutuante.
CREATE TABLE IF NOT EXISTS entries (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type         TEXT NOT NULL CHECK (type IN ('receita', 'despesa', 'investimento')),
  description  TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  category_id  TEXT NOT NULL REFERENCES categories(id),
  date         TEXT NOT NULL,
  is_example   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entries_user_date ON entries(user_id, date);
CREATE INDEX IF NOT EXISTS idx_entries_user_category ON entries(user_id, category_id);
