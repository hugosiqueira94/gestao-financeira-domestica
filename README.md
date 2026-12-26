# Gestão Financeira Doméstica 💰 (v2)

Aplicativo web responsivo, em português do Brasil, para controlar as finanças da casa:
receitas, despesas, investimentos e metas percentuais por categoria.

Na **v2**, cada pessoa cria uma conta só com **apelido + senha** (sem e-mail,
sem CPF, sem nenhum dado pessoal), o apelido é **único** (ninguém consegue
criar outro igual) e os dados ficam num **banco de dados central**, isolados
por usuário e acessíveis de qualquer aparelho.

## Arquitetura

```
Navegador ──► GitHub Pages (front estático: index.html, styles.css, app.js)
    │
    └──► Cloudflare Worker (API REST, worker/src/index.js)
              │
              └──► Cloudflare D1 (banco SQLite: usuários, sessões,
                                 categorias, lançamentos)
```

- **Front**: HTML/CSS/JS puro, sem build e sem dependências, publicado no
  GitHub Pages. No navegador ficam apenas o token de sessão e o tema.
- **API**: Cloudflare Worker (JS puro) com autenticação por token de sessão.
- **Banco**: Cloudflare D1 (SQLite). Senhas guardadas só como hash
  PBKDF2-SHA256 com salt; tokens de sessão guardados só como hash SHA-256.

## Funcionalidades

- **Conta com apelido único**: criar conta, entrar/sair, trocar apelido
  (mantendo a unicidade), trocar senha e excluir a conta (apaga tudo).
  Apelido não diferencia maiúsculas nem acentos ("Hugo", "hugo" e "Húgo"
  são o mesmo apelido). Login com bloqueio temporário após 10 falhas.
- **Seletor de mês/ano** fixo no topo, com navegação entre meses e alternância
  para a **Visão Anual** consolidada.
- **CRUD de lançamentos**: tipo (receita, despesa ou investimento), descrição,
  valor em R$, categoria e data/mês de referência.
- **CRUD de categorias**: crie, renomeie e exclua categorias (ao excluir, os
  lançamentos dela vão para “Outros”). Categorias padrão: Moradia, Transporte,
  Alimentação, Contas Fixas, Lazer, Saúde, Salário/Renda Extra, Investimentos e Outros.
- **4 cards de resumo**: Total de Receitas, Total de Despesas, Total de
  Investimentos e Saldo Disponível (receitas − despesas − investimentos).
- **Metas percentuais ajustáveis** por categoria (slider + campo numérico),
  com indicador da soma das metas e alerta quando ela é diferente de 100%.
- **Comparativo Meta vs. Real** com alerta visual de estouro ou proximidade do limite.
- **Gráfico de rosca** da distribuição real das saídas e, na visão anual,
  **gráfico de fluxo mês a mês** (SVG próprio, sem biblioteca).
- **Dados de exemplo** opcionais ao criar a conta, com selo “exemplo”,
  botão para limpar e opção de recarregar.
- **Modo claro/escuro** e formatação monetária em BRL.

## Backend: como colocar no ar (Cloudflare, plano gratuito)

Pré-requisitos: conta gratuita na [Cloudflare](https://dash.cloudflare.com/sign-up)
e Node.js instalado.

```bash
# 1. Instalar o Wrangler (CLI da Cloudflare) e entrar na conta
npm install -g wrangler
wrangler login

# 2. Criar o banco D1 (anote o database_id que ele mostrar)
cd worker
wrangler d1 create gestao-financeira

# 3. Colar o database_id no worker/wrangler.toml (campo database_id)

# 4. Criar as tabelas no banco remoto
wrangler d1 execute gestao-financeira --remote --file=./schema.sql

# 5. Publicar a API
wrangler deploy
# → anote a URL, algo como https://gestao-financeira-api.SEU-SUBDOMINIO.workers.dev
```

Depois, aponte o front para a API: no topo do `app.js`, troque a constante
`API_BASE` pela URL do passo 5 e publique o front (commit + push; o GitHub
Pages atualiza sozinho).

Para testar a API localmente antes do deploy:

```bash
cd worker
wrangler d1 execute gestao-financeira --local --file=./schema.sql
wrangler dev        # API em http://localhost:8787
# e no app.js: API_BASE = "http://localhost:8787"
```

> O CORS da API já libera `https://hugosiqueira94.github.io` e
> `localhost:8000`/`127.0.0.1:8000` (dev). Se publicar o front em outro
> endereço, adicione a origem em `ALLOWED_ORIGINS` no `worker/src/index.js`.

### Limites do plano gratuito (Cloudflare)

Sem prazo de validade e sem pausa por inatividade. Workers Free: 100 mil
requisições/dia. D1 Free: 5 GB de armazenamento, 5 milhões de linhas lidas e
100 mil escritas por dia — muito acima do uso deste app.

## Front: como publicar no GitHub Pages

1. Envie `index.html`, `styles.css`, `app.js` e `README.md` para a branch `main`.
2. No repositório, vá em **Settings → Pages**.
3. Em **Build and deployment → Source**, escolha **Deploy from a branch**,
   branch `main`, pasta `/ (root)`, e clique em **Save**.
4. Em alguns minutos o app estará em
   `https://SEU-USUARIO.github.io/NOME-DO-REPOSITORIO/`.

> Em repositório **privado**, o GitHub Pages exige plano pago. Em público, é gratuito.

## Rodar o front localmente

```bash
python3 -m http.server 8000
# acesse http://localhost:8000
```

(O front precisa da API no ar — ou do `wrangler dev` local — para entrar e
carregar os dados.)

## Privacidade e segurança

- Só guardamos **apelido** e **hash da senha** (PBKDF2-SHA256, 100 mil
  iterações, salt aleatório). Nenhum e-mail ou dado pessoal.
- Como não há e-mail, **não existe recuperação de senha**: quem esquecer a
  senha perde o acesso à conta (os dados continuam no banco, inacessíveis).
- Cada usuário só enxerga e altera os próprios dados: toda consulta da API é
  filtrada pelo usuário da sessão.
- Sessões expiram em 30 dias; trocar a senha derruba as outras sessões;
  excluir a conta apaga usuário, categorias, lançamentos e sessões.

## Testes

```bash
node worker/test/api.test.mjs
```

Roda a API de verdade (handler do Worker) contra um D1 simulado sobre
`node:sqlite` em memória: cadastro, apelido duplicado (caixa/acento), login,
CRUD de lançamentos/categorias/metas, isolamento entre usuários, renomear,
trocar senha, excluir conta, rate limit, CORS e garantia de que nenhuma
senha/token aparece em texto puro no banco.

## Estrutura

```
├── index.html            # estrutura da página
├── styles.css            # estilos (claro/escuro, responsivo)
├── app.js                # front: UI + cálculos + cliente da API (API_BASE no topo)
├── README.md
└── worker/
    ├── src/index.js      # API REST (Cloudflare Worker)
    ├── schema.sql        # schema do banco D1
    ├── wrangler.toml     # configuração do Worker + binding D1 (DB)
    └── test/api.test.mjs # testes da API com D1 simulado
```
