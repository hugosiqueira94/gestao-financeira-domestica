"use strict";
/* Gestão Financeira Doméstica v2 — front estático + API (Cloudflare Worker + D1).
   Usuários só com apelido + senha (sem dados pessoais), apelido único global.
   Os dados ficam no banco, isolados por usuário; no navegador guardamos
   apenas o token de sessão e a preferência de tema. */

/* URL da API. Após o deploy do Worker, troque pelo endereço real, ex.:
   "https://gestao-financeira-api.seu-subdominio.workers.dev" */
var API_BASE = "https://gestao-financeira-api.hugosiqueira.workers.dev";

var TOKEN_KEY = "gestao-financeira-domestica-v2:token";
var THEME_KEY = "gestao-financeira-domestica-v2:theme";

var PALETTE = ["#f97316","#0ea5e9","#22c55e","#eab308","#ec4899","#14b8a6",
               "#7c3aed","#ef4444","#6366f1","#84cc16","#f59e0b","#06b6d4"];

var MONTH_NAMES = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho",
                   "Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];
var MONTH_SHORT = ["Jan","Fev","Mar","Abr","Mai","Jun","Jul","Ago","Set","Out","Nov","Dez"];

/* ---------- Funções puras (lógica de cálculo) ---------- */

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

function filterEntries(entries, view, year, month) {
  return entries.filter(function (e) {
    var parts = String(e.date || "").split("-");
    var y = Number(parts[0]), m = Number(parts[1]) - 1;
    if (y !== year) return false;
    return view === "annual" || m === month;
  });
}

function computeTotals(entries) {
  var t = { receita: 0, despesa: 0, investimento: 0, saldo: 0,
            countReceita: 0, countDespesa: 0, countInvestimento: 0 };
  entries.forEach(function (e) {
    var v = Number(e.value) || 0;
    if (e.type === "receita") { t.receita += v; t.countReceita++; }
    else if (e.type === "despesa") { t.despesa += v; t.countDespesa++; }
    else if (e.type === "investimento") { t.investimento += v; t.countInvestimento++; }
  });
  t.receita = round2(t.receita);
  t.despesa = round2(t.despesa);
  t.investimento = round2(t.investimento);
  t.saldo = round2(t.receita - t.despesa - t.investimento);
  return t;
}

/** Saídas (despesas + investimentos) agrupadas por categoria. */
function outflowsByCategory(entries) {
  var map = {};
  var total = 0;
  entries.forEach(function (e) {
    if (e.type === "despesa" || e.type === "investimento") {
      var v = Number(e.value) || 0;
      map[e.categoryId] = round2((map[e.categoryId] || 0) + v);
      total += v;
    }
  });
  return { byCategory: map, total: round2(total) };
}

/** Comparativo meta vs. real por categoria.
    Real = % da categoria sobre o total de saídas do período.
    status: "ok" (< 90% da meta), "near" (90–100%), "over" (> meta). */
function goalComparison(categories, goals, entries) {
  var out = outflowsByCategory(entries);
  return categories.map(function (cat) {
    var goal = Number(goals[cat.id]) || 0;
    var spent = out.byCategory[cat.id] || 0;
    var realPct = out.total > 0 ? round2((spent / out.total) * 100) : 0;
    var status = "ok";
    if (goal === 0) status = spent > 0 ? "over" : "ok";
    else if (realPct > goal) status = "over";
    else if (realPct >= goal * 0.9) status = "near";
    return { categoryId: cat.id, name: cat.name, color: cat.color,
             goal: goal, spent: spent, realPct: realPct, status: status };
  });
}

function goalsSum(goals) {
  return round2(Object.keys(goals).reduce(function (acc, k) {
    return acc + (Number(goals[k]) || 0);
  }, 0));
}

/** Fluxo dos 12 meses de um ano: [{month, receita, despesa, investimento, saldo}] */
function monthlyFlow(entries, year) {
  var flow = [];
  for (var m = 0; m < 12; m++) {
    var t = computeTotals(filterEntries(entries, "monthly", year, m));
    flow.push({ month: m, receita: t.receita, despesa: t.despesa,
                investimento: t.investimento, saldo: t.saldo });
  }
  return flow;
}

function formatBRL(value) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" })
    .format(Number(value) || 0);
}

function slugify(name) {
  return String(name).toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "categoria";
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { filterEntries, computeTotals, outflowsByCategory,
    goalComparison, goalsSum, monthlyFlow, formatBRL, slugify, round2 };
}

/* ---------- Aplicação (somente no navegador) ---------- */
if (typeof document !== "undefined") {
  (function () {
    var now = new Date();
    var view = { mode: "monthly", year: now.getFullYear(), month: now.getMonth() };
    var currentUser = null;   // {id, username}
    var state = null;         // {categories, goals, entries} do ano carregado
    var loadedYear = null;
    var authMode = "login";   // "login" | "register"
    var goalTimers = {};

    function $(id) { return document.getElementById(id); }
    function esc(s) {
      return String(s == null ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    }
    function categoryById(id) {
      return state.categories.find(function (c) { return c.id === id; }) ||
             { id: id, name: "Outros", color: "#94a3b8" };
    }
    function periodEntries() {
      return filterEntries(state.entries, view.mode, view.year, view.month)
        .slice().sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    }
    function periodLabel() {
      return view.mode === "annual"
        ? "de " + view.year
        : "de " + MONTH_NAMES[view.month].toLowerCase() + " de " + view.year;
    }
    function avatarColor(username) {
      var hash = 0;
      var s = String(username || "?");
      for (var i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
      return PALETTE[hash % PALETTE.length];
    }

    /* ----- cliente da API ----- */
    function getToken() {
      try { return localStorage.getItem(TOKEN_KEY); } catch (err) { return null; }
    }
    function setToken(token) {
      try {
        if (token) localStorage.setItem(TOKEN_KEY, token);
        else localStorage.removeItem(TOKEN_KEY);
      } catch (err) { /* sem localStorage: sessão dura só nesta aba */ }
    }

    function api(path, options) {
      options = options || {};
      var headers = { "Content-Type": "application/json" };
      var token = getToken();
      if (token && options.auth !== false) headers.Authorization = "Bearer " + token;
      return fetch(API_BASE + path, {
        method: options.method || "GET",
        headers: headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) {
            var err = new Error(data.error || "Algo deu errado. Tente de novo.");
            err.status = res.status;
            throw err;
          }
          return data;
        });
      }).catch(function (err) {
        if (err && err.status) throw err;
        throw new Error("Não foi possível falar com o servidor. " +
          "Verifique sua conexão e tente de novo.");
      });
    }

    function handleApiError(err) {
      if (err && err.status === 401 && currentUser) {
        setToken(null);
        showGate("Sua sessão expirou. Entre novamente.");
        return;
      }
      alert(err && err.message ? err.message : "Algo deu errado. Tente de novo.");
    }

    /* ----- tema ----- */
    function applyTheme(theme) {
      var dark = theme === "dark" ||
        (theme == null && window.matchMedia("(prefers-color-scheme: dark)").matches);
      document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
      $("themeToggle").textContent = dark ? "☀️ Modo claro" : "🌙 Modo escuro";
    }
    $("themeToggle").addEventListener("click", function () {
      var isDark = document.documentElement.getAttribute("data-theme") === "dark";
      var theme = isDark ? "light" : "dark";
      try { localStorage.setItem(THEME_KEY, theme); } catch (err) {}
      applyTheme(theme);
    });

    /* ----- seletor de período ----- */
    var monthSelect = $("monthSelect");
    MONTH_NAMES.forEach(function (name, i) {
      var opt = document.createElement("option");
      opt.value = i; opt.textContent = name;
      monthSelect.appendChild(opt);
    });
    function syncPeriodControls() {
      monthSelect.value = view.month;
      $("yearInput").value = view.year;
      var annual = view.mode === "annual";
      monthSelect.disabled = annual;
      $("prevMonth").disabled = annual;
      $("nextMonth").disabled = annual;
      $("viewMonthly").classList.toggle("active", !annual);
      $("viewAnnual").classList.toggle("active", annual);
      $("annualPanel").hidden = !annual;
    }
    function changePeriod() {
      if (view.year !== loadedYear) {
        loadYearData(view.year).then(render).catch(handleApiError);
      } else {
        render();
      }
    }
    monthSelect.addEventListener("change", function () {
      view.month = Number(monthSelect.value); render();
    });
    $("yearInput").addEventListener("change", function () {
      var y = Number($("yearInput").value);
      if (y >= 2000 && y <= 2100) { view.year = y; changePeriod(); }
      else syncPeriodControls();
    });
    function shiftMonth(delta) {
      var d = new Date(view.year, view.month + delta, 1);
      view.year = d.getFullYear(); view.month = d.getMonth(); changePeriod();
    }
    $("prevMonth").addEventListener("click", function () { shiftMonth(-1); });
    $("nextMonth").addEventListener("click", function () { shiftMonth(1); });
    $("todayBtn").addEventListener("click", function () {
      var t = new Date();
      view.year = t.getFullYear(); view.month = t.getMonth(); changePeriod();
    });
    $("viewMonthly").addEventListener("click", function () { view.mode = "monthly"; render(); });
    $("viewAnnual").addEventListener("click", function () { view.mode = "annual"; render(); });

    /* ----- dados ----- */
    function mapEntry(e) {
      return { id: e.id, type: e.type, description: e.description,
               value: e.amountCents / 100, categoryId: e.categoryId,
               date: e.date, example: !!e.example };
    }
    function loadYearData(year) {
      return api("/api/data?year=" + year).then(function (data) {
        currentUser = data.user;
        state = {
          categories: data.categories.map(function (c) {
            return { id: c.id, name: c.name, slug: c.slug, color: c.color };
          }),
          goals: {},
          entries: data.entries.map(mapEntry)
        };
        data.categories.forEach(function (c) { state.goals[c.id] = c.goalPercent; });
        loadedYear = data.year;
        return data;
      });
    }

    /* ----- lançamentos: CRUD ----- */
    function fillCategorySelect() {
      if (!state) return;
      var sel = $("entryCategory");
      var current = sel.value;
      sel.innerHTML = state.categories.map(function (c) {
        return '<option value="' + esc(c.id) + '">' + esc(c.name) + "</option>";
      }).join("");
      if (current && state.categories.some(function (c) { return c.id === current; })) {
        sel.value = current;
      }
    }
    function resetEntryForm() {
      $("entryForm").reset();
      $("entryId").value = "";
      $("entryType").value = "despesa";
      var day = Math.min(now.getDate(), 28);
      $("entryDate").value = view.year + "-" +
        String(view.month + 1).padStart(2, "0") + "-" + String(day).padStart(2, "0");
      fillCategorySelect();
      $("formTitle").textContent = "Novo lançamento";
      $("entrySubmit").textContent = "Adicionar";
      $("entryCancel").hidden = true;
    }
    $("entryForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var value = round2(parseFloat(String($("entryValue").value).replace(",", ".")));
      if (!(value > 0)) { alert("Informe um valor maior que zero."); return; }
      var payload = {
        type: $("entryType").value,
        description: $("entryDescription").value.trim(),
        amountCents: Math.round(value * 100),
        categoryId: $("entryCategory").value,
        date: $("entryDate").value
      };
      if (!payload.description || !payload.date) return;
      var id = $("entryId").value;
      var entryYear = Number(payload.date.slice(0, 4));
      var submit = $("entrySubmit");
      submit.disabled = true;
      var request = id
        ? api("/api/entries/" + encodeURIComponent(id), { method: "PATCH", body: payload })
        : api("/api/entries", { method: "POST", body: payload });
      request.then(function () {
        resetEntryForm();
        if (entryYear !== loadedYear) { view.year = entryYear; }
        return loadYearData(view.year);
      }).then(render).catch(handleApiError)
        .finally(function () { submit.disabled = false; });
    });
    $("entryCancel").addEventListener("click", resetEntryForm);

    $("entriesBody").addEventListener("click", function (ev) {
      var btn = ev.target.closest("button[data-action]");
      if (!btn) return;
      var id = btn.getAttribute("data-id");
      var entry = state.entries.find(function (e) { return e.id === id; });
      if (!entry) return;
      if (btn.getAttribute("data-action") === "edit") {
        $("entryId").value = entry.id;
        $("entryType").value = entry.type;
        $("entryDescription").value = entry.description;
        $("entryValue").value = entry.value;
        $("entryDate").value = entry.date;
        fillCategorySelect();
        $("entryCategory").value = entry.categoryId;
        $("formTitle").textContent = "Editar lançamento";
        $("entrySubmit").textContent = "Salvar";
        $("entryCancel").hidden = false;
        $("entryDescription").focus();
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else if (btn.getAttribute("data-action") === "delete") {
        if (confirm('Excluir o lançamento "' + entry.description + '"?')) {
          api("/api/entries/" + encodeURIComponent(id), { method: "DELETE" })
            .then(function () { return loadYearData(view.year); })
            .then(render).catch(handleApiError);
        }
      }
    });

    $("clearExamples").addEventListener("click", function () {
      var count = state.entries.filter(function (e) { return e.example; }).length;
      if (!count) { alert("Não há dados de exemplo para limpar neste ano."); return; }
      if (confirm("Remover os lançamentos de exemplo? Seus lançamentos reais serão mantidos.")) {
        api("/api/examples", { method: "DELETE" })
          .then(function () { return loadYearData(view.year); })
          .then(render).catch(handleApiError);
      }
    });
    $("reloadExamples").addEventListener("click", function () {
      api("/api/examples", { method: "POST", body: { year: view.year, month: view.month } })
        .then(function () { return loadYearData(view.year); })
        .then(render).catch(handleApiError);
    });

    /* ----- categorias: CRUD ----- */
    function resetCategoryForm() {
      $("categoryForm").reset();
      $("categoryId").value = "";
      $("categorySubmit").textContent = "Criar";
      $("categoryCancel").hidden = true;
    }
    $("categoryForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var name = $("categoryName").value.trim();
      if (!name) return;
      var id = $("categoryId").value;
      var request = id
        ? api("/api/categories/" + encodeURIComponent(id), { method: "PATCH", body: { name: name } })
        : api("/api/categories", { method: "POST", body: { name: name } });
      request.then(function () {
        resetCategoryForm();
        return loadYearData(view.year);
      }).then(render).catch(handleApiError);
    });
    $("categoryCancel").addEventListener("click", resetCategoryForm);
    $("categoryList").addEventListener("click", function (ev) {
      var btn = ev.target.closest("button[data-action]");
      if (!btn) return;
      var id = btn.getAttribute("data-id");
      var cat = state.categories.find(function (c) { return c.id === id; });
      if (!cat) return;
      if (btn.getAttribute("data-action") === "edit") {
        $("categoryId").value = cat.id;
        $("categoryName").value = cat.name;
        $("categorySubmit").textContent = "Salvar";
        $("categoryCancel").hidden = false;
        $("categoryName").focus();
      } else if (btn.getAttribute("data-action") === "delete") {
        if (cat.slug === "outros") { alert('A categoria "Outros" não pode ser excluída.'); return; }
        if (confirm('Excluir a categoria "' + cat.name + '"? Os lançamentos dela vão para "Outros".')) {
          api("/api/categories/" + encodeURIComponent(id), { method: "DELETE" })
            .then(function () { return loadYearData(view.year); })
            .then(render).catch(handleApiError);
        }
      }
    });

    /* ----- metas ----- */
    function renderGoalsBadge() {
      var sum = goalsSum(state.goals);
      var badge = $("goalsSum");
      badge.textContent = "Soma das metas: " + sum.toLocaleString("pt-BR") + "%";
      badge.className = "badge " + (Math.abs(sum - 100) < 0.01 ? "ok" : "alert");
      badge.title = Math.abs(sum - 100) < 0.01
        ? "As metas somam 100%."
        : "Atenção: as metas deveriam somar 100%.";
    }
    function renderGoals() {
      renderGoalsBadge();
      $("goalsList").innerHTML = state.categories.map(function (cat) {
        var goal = Number(state.goals[cat.id]) || 0;
        return '<div class="goal-row">' +
          '<span class="goal-name"><span class="swatch" style="background:' + esc(cat.color) + '"></span>' +
            esc(cat.name) + "</span>" +
          '<span class="goal-inputs">' +
            '<input type="range" min="0" max="100" step="1" value="' + goal +
              '" data-goal-range="' + esc(cat.id) + '" aria-label="Meta de ' + esc(cat.name) + '">' +
            '<input type="number" min="0" max="100" step="1" value="' + goal +
              '" data-goal-number="' + esc(cat.id) + '" aria-label="Meta (%) de ' + esc(cat.name) + '">%' +
          "</span></div>";
      }).join("");
    }
    function setGoal(id, value) {
      var v = Math.max(0, Math.min(100, Number(value) || 0));
      state.goals[id] = v;
      // Não recria a lista (interromperia o arraste do slider):
      // só sincroniza o campo pareado, o selo da soma e o comparativo.
      document.querySelectorAll("[data-goal-range]").forEach(function (el) {
        if (el.getAttribute("data-goal-range") === id) el.value = v;
      });
      document.querySelectorAll("[data-goal-number]").forEach(function (el) {
        if (el.getAttribute("data-goal-number") === id && document.activeElement !== el) el.value = v;
      });
      renderGoalsBadge();
      renderCompare(periodEntries());
      // Persiste com debounce, para não disparar uma chamada por pixel do slider.
      clearTimeout(goalTimers[id]);
      goalTimers[id] = setTimeout(function () {
        api("/api/categories/" + encodeURIComponent(id),
            { method: "PATCH", body: { goalPercent: v } }).catch(handleApiError);
      }, 600);
    }
    $("goalsList").addEventListener("input", function (ev) {
      var rangeId = ev.target.getAttribute("data-goal-range");
      var numberId = ev.target.getAttribute("data-goal-number");
      if (rangeId) setGoal(rangeId, ev.target.value);
      else if (numberId) setGoal(numberId, ev.target.value);
    });
    /* ----- meta vs. real ----- */
    function renderCompare(entries) {
      var rows = goalComparison(state.categories, state.goals, entries)
        .filter(function (r) { return r.goal > 0 || r.spent > 0; });
      if (!rows.length) {
        $("goalCompare").innerHTML = '<p class="empty">Sem saídas no período para comparar.</p>';
        return;
      }
      var maxScale = Math.max.apply(null, rows.map(function (r) {
        return Math.max(r.goal, r.realPct);
      }).concat([10]));
      $("goalCompare").innerHTML = rows.map(function (r) {
        var fillW = Math.min(100, (r.realPct / maxScale) * 100);
        var metaLeft = Math.min(100, (r.goal / maxScale) * 100);
        var label = r.status === "over" ? "⚠ Estourou a meta"
                  : r.status === "near" ? "Perto do limite" : "Dentro da meta";
        return '<div class="compare-row">' +
          '<div class="compare-head">' +
            '<span class="cat"><span class="swatch" style="background:' + esc(r.color) + '"></span>' +
              esc(r.name) + "</span>" +
            '<span class="compare-nums">Real ' + r.realPct.toLocaleString("pt-BR") +
              "% · Meta " + r.goal.toLocaleString("pt-BR") + "% · " + formatBRL(r.spent) +
              ' · <span class="status ' + r.status + '">' + label + "</span></span>" +
          "</div>" +
          '<div class="bar-track"><div class="bar-fill ' + r.status +
            '" style="width:' + fillW + '%"></div>' +
            '<div class="bar-meta" style="left:' + metaLeft + '%" title="Meta"></div></div>' +
          "</div>";
      }).join("");
    }

    /* ----- gráfico de rosca (SVG próprio) ----- */
    function renderDonut(entries) {
      var out = outflowsByCategory(entries);
      var slices = state.categories
        .map(function (cat) {
          return { name: cat.name, color: cat.color, value: out.byCategory[cat.id] || 0 };
        })
        .filter(function (s) { return s.value > 0; })
        .sort(function (a, b) { return b.value - a.value; });

      if (!slices.length || out.total <= 0) {
        $("donutChart").innerHTML = '<p class="empty">Sem despesas/investimentos no período.</p>';
        $("donutLegend").innerHTML = "";
        return;
      }
      var R = 80, C = 2 * Math.PI * R, offset = 0;
      var circles = slices.map(function (s) {
        var frac = s.value / out.total;
        var dash = Math.max(0, frac * C - 2);
        var el = '<circle cx="110" cy="110" r="' + R + '" fill="none" stroke="' + esc(s.color) +
          '" stroke-width="34" stroke-dasharray="' + dash + " " + (C - dash) +
          '" stroke-dashoffset="' + (-offset * C) + '" transform="rotate(-90 110 110)">' +
          "<title>" + esc(s.name) + ": " + formatBRL(s.value) + "</title></circle>";
        offset += frac;
        return el;
      }).join("");
      $("donutChart").innerHTML =
        '<svg viewBox="0 0 220 220" width="220" height="220" role="img" ' +
        'aria-label="Gráfico de rosca da distribuição das saídas por categoria">' + circles +
        '<text x="110" y="104" text-anchor="middle" font-size="13" fill="currentColor" opacity=".65">Saídas</text>' +
        '<text x="110" y="128" text-anchor="middle" font-size="17" font-weight="700" fill="currentColor">' +
          esc(formatBRL(out.total)) + "</text></svg>";
      $("donutLegend").innerHTML = slices.map(function (s) {
        var pct = round2((s.value / out.total) * 100);
        return "<li><span class=\"swatch\" style=\"background:" + esc(s.color) + '"></span>' +
          '<span class="grow">' + esc(s.name) + "</span>" +
          "<span>" + formatBRL(s.value) + '</span><span class="pct">' +
          pct.toLocaleString("pt-BR") + "%</span></li>";
      }).join("");
    }

    /* ----- gráfico anual (SVG próprio) ----- */
    function renderAnnual() {
      $("annualYearLabel").textContent = "— " + view.year;
      var flow = monthlyFlow(state.entries, view.year);
      var max = Math.max.apply(null, flow.map(function (f) {
        return Math.max(f.receita, f.despesa, f.investimento, Math.abs(f.saldo));
      }).concat([1]));
      var W = 880, H = 300, padL = 10, padB = 34, padT = 16;
      var chartH = H - padB - padT;
      var groupW = (W - padL * 2) / 12;
      var barW = Math.min(16, groupW / 4.4);
      var colors = { receita: "#16a34a", despesa: "#dc2626", investimento: "#7c3aed" };
      var parts = [];
      flow.forEach(function (f, i) {
        var x0 = padL + i * groupW + (groupW - barW * 3 - 6) / 2;
        ["receita", "despesa", "investimento"].forEach(function (key, j) {
          var h = (f[key] / max) * chartH;
          var x = x0 + j * (barW + 3);
          var y = padT + chartH - h;
          parts.push('<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' +
            Math.max(h, f[key] > 0 ? 2 : 0) + '" rx="3" fill="' + colors[key] + '">' +
            "<title>" + MONTH_NAMES[i] + " · " + key + ": " + formatBRL(f[key]) + "</title></rect>");
        });
        parts.push('<text x="' + (padL + i * groupW + groupW / 2) + '" y="' + (H - 12) +
          '" text-anchor="middle" font-size="12" fill="currentColor" opacity=".7">' +
          MONTH_SHORT[i] + "</text>");
      });
      // linha do saldo
      var points = flow.map(function (f, i) {
        var x = padL + i * groupW + groupW / 2;
        var y = padT + chartH - (Math.max(f.saldo, 0) / max) * chartH;
        return x + "," + y;
      }).join(" ");
      parts.push('<polyline points="' + points + '" fill="none" stroke="#0f766e" ' +
        'stroke-width="2.5" stroke-linejoin="round"/>');
      flow.forEach(function (f, i) {
        var x = padL + i * groupW + groupW / 2;
        var y = padT + chartH - (Math.max(f.saldo, 0) / max) * chartH;
        parts.push('<circle cx="' + x + '" cy="' + y + '" r="3.5" fill="#0f766e">' +
          "<title>" + MONTH_NAMES[i] + " · saldo: " + formatBRL(f.saldo) + "</title></circle>");
      });
      parts.push('<line x1="' + padL + '" y1="' + (padT + chartH) + '" x2="' + (W - padL) +
        '" y2="' + (padT + chartH) + '" stroke="currentColor" opacity=".25"/>');
      $("annualChart").innerHTML =
        '<svg viewBox="0 0 ' + W + " " + H + '" width="' + W + '" height="' + H +
        '" role="img" aria-label="Gráfico de fluxo financeiro mês a mês de ' + view.year + '">' +
        parts.join("") + "</svg>";
    }

    /* ----- render geral ----- */
    function render() {
      if (!state) return;
      syncPeriodControls();
      var entries = periodEntries();
      var totals = computeTotals(entries);

      $("totalReceitas").textContent = formatBRL(totals.receita);
      $("totalDespesas").textContent = formatBRL(totals.despesa);
      $("totalInvestimentos").textContent = formatBRL(totals.investimento);
      var saldoEl = $("saldoDisponivel");
      saldoEl.textContent = formatBRL(totals.saldo);
      saldoEl.classList.toggle("negative", totals.saldo < 0);
      $("countReceitas").textContent = totals.countReceita + " lançamento(s) " + periodLabel();
      $("countDespesas").textContent = totals.countDespesa + " lançamento(s) " + periodLabel();
      $("countInvestimentos").textContent = totals.countInvestimento + " lançamento(s) " + periodLabel();
      $("entriesPeriodLabel").textContent = periodLabel();

      fillCategorySelect();

      $("categoryList").innerHTML = state.categories.map(function (cat) {
        return "<li><span class=\"swatch\" style=\"background:" + esc(cat.color) + '"></span>' +
          '<span class="cat-name">' + esc(cat.name) + "</span>" +
          '<button class="btn btn-ghost btn-sm" type="button" data-action="edit" data-id="' +
            esc(cat.id) + '">Editar</button>' +
          '<button class="btn btn-ghost btn-sm btn-danger-ghost" type="button" data-action="delete" data-id="' +
            esc(cat.id) + '">Excluir</button></li>';
      }).join("");

      renderGoals();
      renderCompare(entries);
      renderDonut(entries);
      if (view.mode === "annual") renderAnnual();

      var typeLabel = { receita: "Receita", despesa: "Despesa", investimento: "Investimento" };
      $("entriesBody").innerHTML = entries.map(function (e) {
        var cat = categoryById(e.categoryId);
        var dateBr = e.date.split("-").reverse().join("/");
        return "<tr><td>" + esc(dateBr) + '</td><td><span class="desc">' + esc(e.description) +
          "</span>" + (e.example ? ' <span class="badge-example">exemplo</span>' : "") + "</td>" +
          "<td>" + esc(cat.name) + "</td>" +
          '<td><span class="type-tag type-' + esc(e.type) + '">' + typeLabel[e.type] + "</span></td>" +
          '<td class="num">' + formatBRL(e.value) + "</td>" +
          '<td><span class="row-actions">' +
            '<button class="btn btn-ghost btn-sm" type="button" data-action="edit" data-id="' +
              esc(e.id) + '">Editar</button>' +
            '<button class="btn btn-ghost btn-sm btn-danger-ghost" type="button" data-action="delete" data-id="' +
              esc(e.id) + '">Excluir</button></span></td></tr>';
      }).join("");
      $("entriesEmpty").hidden = entries.length > 0;
    }

    /* ----- conta: entrar / criar / sair / gerenciar ----- */
    function showGate(message) {
      currentUser = null;
      state = null;
      loadedYear = null;
      $("appShell").hidden = true;
      $("profileGate").hidden = false;
      $("activeProfileBar").hidden = true;
      var error = $("authError");
      if (message) { error.textContent = message; error.hidden = false; }
      else error.hidden = true;
    }

    function showApp() {
      $("profileGate").hidden = true;
      $("appShell").hidden = false;
      $("activeProfileBar").hidden = false;
      var initial = String(currentUser.username || "?").charAt(0).toUpperCase();
      $("activeProfileChip").innerHTML =
        '<span class="avatar avatar-sm" style="background:' +
        esc(avatarColor(currentUser.username)) + '" aria-hidden="true">' +
        esc(initial) + "</span><span>" + esc(currentUser.username) + "</span>";
      resetEntryForm();
      resetCategoryForm();
      render();
    }

    function setAuthMode(mode) {
      authMode = mode;
      var register = mode === "register";
      $("tabLogin").classList.toggle("active", !register);
      $("tabRegister").classList.toggle("active", register);
      $("authTitle").textContent = register ? "Criar conta" : "Entrar";
      $("authSubmit").textContent = register ? "Criar conta" : "Entrar";
      $("authExamplesWrap").hidden = !register;
      $("authPassword").setAttribute("autocomplete",
        register ? "new-password" : "current-password");
      $("authError").hidden = true;
    }
    $("tabLogin").addEventListener("click", function () { setAuthMode("login"); });
    $("tabRegister").addEventListener("click", function () { setAuthMode("register"); });

    $("authForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      var username = $("authUsername").value.trim();
      var password = $("authPassword").value;
      var submit = $("authSubmit");
      var error = $("authError");
      error.hidden = true;
      submit.disabled = true;
      var request = authMode === "register"
        ? api("/api/auth/register", { auth: false, method: "POST", body: {
            username: username, password: password,
            withExamples: $("authExamples").checked,
            year: view.year, month: view.month } })
        : api("/api/auth/login", { auth: false, method: "POST",
            body: { username: username, password: password } });
      request.then(function (data) {
        setToken(data.token);
        currentUser = data.user;
        $("authPassword").value = "";
        return loadYearData(view.year);
      }).then(showApp).catch(function (err) {
        error.textContent = err.message;
        error.hidden = false;
      }).finally(function () { submit.disabled = false; });
    });

    $("logoutBtn").addEventListener("click", function () {
      api("/api/auth/logout", { method: "POST" }).catch(function () {})
        .finally(function () {
          setToken(null);
          showGate();
        });
    });

    function formError(id, message) {
      var el = $(id);
      el.textContent = message || "";
      el.hidden = !message;
    }

    $("accountBtn").addEventListener("click", function () {
      $("accountUsername").textContent = currentUser.username;
      $("renameUsername").value = currentUser.username;
      $("renamePassword").value = "";
      $("currentPassword").value = "";
      $("newPassword").value = "";
      $("deletePassword").value = "";
      formError("renameError"); formError("passwordError"); formError("deleteError");
      $("passwordOk").hidden = true;
      $("accountDialog").showModal();
    });
    $("accountClose").addEventListener("click", function () { $("accountDialog").close(); });

    $("renameForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      formError("renameError");
      api("/api/me", { method: "PATCH", body: {
        username: $("renameUsername").value.trim(),
        password: $("renamePassword").value } })
        .then(function (data) {
          currentUser = data.user;
          $("accountUsername").textContent = currentUser.username;
          $("renamePassword").value = "";
          showApp();
          alert("Apelido atualizado para \"" + currentUser.username + "\".");
        })
        .catch(function (err) { formError("renameError", err.message); });
    });

    $("passwordForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      formError("passwordError");
      $("passwordOk").hidden = true;
      api("/api/me/password", { method: "POST", body: {
        currentPassword: $("currentPassword").value,
        newPassword: $("newPassword").value } })
        .then(function () {
          $("currentPassword").value = "";
          $("newPassword").value = "";
          $("passwordOk").hidden = false;
        })
        .catch(function (err) { formError("passwordError", err.message); });
    });

    $("deleteAccountForm").addEventListener("submit", function (ev) {
      ev.preventDefault();
      formError("deleteError");
      var warning = "Excluir sua conta \"" + currentUser.username + "\"?\n\n" +
        "Isso apaga TODOS os seus dados do banco (lançamentos, categorias e " +
        "metas) e não tem volta.";
      if (!confirm(warning)) return;
      api("/api/me", { method: "DELETE",
          body: { password: $("deletePassword").value } })
        .then(function () {
          $("accountDialog").close();
          setToken(null);
          showGate("Conta excluída. Seus dados foram apagados do banco.");
        })
        .catch(function (err) { formError("deleteError", err.message); });
    });

    /* ----- início ----- */
    var savedTheme = null;
    try { savedTheme = localStorage.getItem(THEME_KEY); } catch (err) {}
    applyTheme(savedTheme);
    setAuthMode("login");
    if (getToken()) {
      loadYearData(view.year).then(showApp).catch(function (err) {
        if (err && err.status === 401) {
          setToken(null);
          showGate("Sua sessão expirou. Entre novamente.");
        } else {
          showGate(err.message);
        }
      });
    } else {
      showGate();
    }
  })();
}
