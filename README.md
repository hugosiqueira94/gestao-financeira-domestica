# Gestão Financeira Doméstica 💰

Aplicativo web responsivo, em português do Brasil, para controlar as finanças da casa:
receitas, despesas, investimentos e metas percentuais por categoria.

É um projeto **100% estático** — apenas HTML, CSS e JavaScript puro, sem build,
sem dependências e sem CDN. Funciona abrindo o `index.html` direto no navegador
ou publicado no GitHub Pages.

## Funcionalidades

- **Seletor de mês/ano** fixo no topo, com navegação entre meses e alternância
  para a **Visão Anual** consolidada (tudo atualiza dinamicamente).
- **CRUD de lançamentos**: tipo (receita, despesa ou investimento), descrição,
  valor em R$, categoria e data/mês de referência.
- **CRUD de categorias**: crie, renomeie e exclua categorias (ao excluir, os
  lançamentos dela vão para “Outros”). Categorias padrão: Moradia, Transporte,
  Alimentação, Contas Fixas, Lazer, Saúde, Salário/Renda Extra, Investimentos e Outros.
- **4 cards de resumo**: Total de Receitas, Total de Despesas, Total de
  Investimentos e Saldo Disponível (receitas − despesas − investimentos).
- **Metas percentuais ajustáveis** por categoria (slider + campo numérico), com
  indicador da soma das metas e alerta quando ela é diferente de 100%.
- **Comparativo Meta vs. Real** com alerta visual de estouro ou proximidade do limite.
- **Gráfico de rosca** da distribuição real das saídas (SVG próprio, sem biblioteca).
- Na visão anual, **gráfico de fluxo mês a mês** (receitas, despesas,
  investimentos e linha do saldo).
- **Dados de exemplo** pré-carregados no mês atual, identificados com o selo
  “exemplo”, com botão para limpar e opção de recarregar.
- **Modo claro/escuro** (segue a preferência do sistema e pode ser alternado no topo).
- Formatação monetária em BRL (`Intl.NumberFormat` pt-BR).

## Como rodar localmente

Opção 1 — direto no navegador: abra o arquivo `index.html` (dois cliques).

Opção 2 — servidor local simples:

```bash
cd gestao-financeira-domestica
python3 -m http.server 8000
# depois acesse http://localhost:8000
```

## Como publicar no GitHub Pages

1. Crie um repositório no GitHub e envie estes arquivos
   (`index.html`, `styles.css`, `app.js`, `README.md`) para a branch `main`.
2. No repositório, vá em **Settings → Pages**.
3. Em **Build and deployment → Source**, escolha **Deploy from a branch**.
4. Selecione a branch `main` e a pasta `/ (root)` e clique em **Save**.
5. Em alguns minutos o app estará em
   `https://SEU-USUARIO.github.io/NOME-DO-REPOSITORIO/`.

> Observação: em repositório **privado**, o GitHub Pages exige plano pago
> (GitHub Pro/Team/Enterprise). Em repositório público, é gratuito.

## Onde ficam os dados?

**Somente no seu navegador**, via `localStorage`. Nada é enviado para servidor
algum — nem mesmo quando publicado no GitHub Pages (o Pages só entrega os
arquivos estáticos; os dados continuam locais a cada navegador/dispositivo).

Isso significa que:

- limpar os dados do navegador apaga os lançamentos;
- os dados não sincronizam entre celular e computador;
- cada pessoa que abrir o link terá os próprios dados, no próprio navegador.

## Estrutura

```
├── index.html   # estrutura da página
├── styles.css   # estilos (claro/escuro, responsivo)
├── app.js       # lógica do app + funções puras de cálculo
└── README.md
```
