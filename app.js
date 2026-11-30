"use strict";
// Duvaro Pro 前端。数据来自仓库 data/ 目录；Lee 的预测写回 data/picks.json。

const RHO = -0.08;          // 必须与 scripts/model.py 一致
const STAKE = 10;           // 每场模拟 €10
const MARGIN = 0.25;        // 博彩公司正确比分约 25% 抽水
const N = 11;
const TZ = "Europe/Dublin";
const LEAGUE = { laliga: "西甲", seriea: "意甲", ligue1: "法甲", champ: "英冠" };
const inLeague = m => S.league === "all" || m.league === S.league;
const BOOK = { pinnacle: "Pinnacle", paddypower: "Paddy Power", boylesports: "BoyleSports",
  betfair_ex_uk: "Betfair 交易所", williamhill: "William Hill", skybet: "Sky Bet",
  ladbrokes_uk: "Ladbrokes", betvictor: "BetVictor", unibet_uk: "Unibet", smarkets: "Smarkets" };

const S = { matches: {}, picks: {}, meta: {}, updated: null, tab: "pick", sub: "up", strategies: [], ledger: { bankroll: 500, bets: [] }, builder: null, betDraft: null, draft: {}, hedgeDraft: {}, league: lsGet("duvaro_league") || "all",
  token: lsGet("duvaro_token"), repo: lsGet("duvaro_repo") || detectRepo() };

// ---------- 工具 ----------
function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) {} }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function safeUrl(u) { return /^https?:\/\//i.test(u || "") ? esc(u) : null; }
function pct(x, d = 0) { return (x * 100).toFixed(d) + "%"; }
function sc(t) { return t ? `${t[0]}-${t[1]}` : "—"; }
function $(sel) { return document.querySelector(sel); }
function detectRepo() {
  const h = location.hostname, seg = location.pathname.split("/").filter(Boolean)[0];
  if (h.endsWith(".github.io") && seg) return `${h.replace(".github.io", "")}/${seg}`;
  return "livinchytaylor7-netizen/duvaro-pro";
}
function toast(msg, ms = 2600) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
const fDay = new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, month: "numeric", day: "numeric", weekday: "short" });
const fTime = new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
const fFull = new Intl.DateTimeFormat("zh-CN", { timeZone: TZ, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const kt = m => Date.parse(m.kickoff);

// ---------- 比分模型（与 Python 相同） ----------
function pmf(l) { const o = [Math.exp(-l)]; for (let k = 1; k < N; k++) o.push(o[k - 1] * l / k); return o; }
const _mcache = new Map();
function matrix(lh, la) {
  const key = lh + "|" + la; if (_mcache.has(key)) return _mcache.get(key);
  const ph = pmf(lh), pa = pmf(la); let m = [], s = 0;
  for (let i = 0; i < N; i++) { m.push([]); for (let j = 0; j < N; j++) m[i].push(ph[i] * pa[j]); }
  m[0][0] *= 1 - lh * la * RHO; m[0][1] *= 1 + lh * RHO; m[1][0] *= 1 + la * RHO; m[1][1] *= 1 - RHO;
  for (const r of m) for (let j = 0; j < N; j++) { r[j] = Math.max(0, r[j]); s += r[j]; }
  for (const r of m) for (let j = 0; j < N; j++) r[j] /= s;
  _mcache.set(key, m); return m;
}
// ---------- 总进球对冲（William Hill 大/小 2.5 球） ----------
// 比分 €10 + 一注大/小 2.5 球，金额 = 10 ÷ (赔率 − 1)：对冲赢、比分没中 = 刚好持平；都输 = 全输（接受）
const HEDGE_BOOK = "William Hill";
const SIDE = { over: "大 2.5", under: "小 2.5" };
const inSide = (side, tot) => side === "under" ? tot <= 2 : tot >= 3;
function defaultSide(t) { return t[0] + t[1] >= 3 ? "under" : "over"; } // 与比分互斥的一边
function pTotalSide(mk, side) {
  const g = matrix(mk.lam_h, mk.lam_a); let p = 0;
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) if (inSide(side, i + j)) p += g[i][j];
  return p;
}
function whOdds(m, side) { const w = m.market && m.market.wh25; return w && w[side] > 1 ? w[side] : null; }
function hedgeOf(m, t, side, oddsOverride) {
  const mk = m.market; if (!mk || !t || !side || side === "none") return null;
  const oH = oddsOverride || whOdds(m, side); if (!oH) return null;
  const hStake = STAKE / (oH - 1), pS = pScore(mk, t), pSide = pTotalSide(mk, side);
  const overlap = inSide(side, t[0] + t[1]); // 同向：比分中时对冲也中
  const pEven = Math.max(0, pSide - (overlap ? pS : 0));
  const oSf = 1 / pS, oSb = Math.max(1.01, oSf * (1 - MARGIN));
  const hitBonus = overlap ? hStake * oH : 0;
  return { side, label: SIDE[side], oH, hStake, pS, pEven, pLose: Math.max(0, 1 - pS - pEven), oSf, oSb, overlap,
    winF: STAKE * oSf + hitBonus - STAKE - hStake, winB: STAKE * oSb + hitBonus - STAKE - hStake, lose: -(STAKE + hStake) };
}
function hedgeFor(m, key) { // key: market | mine
  const L = lines(m), t = L[key]; if (!t) return null;
  if (key === "mine") { const p = S.picks[m.id] || {}; return hedgeOf(m, t, p.hedge || null, p.hedge_odds); }
  return hedgeOf(m, t, defaultSide(t));
}
function hedgeOutcome(m, key) {
  const r = result(m), h = hedgeFor(m, key); if (!r || !h) return null;
  const t = lines(m)[key];
  const kind = same(t, r) ? "hit" : inSide(h.side, r[0] + r[1]) ? "even" : "lose";
  return { h, kind, netF: kind === "hit" ? h.winF : kind === "even" ? 0 : h.lose, netB: kind === "hit" ? h.winB : kind === "even" ? 0 : h.lose };
}
function hedgeAgg(list, key) {
  const a = { n: 0, hit: 0, even: 0, lose: 0, eHit: 0, eEven: 0, eLose: 0, cost: 0, netF: 0, netB: 0 };
  for (const m of list) {
    const o = hedgeOutcome(m, key); if (!o) continue;
    a.n++; a[o.kind]++; a.eHit += o.h.pS; a.eEven += o.h.pEven; a.eLose += o.h.pLose;
    a.cost += STAKE + o.h.hStake; a.netF += o.netF; a.netB += o.netB;
  }
  return a;
}
const eu = x => `${x >= 0 ? "+" : "−"}€${Math.abs(x).toFixed(2)}`;
function hedgeLine(h) { return h ? `对冲 <b>${h.label}</b> · <b>€${h.hStake.toFixed(2)}</b> · 赔率 ${h.oH.toFixed(2)}（${HEDGE_BOOK}）` : ""; }
function hedgeHtml(m, key, who) {
  const t = lines(m)[key]; if (!t) return "";
  const p = S.picks[m.id] || {};
  if (key === "mine" && (!p.hedge || p.hedge === "none")) return `<h3>总进球对冲（${who} ${sc(t)}）</h3><p class="hint">这场没有对冲。</p>`;
  const h = hedgeFor(m, key);
  if (!h) return `<h3>总进球对冲（${who} ${sc(t)}）</h3><p class="hint">${HEDGE_BOOK} 这场没有开大小 2.5 球盘，不对冲。</p>`;
  return `<h3>总进球对冲（${who} ${sc(t)}）</h3>
    <table><tr><th>投注</th><th>金额</th><th>赔率</th></tr>
    <tr><td>比分 ${sc(t)}</td><td>€${STAKE.toFixed(2)}</td><td>${h.oSf.toFixed(1)} 公平 / ${h.oSb.toFixed(1)} 扣水</td></tr>
    <tr><td>${h.label}</td><td>€${h.hStake.toFixed(2)}</td><td>${h.oH.toFixed(2)}（${HEDGE_BOOK}）</td></tr></table>
    <table style="margin-top:8px"><tr><th>结果</th><th>概率</th><th>盈亏</th></tr>
    <tr><td>比分命中${h.overlap ? "（对冲也中）" : ""}</td><td>${pct(h.pS, 1)}</td><td class="pos">${eu(h.winF)} / ${eu(h.winB)}</td></tr>
    <tr><td>对冲命中（持平）</td><td>${pct(h.pEven, 1)}</td><td>€0.00</td></tr>
    <tr><td>全部失败</td><td>${pct(h.pLose, 1)}</td><td class="neg">${eu(h.lose)}</td></tr></table>
    <div class="legend">总投入 €${(STAKE + h.hStake).toFixed(2)}。概率按 Pinnacle 推算${h.overlap ? "；你选的对冲和比分同方向，比分中时两注都赢" : "；比分和对冲互斥，不会同时赢"}。${key === "mine" ? "赔率为锁定时的价格。" : ""}</div>`;
}

function pScore(mk, t) { return t && t[0] < N && t[1] < N ? matrix(mk.lam_h, mk.lam_a)[t[0]][t[1]] : 0; }

// ---------- 三条线 ----------
function pickOf(m) {
  const p = S.picks[m.id]; if (!p || p.skip || p.h == null) return null;
  if (p.locked_at && Date.parse(p.locked_at) > kt(m)) return null; // 开赛后锁定的不算
  return [p.h, p.a];
}
function lines(m) {
  return { market: m.market ? m.market.top : null, mine: pickOf(m) };
}
function revealed(m) { return !!S.picks[m.id] || Date.now() >= kt(m); }
function result(m) { return m.result && m.result.h != null ? [m.result.h, m.result.a] : null; }
const same = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];

// ---------- 数据读写 ----------
async function gh(path, opts = {}) {
  const r = await fetch(`https://api.github.com/repos/${S.repo}${path}`, {
    ...opts, headers: { Authorization: `Bearer ${S.token}`, "X-GitHub-Api-Version": "2022-11-28", ...(opts.headers || {}) } });
  return r;
}
async function readJson(path, fallback) {
  try {
    if (S.token) {
      const r = await gh(`/contents/${path}`, { headers: { Accept: "application/vnd.github.raw+json" }, cache: "no-store" });
      if (r.status === 404) return fallback;
      if (!r.ok) throw new Error(r.status);
      return await r.json();
    }
    const r = await fetch(`${path}?v=${Date.now()}`, { cache: "no-store" });
    return r.ok ? await r.json() : fallback;
  } catch (e) { console.warn(path, e); return fallback; }
}
async function loadAll() {
  const [db, picks, meta, strat, ledger] = await Promise.all([
    readJson("data/matches.json", { matches: {} }), readJson("data/picks.json", {}), readJson("data/meta.json", {}),
    readJson("data/strategies.json", { list: [] }), readJson("data/ledger.json", { bankroll: 500, bets: [] })]);
  S.matches = db.matches || {}; S.updated = db.updated; S.picks = picks || {}; S.meta = meta || {};
  S.strategies = (strat && strat.list) || []; S.ledger = { bankroll: 500, bets: [], ...(ledger || {}) };
  render();
}
const b64e = s => btoa(unescape(encodeURIComponent(s)));
const b64d = s => decodeURIComponent(escape(atob(s.replace(/\n/g, ""))));
async function savePick(id, value) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await gh(`/contents/data/picks.json`, { headers: { Accept: "application/vnd.github+json" }, cache: "no-store" });
    let sha, cur = {};
    if (r.ok) { const j = await r.json(); sha = j.sha; cur = JSON.parse(b64d(j.content) || "{}"); }
    else if (r.status !== 404) throw new Error(`读取失败 ${r.status}`);
    if (cur[id]) { S.picks = cur; throw new Error("这场已经锁定过了"); }
    cur[id] = value;
    const body = { message: `pick ${id}`, content: b64e(JSON.stringify(cur, null, 1) + "\n") };
    if (sha) body.sha = sha;
    const w = await gh(`/contents/data/picks.json`, { method: "PUT", body: JSON.stringify(body) });
    if (w.ok) { S.picks = cur; return; }
    if (w.status !== 409 && w.status !== 422) throw new Error(`保存失败 ${w.status}`);
  }
  throw new Error("保存冲突，请重试");
}

// 通用：读最新版本 → 修改 → 写回（冲突时重试）
async function saveJson(path, mutate, empty) {
  if (!S.token) throw new Error("请先登录");
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await gh(`/contents/${path}`, { headers: { Accept: "application/vnd.github+json" }, cache: "no-store" });
    let sha, cur = JSON.parse(JSON.stringify(empty));
    if (r.ok) { const j = await r.json(); sha = j.sha; cur = JSON.parse(b64d(j.content) || "null") || cur; }
    else if (r.status !== 404) throw new Error(`读取失败 ${r.status}`);
    const next = mutate(cur);
    const body = { message: `update ${path}`, content: b64e(JSON.stringify(next, null, 1) + "\n") };
    if (sha) body.sha = sha;
    const w = await gh(`/contents/${path}`, { method: "PUT", body: JSON.stringify(body) });
    if (w.ok) return next;
    if (w.status !== 409 && w.status !== 422) throw new Error(`保存失败 ${w.status}`);
  }
  throw new Error("保存冲突，请重试");
}

// ---------- 渲染 ----------
const TITLES = {
  pick: ["今日单", () => `${fDay.format(Date.now())} · 认证策略选中的比赛`],
  today: ["比赛", () => S.sub === "up" ? "全部即将开赛的比赛" : "已结束的比赛和两条线的结果"],
  league: ["策略联赛", () => "每月一个赛季，按正式测试成绩排名"],
  ledger: ["账本", () => "你真实下的每一注"],
  stats: ["统计", () => "命中、预期和回报"],
};
function render() {
  document.querySelectorAll(".tabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === S.tab));
  const acc = $("#account"); acc.textContent = S.token ? "已登录" : "登录"; acc.classList.toggle("ok", !!S.token);
  const [t, sub] = TITLES[S.tab];
  $("#ptitle").innerHTML = `<h1>${t}</h1><p>${sub()}</p>`;
  const showLeagues = S.tab === "today" || S.tab === "stats";
  $("#barwrap").hidden = !showLeagues;
  const now = Date.now(), open = m => !result(m) && !(m.result && m.result.void) && kt(m) > now - 3 * 3600e3;
  const cnt = k => S.tab === "today" && S.sub === "up" ? Object.values(S.matches).filter(m => open(m) && (k === "all" || m.league === k)).length : null;
  $("#leagues").innerHTML = showLeagues ? [["all", "全部"], ...Object.entries(LEAGUE)].map(([k, n]) => {
    const c = cnt(k); return `<button data-league="${k}" class="${S.league === k ? "on" : ""}">${n}${c != null ? `<small>${c}</small>` : ""}</button>`; }).join("") : "";
  const v = $("#view");
  v.innerHTML = S.tab === "pick" ? viewPick() : S.tab === "today" ? viewMatches()
    : S.tab === "league" ? viewLeague() : S.tab === "ledger" ? viewLedger() : viewStats();
}

function boardHtml(m, scoreSide) {
  const p = m.market && m.market.probs, res = result(m);
  const side = (name, prob, g, fav) => `<div class="side"><div class="name">${esc(name)}${teamZh(name) !== name ? `<span class="zh">${esc(teamZh(name))}</span>` : ""}</div>
    ${res ? `<span class="goals">${g}</span>` : p ? `<span class="prob ${fav ? "fav" : ""}">${Math.round(prob * 100)}%</span>` : ""}</div>`;
  const favH = p && p.h >= p.a;
  return `<div class="board">${side(m.home, p && p.h, res && res[0], favH)}${side(m.away, p && p.a, res && res[1], p && !favH)}</div>
    ${p ? `<div class="drawline"><div class="split"><i class="ph" style="width:${p.h * 100}%"></i><i class="pd" style="width:${p.d * 100}%"></i><i class="pa" style="width:${p.a * 100}%"></i></div><span>平 ${Math.round(p.d * 100)}%</span></div>` : `<div class="hint">赔率未到</div>`}`;
}
function metaHtml(m, right) {
  return `<div class="meta"><span><span class="kick">${fTime.format(kt(m))}</span><span class="lg">${LEAGUE[m.league] || ""}</span></span><span>${right}</span></div>`;
}
function chipsHtml(m) {
  const L = lines(m), res = result(m);
  const one = (cls, label, t, extra = "") => {
    const st = res && t ? (same(t, res) ? " hit" : " miss") : "";
    return `<div class="chip ${cls}${st}"><small>${label}${extra}</small><b>${sc(t)}</b></div>`;
  };
  const p = S.picks[m.id];
  const meExtra = p && p.skip ? " · 跳过" : (!p ? " · 未选" : "");
  const hm = L.mine && hedgeFor(m, "mine");
  return `<div class="lines">${one("mk", "盘口线", L.market)}${one("me", "我的线", L.mine, meExtra)}</div>${hm ? `<div class="hedge-line">${hedgeLine(hm)}</div>` : ""}`;
}
function pickSide(m, d) { // 你选的边；没有赔率时自动换到另一边；两边都没有 = none
  let side = (S.hedgeDraft || {})[m.id] || defaultSide(d);
  if (!whOdds(m, side)) side = side === "over" ? "under" : "over";
  return whOdds(m, side) ? side : "none";
}
function hedgePickerHtml(m, d) {
  const chosen = pickSide(m, d);
  if (chosen === "none") return `<div class="hedge-pick"><span class="tag">${HEDGE_BOOK} 这场还没开大小 2.5 球盘，锁定后不对冲。</span></div>`;
  const btn = side => { const o = whOdds(m, side);
    return `<button class="hbtn ${chosen === side ? "on" : ""}" data-act="hedge" data-side="${side}" ${o ? "" : "disabled"}>${SIDE[side]}<small>${o ? `€${(STAKE / (o - 1)).toFixed(2)} · ${o.toFixed(2)}` : "未开盘"}</small></button>`; };
  return `<div class="hedge-pick"><span class="tag">对冲 · ${HEDGE_BOOK}</span>${btn("over")}${btn("under")}</div>`;
}
function card(m, extra = "", cls = "") {
  const res = result(m), started = Date.now() >= kt(m);
  let bottom = "";
  if (revealed(m)) bottom = chipsHtml(m);
  if (!started && !S.picks[m.id] && m.market) {
    if (!S.token) bottom = `<div class="hint">登录后才能选比分。锁定后才显示盘口线。</div>`;
    else {
      const d = S.draft[m.id] || [0, 0];
      bottom = `<div class="pick">
        <div class="score-in"><div class="stepper"><button data-act="dec" data-i="0" aria-label="主队减一">−</button><b>${d[0]}</b><button data-act="inc" data-i="0" aria-label="主队加一">+</button></div>
        <span class="colon">:</span>
        <div class="stepper"><button data-act="dec" data-i="1" aria-label="客队减一">−</button><b>${d[1]}</b><button data-act="inc" data-i="1" aria-label="客队加一">+</button></div></div>
        ${hedgePickerHtml(m, d)}
        <div class="actions"><button class="btn ghost" data-act="skip">跳过</button><button class="btn" data-act="lock">锁定</button></div></div>`;
    }
  }
  if (m.result && m.result.void) bottom += `<div class="hint">${esc(m.result.note || "无法结算")}</div>`;
  const state = res ? "完场" : started ? `<span class="state">进行中</span>` : "详情 ›";
  return `<div class="card ${cls}" data-id="${esc(m.id)}">${extra}${metaHtml(m, state)}${boardHtml(m)}${bottom}</div>`;
}
function grouped(list) {
  let out = "", last = "";
  for (const m of list) {
    const d = fDay.format(kt(m));
    if (d !== last) { out += `<div class="day">${d}</div>`; last = d; }
    out += card(m);
  }
  return out;
}
function viewMatches() {
  const seg = `<div class="seg"><button data-sub="up" class="${S.sub === "up" ? "on" : ""}">即将开赛</button><button data-sub="done" class="${S.sub === "done" ? "on" : ""}">已结束</button></div>`;
  return seg + (S.sub === "up" ? viewToday() : viewRecords());
}
function viewToday() {
  const now = Date.now();
  const list = Object.values(S.matches).filter(m => inLeague(m) && !result(m) && !(m.result && m.result.void) && kt(m) > now - 3 * 3600e3)
    .sort((a, b) => kt(a) - kt(b));
  if (!list.length) return `<p class="empty">暂无即将开赛的比赛。<br>系统每天自动更新${S.updated ? `，最近一次：${fFull.format(Date.parse(S.updated))}` : ""}。</p>`;
  return grouped(list);
}
function viewRecords() {
  const now = Date.now();
  const list = Object.values(S.matches).filter(m => inLeague(m) && (result(m) || (m.result && m.result.void) || kt(m) < now - 3 * 3600e3))
    .sort((a, b) => kt(b) - kt(a));
  if (!list.length) return `<p class="empty">还没有已结束的比赛。</p>`;
  let out = "", last = "";
  for (const m of list) {
    const d = fDay.format(kt(m));
    if (d !== last) { out += `<div class="day">${d}</div>`; last = d; }
    out += `<div class="card" data-id="${esc(m.id)}">${metaHtml(m, result(m) ? "完场" : "待结算")}${boardHtml(m)}${chipsHtml(m)}
      ${m.result && m.result.void ? `<div class="hint">${esc(m.result.note)}</div>` : ""}</div>`;
  }
  return out;
}

// ---------- 统计 ----------
function agg(items) { // items: [{p, hit}]
  const n = items.length, hits = items.filter(x => x.hit).length;
  let exp = 0, v = 0, rf = 0, rb = 0;
  for (const x of items) {
    exp += x.p; v += x.p * (1 - x.p);
    if (x.hit && x.p > 0) { const fair = 1 / x.p; rf += STAKE * fair; rb += STAKE * Math.max(1.01, fair * (1 - MARGIN)); }
  }
  const cost = STAKE * n;
  return { n, hits, exp, z: v > 0 ? (hits - exp) / Math.sqrt(v) : 0,
    roiF: n ? (rf - cost) / cost : 0, roiB: n ? (rb - cost) / cost : 0 };
}
function verdict(a) {
  if (a.n < 30) return ["样本太少", ""];
  if (a.z >= 2) return ["明显跑赢市场", "good"];
  if (a.z <= -2) return ["明显跑输市场", "bad"];
  return ["还不能确定", ""];
}
function settledList() {
  return Object.values(S.matches).filter(m => inLeague(m) && result(m) && m.market);
}
// 第二热门比分（不含 skip 指定的比分）
function topScoreExcept(mk, skip) {
  const g = matrix(mk.lam_h, mk.lam_a); let best = null, bp = -1;
  for (let i = 0; i <= 6; i++) for (let j = 0; j <= 6; j++) if (!same([i, j], skip) && g[i][j] > bp) { bp = g[i][j]; best = [i, j]; }
  return best;
}
// 规则线：盘口线，但遇到 1-1 改选第二热门比分
function no11(m) { const t = m.market && m.market.top; return t && same(t, [1, 1]) ? topScoreExcept(m.market, [1, 1]) : t; }
const TEST_FROM = Date.parse("2026-11-30T00:00:00Z"); // 新规则正式测试起点
const favP = m => Math.max(m.market.probs.h, m.market.probs.a);
const isClose = m => favP(m) < 0.45;
const isConc = m => m.market.top_p >= 0.13 || (m.market.total && m.market.total.line <= 2.5);
// 集中盘线：只在比分集中的比赛买盘口第一名
function concLine(m) { return isConc(m) ? m.market.top : null; }
// 分工线：接近的比赛用我的比分，强弱分明的用盘口第一名
function splitLine(m) { return isClose(m) ? pickOf(m) : m.market.top; }
// 变动线：临场前 3 名比分里，比开盘涨得最多的那个；没有开盘记录或几乎没动的不买
function moveLine(m) {
  const o = m.open; if (!o || o.lam_h == null) return null;
  const mk = m.market;
  if (Math.abs(mk.lam_h - o.lam_h) + Math.abs(mk.lam_a - o.lam_a) < 0.05) return null;
  const g = matrix(mk.lam_h, mk.lam_a), g0 = matrix(o.lam_h, o.lam_a), cells = [];
  for (let i = 0; i <= 6; i++) for (let j = 0; j <= 6; j++) cells.push([g[i][j], i, j]);
  cells.sort((a, b) => b[0] - a[0]);
  let best = null, bd = -1;
  for (const [p, i, j] of cells.slice(0, 3)) { const d = p - g0[i][j]; if (d > bd) { bd = d; best = [i, j]; } }
  return best;
}
// ---------- 策略联赛 ----------
const STRATS = [
  { id: "split", name: "分工线", pick: splitLine, rule: "接近的比赛（热门胜率 < 45%）用你的比分，其余用盘口第一名" },
  { id: "move", name: "变动线", pick: moveLine, rule: "临场前 3 名比分里，比开盘涨得最多的那个" },
  { id: "conc", name: "集中盘线", pick: concLine, rule: "只买最热门比分 ≥ 13% 或大小球主盘 ≤ 2.5 的比赛，选盘口第一名" },
  { id: "mine", name: "我的线", pick: m => pickOf(m), rule: "你锁定的比分" },
  { id: "market", name: "盘口线", pick: m => m.market.top, rule: "每场都买盘口第一名" },
];
// ---------- 策略工坊：自定义策略 ----------
const C_LEAGUE = { all: "全部联赛", ...LEAGUE };
const C_KINDS = {
  fav: { label: "热门胜率", ops: ["<", ">="], vals: [0.40, 0.45, 0.50, 0.55, 0.60, 0.65], fmt: v => pct(v) },
  total: { label: "大小球主盘", ops: ["<=", ">="], vals: [2.25, 2.5, 2.75, 3, 3.25], fmt: v => String(v) },
  topp: { label: "最热门比分概率", ops: [">=", "<"], vals: [0.09, 0.10, 0.11, 0.12, 0.13, 0.14], fmt: v => pct(v) },
  draw: { label: "平局概率", ops: [">=", "<"], vals: [0.22, 0.25, 0.27, 0.30], fmt: v => pct(v) },
  side: { label: "热门是", ops: ["="], vals: ["h", "a"], fmt: v => (v === "h" ? "主队" : "客队") },
};
const OP_TXT = { "<": "<", ">=": "≥", "<=": "≤", "=": "" };
const C_PICKS = { top: "盘口第一名", second: "盘口第二名", mine: "我的比分", draw: "最热门的平局", rise: "涨幅最大的比分", no11: "盘口第一名（避开 1-1）" };
function condVal(m, k) {
  const mk = m.market;
  if (k === "fav") return favP(m);
  if (k === "total") return mk.total ? mk.total.line : null;
  if (k === "topp") return mk.top_p;
  if (k === "draw") return mk.probs.d;
  if (k === "side") return mk.probs.h >= mk.probs.a ? "h" : "a";
}
function condOk(m, c) {
  const x = condVal(m, c.k); if (x == null) return false;
  return c.op === "<" ? x < c.v : c.op === ">=" ? x >= c.v : c.op === "<=" ? x <= c.v : x === c.v;
}
function bestDraw(mk) { const g = matrix(mk.lam_h, mk.lam_a); let b = 0; for (let i = 1; i <= 4; i++) if (g[i][i] > g[b][b]) b = i; return [b, b]; }
function customPick(spec) {
  return m => {
    if (spec.league && spec.league !== "all" && m.league !== spec.league) return null;
    if (!(spec.conds || []).every(c => condOk(m, c))) return null;
    const mk = m.market;
    switch (spec.pick) {
      case "top": return mk.top;
      case "second": return topScoreExcept(mk, mk.top);
      case "mine": return pickOf(m);
      case "draw": return bestDraw(mk);
      case "rise": return moveLine(m);
      case "no11": return no11(m);
    }
    return null;
  };
}
function ruleText(spec) {
  const parts = (spec.conds || []).map(c => `${C_KINDS[c.k].label} ${OP_TXT[c.op]} ${C_KINDS[c.k].fmt(c.v)}`.replace("  ", " "));
  return `在${C_LEAGUE[spec.league || "all"]}${parts.length ? `，当 ${parts.join(" 且 ")} 时` : ""}，买${C_PICKS[spec.pick]}`;
}
function allStrats(includeOff) {
  const cs = S.strategies.filter(x => includeOff || x.active !== false).map(x => ({
    id: x.id, name: x.name, custom: true, active: x.active !== false, from: Date.parse(x.created_at), rule: ruleText(x), spec: x, pick: customPick(x) }));
  return [...STRATS, ...cs];
}
const CERT_N = 40, PROV_N = 15;
const fYM = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit" });
// 赛季 = 自然月；11 月 30 日（正式测试第一天）并入 12 月赛季
function seasonOf(t) { if (t < TEST_FROM) return null; return t < Date.parse("2026-12-01T00:00:00Z") ? "2026-12" : fYM.format(t).slice(0, 7); }
function seasonName(k) { const [y, mo] = k.split("-"); return `${y} 年 ${+mo} 月赛季`; }
function prevSeason(k) { let [y, mo] = k.split("-").map(Number); mo--; if (!mo) { mo = 12; y--; } return `${y}-${String(mo).padStart(2, "0")}`; }
function standings(season) {
  const list = Object.values(S.matches).filter(m => result(m) && m.market && seasonOf(kt(m)) === season).sort((a, b) => kt(a) - kt(b));
  const rows = allStrats().map(st => {
    const it = itemsOf(list.filter(m => !st.from || kt(m) >= st.from), st.pick), a = agg(it);
    let c = 0; const series = [0];
    for (const x of it) { c += (x.hit ? 1 : 0) - x.p; series.push(c); }
    return { ...st, ...a, pts: a.hits - a.exp, series };
  });
  return rows.sort((a, b) => b.pts - a.pts || b.n - a.n);
}
// 每条策略本赛季的身份：上赛季前 2 名且满 40 场 = 认证；还没有完整赛季时，本赛季前 2 名且满 15 场 = 暂定认证
function statusMap(season) {
  const out = {}; allStrats().forEach(st => (out[st.id] = "obs"));
  const prev = prevSeason(season), havePrev = seasonOf(Date.parse(prev + "-15T12:00:00Z"));
  if (havePrev) {
    const P = standings(prev);
    P.forEach((r, i) => { if (i < 2 && r.n >= CERT_N) out[r.id] = "cert"; });
    const P2 = seasonOf(Date.parse(prevSeason(prev) + "-15T12:00:00Z")) ? standings(prevSeason(prev)) : null;
    const last = P[P.length - 1];
    if (P2 && last && P2[P2.length - 1].id === last.id) out[last.id] = "out";
    // 新建的策略：上赛季还没参赛，但本赛季已满 40 场且排进前 2 的，先给暂定认证
    standings(season).forEach((r, i) => { if (i < 2 && out[r.id] === "obs" && r.n >= CERT_N && !P.some(x => x.id === r.id && x.n)) out[r.id] = "prov"; });
  } else {
    standings(season).forEach((r, i) => { if (i < 2 && r.n >= PROV_N) out[r.id] = "prov"; });
  }
  return out;
}
const STATUS_TXT = { cert: "认证", prov: "暂定认证", obs: "观察", out: "淘汰" };
function sparkSvg(series, color) {
  if (series.length < 2) return `<svg class="spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="15" x2="100" y2="15" stroke="${color}" stroke-width="1.5" stroke-dasharray="3 4"/></svg>`;
  if (series.length > 40) { const k = Math.ceil(series.length / 40); series = series.filter((_, i) => i % k === 0 || i === series.length - 1); }
  const lo = Math.min(...series, 0), hi = Math.max(...series, 0), span = hi - lo || 1;
  const pts = series.map((v, i) => `${(i / (series.length - 1) * 100).toFixed(1)},${(27 - (v - lo) / span * 24).toFixed(1)}`).join(" ");
  const zero = (27 - (0 - lo) / span * 24).toFixed(1);
  return `<svg class="spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="${zero}" x2="100" y2="${zero}" stroke="#2a313b" stroke-dasharray="2 3"/><polyline fill="none" stroke="${color}" stroke-width="1.8" vector-effect="non-scaling-stroke" points="${pts}"/></svg>`;
}
const ptsTxt = x => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(1)}`;
function viewLeague() {
  const season = seasonOf(Date.now()) || "2026-12";
  const rows = standings(season), stat = statusMap(season);
  const [y, mo] = season.split("-").map(Number);
  const start = season === "2026-12" ? TEST_FROM : Date.UTC(y, mo - 1, 1), end = Date.UTC(y, mo, 1);
  const prog = Math.max(0, Math.min(1, (Date.now() - start) / (end - start)));
  const daysLeft = Math.max(0, Math.ceil((end - Date.now()) / 864e5));
  let out = `<div class="season"><div class="row"><span>${seasonName(season)}</span><span>还剩 ${daysLeft} 天</span></div><div class="bar"><i style="width:${(prog * 100).toFixed(0)}%"></i></div></div>`;
  const pod = (r, i) => `<div data-strat="${r.id}" class="pod ${stat[r.id] === "cert" || stat[r.id] === "prov" ? "cert" : ""}">
    <div class="top-row"><span>No.${i + 1}</span><span class="badge ${stat[r.id]}">${STATUS_TXT[stat[r.id]]}</span></div>
    <div class="nm">${esc(r.name)}</div><div class="pts">${ptsTxt(r.pts)}</div>${sparkSvg(r.series, "#d4b97f")}
    <small>${r.n ? `${r.hits} 中 / 预期 ${r.exp.toFixed(1)} · ${r.n} 场` : "还没有结算的比赛"}</small></div>`;
  out += `<div class="podium">${rows.slice(0, 2).map(pod).join("")}</div>`;
  out += `<div class="sec">${rows.slice(2).map((r, j) => {
    const i = j + 2, low = i === rows.length - 1 && r.n > 0;
    return `<div data-strat="${r.id}" class="lrow ${low ? "low" : ""}"><span class="rk">${i + 1}</span>
      <span class="nm">${esc(r.name)}<small>${low ? "降级区" : STATUS_TXT[stat[r.id]]} · ${r.n ? `${r.hits} 中 / 预期 ${r.exp.toFixed(1)} · ${r.n} 场` : "暂无"}</small></span>
      ${sparkSvg(r.series, low ? "#d8796d" : "#8a93a0")}<span class="pts">${ptsTxt(r.pts)}</span></div>`; }).join("")}</div>`;
  out += `<button class="btn wide" data-act="newstrat">+ 新建策略</button>`;
  const off = S.strategies.filter(x => x.active === false);
  if (off.length) out += `<p class="hint" style="padding:0 4px">已停用：${off.map(x => esc(x.name)).join("、")}</p>`;
  out += `<p class="hint" style="padding:0 4px">点任意一条策略看它的规则和成绩。积分 = 命中比市场预期多出的场数（运气好的单场不会让积分暴涨）。每个赛季末，前 2 名且满 ${CERT_N} 场的策略获得下赛季的认证资格；连续两个赛季垫底的被淘汰。第一个赛季还没有上赛季成绩，所以本赛季前 2 名且满 ${PROV_N} 场的先给"暂定认证"。只算 11 月 30 日起开赛的比赛。</p>`;
  return out;
}
// 今日单：未来 36 小时内、被认证策略选中的比赛
function certStrats() {
  const season = seasonOf(Date.now()) || "2026-12", stat = statusMap(season);
  const c = allStrats().filter(st => stat[st.id] === "cert" || stat[st.id] === "prov");
  return c.length ? { list: c, testing: false } : { list: STRATS.filter(st => ["split", "move", "conc"].includes(st.id)), testing: true };
}
// 与 scripts/lab.py 的 selections() 一致（日历提醒用同一套选法）
function todaySelections(now = Date.now()) {
  const C = certStrats();
  const up = Object.values(S.matches).filter(m => m.market && !result(m) && kt(m) > now && kt(m) < now + 36 * 3600e3).sort((a, b) => kt(a) - kt(b));
  const rows = [];
  for (const m of up) {
    const locked = !!S.picks[m.id];
    const sel = [];
    for (const st of C.list) {
      if (st.id === "split" && isClose(m) && !pickOf(m)) { if (!locked) sel.push({ st, t: null, you: true }); continue; }
      const t = st.pick(m); if (t) sel.push({ st, t });
    }
    if (sel.length) rows.push({ m, sel, locked });
  }
  return { C, up, rows };
}
function viewPick() {
  const { C, up, rows } = todaySelections();
  let out = `<div class="today-sum"><div><small>未来 36 小时 ${up.length} 场比赛，选中</small><br><b>${rows.length}</b> <small>场</small></div>
    <div style="text-align:right"><small>${C.testing ? "认证策略还没产生<br>先用三条新规则测试中" : `认证策略：${C.list.map(x => esc(x.name)).join("、")}`}<br>建议每注 <span class="gold-n">€${suggestStake()}</span></small></div></div>`;
  const base = location.host + location.pathname.replace(/[^/]*$/, "");
  const cal = `<div class="sec calsub"><div><b>开赛提醒</b><p>订阅到 iPhone 日历：今日单的比赛会自动出现在日历里，开赛前 2 小时提醒你。每天自动更新 4 次。</p></div>
    <a class="btn wide" href="webcal://${base}calendar.ics">订阅到日历</a>
    <p class="hint">如果点了没反应：设置 › 日历 › 账户 › 添加账户 › 其他 › 添加已订阅的日历，填入<br><span class="mono">https://${base}calendar.ics</span></p></div>`;
  if (!rows.length) return out + `<p class="empty">这段时间没有被选中的比赛。</p>` + cal;
  // 首选：选中它的策略最多，其次开赛最早
  const hero = rows.slice().sort((a, b) => b.sel.length - a.sel.length || kt(a.m) - kt(b.m))[0];
  const ordered = [hero, ...rows.filter(r => r !== hero)];
  for (const r of ordered) {
    const pills = r.sel.map(({ st, t, you }) => you ? `<span class="sp cert">${esc(st.name)} · 接近比赛，由你选</span>`
      : `<span class="sp ${C.testing ? "" : "cert"}">${esc(st.name)}${r.locked ? `<b>${sc(t)}</b>` : ""}</span>`).join("");
    const note = r.locked ? "" : `<div class="hint">先锁定或跳过你的比分，再显示策略选的比分，避免影响你的判断。</div>`;
    out += card(r.m, `${r === hero ? `<div class="hero-tag">今日首选 · ${r.sel.length} 条策略选中</div>` : ""}`, r === hero ? "hero" : "")
      .replace(/<\/div>$/, `<div class="strats">${pills}</div>${note}</div>`);
  }
  return out + cal;
}

function itemsOf(list, pick) {
  const out = [];
  for (const m of list) { const t = pick(m); if (t) out.push({ m, t, p: pScore(m.market, t), hit: same(t, result(m)) }); }
  return out;
}
function itemsFor(list, key) {
  const out = [];
  for (const m of list) {
    const t = lines(m)[key]; if (!t) continue;
    out.push({ m, t, p: pScore(m.market, t), hit: same(t, result(m)) });
  }
  return out;
}
const signed = x => `<span class="${x >= 0 ? "pos" : "neg"}">${x >= 0 ? "+" : ""}${(x * 100).toFixed(0)}%</span>`;
function overview(A) {
  const cols = [["盘口线", A.market], ["我的线", A.mine]];
  const r = (label, f) => `<tr><td>${label}</td>${cols.map(([, a]) => `<td>${a.n ? f(a) : "—"}</td>`).join("")}</tr>`;
  return `<div class="sec ov"><h3>两条线总览</h3><table>
    <tr><th></th>${cols.map(([t]) => `<th>${t}</th>`).join("")}</tr>
    ${r("命中 / 场数", a => `<b>${a.hits}</b>/${a.n}`)}
    ${r("市场预期命中", a => a.exp.toFixed(1))}
    ${r("命中率", a => pct(a.hits / a.n, 1))}
    ${r("ROI 公平", a => signed(a.roiF))}
    ${r("ROI 扣水", a => signed(a.roiB))}
    <tr><td>结论</td>${cols.map(([, a]) => { const [t, c] = verdict(a); return `<td class="vd ${c}">${t}</td>`; }).join("")}</tr>
  </table></div>`;
}
function row(label, a, b) {
  const cell = x => x.n ? `${x.hits}/${x.n}（预期 ${x.exp.toFixed(1)}）` : "—";
  return `<tr><td>${label}</td><td>${cell(a)}</td>${b ? `<td>${cell(b)}</td>` : ""}</tr>`;
}
function viewStats() {
  const all = settledList();
  const A = { market: agg(itemsFor(all, "market")), mine: agg(itemsFor(all, "mine")) };
  let out = `${overview(A)}
    <p class="hint">“市场预期”= 按 Pinnacle 概率，这条线本应命中的场数。命中数长期高于预期，才说明方法真的有效。ROI 按每场 €10 模拟：“公平”用无抽水赔率，“扣水”按博彩公司约 25% 抽水估算。</p>`;

  // 总进球对冲
  {
    const cols = [["盘口线", hedgeAgg(all, "market")], ["我的线", hedgeAgg(all, "mine")]];
    const r = (label, f) => `<tr><td>${label}</td>${cols.map(([, a]) => `<td>${a.n ? f(a) : "—"}</td>`).join("")}</tr>`;
    out += `<div class="sec ov"><h3>加总进球对冲后</h3><p>每场比分 €10，再配一注 William Hill 大/小 2.5 球，金额让对冲赢时刚好持平。盘口线自动选与比分互斥的一边；我的线按你锁定时的选择，不对冲的场次不计入。括号内为按概率的预期次数。</p><table>
      <tr><th></th>${cols.map(([t]) => `<th>${t}</th>`).join("")}</tr>
      ${r("比分命中", a => `<b>${a.hit}</b>（${a.eHit.toFixed(1)}）`)}
      ${r("对冲持平", a => `${a.even}（${a.eEven.toFixed(1)}）`)}
      ${r("全部失败", a => `${a.lose}（${a.eLose.toFixed(1)}）`)}
      ${r("总投入", a => `€${a.cost.toFixed(0)}`)}
      ${r("ROI 公平", a => signed(a.netF / a.cost))}
      ${r("ROI 扣水", a => signed(a.netB / a.cost))}
    </table></div>`;
  }

  // 按比分类型（两条线所选比分合并，同场同比分只算一次）
  const byScore = {};
  for (const m of all) {
    const seen = new Set();
    for (const k of ["market", "mine"]) {
      const t = lines(m)[k]; if (!t || seen.has(sc(t))) continue; seen.add(sc(t));
      (byScore[sc(t)] ||= []).push({ p: pScore(m.market, t), hit: same(t, result(m)) });
    }
  }
  const sr = Object.entries(byScore).sort((a, b) => b[1].length - a[1].length).slice(0, 10)
    .map(([s, it]) => row(s, agg(it))).join("");
  out += `<div class="sec"><h3>按比分类型</h3><p>某个比分长期命中少于预期，说明市场高估了它（例如检验 2-1 是否被压价）。</p>
    ${sr ? `<table><tr><th>比分</th><th>命中 / 次数</th></tr>${sr}</table>` : `<p>还没有数据。</p>`}</div>`;

  // 新规则测试
  {
    const fwd = all.filter(m => kt(m) >= TEST_FROM);
    const L = [["盘口线", m => m.market.top], ["我的线", m => pickOf(m)], ["集中盘线", concLine], ["分工线", splitLine], ["变动线", moveLine]];
    const tbl = list => `<table><tr><th></th><th>命中 / 场数（预期）</th><th>命中率</th><th>ROI</th></tr>${L.map(([n, f]) => {
      const a = agg(itemsOf(list, f));
      return `<tr><td>${n}</td><td>${a.n ? `<b>${a.hits}</b>/${a.n}（${a.exp.toFixed(1)}）` : "—"}</td><td>${a.n ? pct(a.hits / a.n, 1) : "—"}</td><td>${a.n ? signed(a.roiB) : "—"}</td></tr>`;
    }).join("")}</table>`;
    out += `<div class="sec"><h3>新规则测试</h3>
      <p>每场只买一个比分。集中盘线：只买最热门比分 ≥13% 或大小球主盘 ≤2.5 的比赛，选盘口第一名。分工线：接近的比赛（热门胜率 &lt;45%）用你的比分，其余用盘口第一名。变动线：临场前 3 名比分里，比开盘涨得最多的那个。ROI 为扣水后。</p>
      <h4>正式测试（11 月 30 日起开赛的比赛）</h4>${tbl(fwd)}
      <h4>历史回看（全部已结算比赛）</h4>${tbl(all)}
      <p>规律是从历史数据里找出来的，历史回看自然好看；只有正式测试的成绩才算数。变动线只能从 11 月 30 日起有数据。</p></div>`;
  }

  // 规则对比
  {
    const top11 = all.filter(m => same(m.market.top, [1, 1]));
    const conc = all.filter(m => m.market.top_p >= 0.12);
    const r = (label, a) => `<tr><td>${label}</td><td>${a.n ? `<b>${a.hits}</b>/${a.n}（预期 ${a.exp.toFixed(1)}）` : "—"}</td><td>${a.n ? signed(a.roiB) : "—"}</td></tr>`;
    out += `<div class="sec"><h3>规则对比</h3><p>只统计“如果当时按这条规则选”会怎样，不改变你的选法。ROI 为扣水后。</p>
      <h4>规则 1：实力接近时不选 1-1</h4><p>盘口线选到 1-1 的比赛，改选第二热门的比分。</p>
      <table><tr><th></th><th>命中 / 场数</th><th>ROI</th></tr>
      ${r("盘口线选 1-1 的场次：照选 1-1", agg(itemsOf(top11, m => m.market.top)))}
      ${r("同样场次：改选第二热门", agg(itemsOf(top11, m => topScoreExcept(m.market, [1, 1]))))}
      ${r("全部场次：盘口线", agg(itemsOf(all, m => m.market.top)))}
      ${r("全部场次：按规则 1", agg(itemsOf(all, no11)))}</table>
      <h4>规则 2：只买比分集中的比赛</h4><p>只算最热门比分概率 ≥12% 的场次（共 ${conc.length} 场），和全部场次对比。</p>
      <table><tr><th></th><th>命中 / 场数</th><th>ROI</th></tr>
      ${r("盘口线 · 集中场次", agg(itemsFor(conc, "market")))}
      ${r("盘口线 · 全部场次", agg(itemsFor(all, "market")))}
      ${r("我的线 · 集中场次", agg(itemsFor(conc, "mine")))}
      ${r("我的线 · 全部场次", agg(itemsFor(all, "mine")))}</table></div>`;
  }

  // 按集中度
  const bucket = m => m.market.top_p >= 0.12 ? "≥12%" : m.market.top_p >= 0.10 ? "10–12%" : "<10%";
  const bk = { "≥12%": [], "10–12%": [], "<10%": [] };
  for (const m of all) bk[bucket(m)].push(m);
  out += `<div class="sec"><h3>按比分集中度</h3><p>按“最热门比分的概率”分组：只买比分集中的比赛会不会更好。</p>
    <table><tr><th>集中度</th><th>盘口线</th><th>我的线</th></tr>
    ${Object.entries(bk).map(([k, l]) => row(k, agg(itemsFor(l, "market")), agg(itemsFor(l, "mine")))).join("")}</table></div>`;

  // 挑比赛
  const chosen = all.filter(m => pickOf(m));
  out += `<div class="sec"><h3>挑比赛有没有用</h3><p>同样用盘口线：Lee 选了的场次 vs 全部场次。</p>
    <table><tr><th></th><th>盘口线</th></tr>${row("Lee 选了的场次", agg(itemsFor(chosen, "market")))}${row("全部场次", A.market)}</table></div>`;

  // 系统状态
  const meta = S.meta || {}, logs = (meta.log || []).slice(-10).reverse().join("\n");
  out += `<div class="sec"><h3>系统状态</h3>
    <table><tr><td>最近运行</td><td>${meta.last_run ? fFull.format(Date.parse(meta.last_run.at)) : "—"}</td></tr>
    <tr><td>赔率接口剩余额度（本月）</td><td>${meta.credits_remaining ?? "—"} / 500</td></tr>
    <tr><td>比赛记录</td><td>${Object.keys(S.matches).length} 场</td></tr></table>
    <h4>运行日志</h4><div class="log">${esc(logs) || "—"}</div></div>`;
  return out;
}

// ---------- 详情 ----------
function openSheet(html) { const s = $("#sheet"); s.querySelector(".sheet-body").innerHTML = `<button class="close" data-act="close">×</button>` + html; s.hidden = false; }
function closeSheet() { $("#sheet").hidden = true; }

function detail(id) {
  const m = S.matches[id]; if (!m) return;
  const L = lines(m), rv = revealed(m), res = result(m), mk = m.market;
  let h = `<div class="meta"><span><span class="kick">${fFull.format(kt(m))}</span><span class="lg">${LEAGUE[m.league] || ""}</span></span></div>${boardHtml(m)}`;
  if (!mk) return openSheet(h);
  if (!rv) h += `<p class="hint">选好比分并锁定（或跳过）后，才显示比分概率和盘口线，避免影响你的判断。</p>`;
  else {
    h += chipsHtml(m);
    h += L.mine ? hedgeHtml(m, "mine", "我的线") : hedgeHtml(m, "market", "盘口线");
    h += `<h3>预期进球</h3><table><tr><th></th><th>${esc(teamZh(m.home))}</th><th>${esc(teamZh(m.away))}</th></tr>
      ${m.open && m.open.lam_h != null ? `<tr><td>开盘</td><td>${m.open.lam_h.toFixed(2)}</td><td>${m.open.lam_a.toFixed(2)}</td></tr>` : ""}
      <tr><td>现在（${esc(mk.source)}）</td><td>${mk.lam_h.toFixed(2)}</td><td>${mk.lam_a.toFixed(2)}</td></tr></table>`;
    if (mk.total) h += `<p class="hint">大小球 ${mk.total.line}：大 ${mk.total.over} / 小 ${mk.total.under}</p>`;
    const nl = [["集中盘线", concLine(m)], ["分工线", splitLine(m)], ["变动线", moveLine(m)]];
    h += `<h3>新规则在这场选的比分</h3><table>${nl.map(([n, t]) => `<tr><td>${n}</td><td>${t ? `<b>${sc(t)}</b>${res ? (same(t, res) ? ' <span class="pos">✓</span>' : "") : ""}` : '<span class="tag">本场不买</span>'}</td></tr>`).join("")}</table>`;

    const g = matrix(mk.lam_h, mk.lam_a), mx = Math.max(...g.slice(0, 6).flatMap(r => r.slice(0, 6)));
    h += `<h3>比分概率（盘口）</h3><div class="grid"><div class="ax">主\\客</div>${[0,1,2,3,4,5].map(j => `<div class="ax">${j}</div>`).join("")}`;
    for (let i = 0; i < 6; i++) {
      h += `<div class="ax">${i}</div>`;
      for (let j = 0; j < 6; j++) {
        const t = [i, j], cls = ["c", same(t, L.market) ? "mk" : "", same(t, L.mine) ? "me" : ""].join(" ");
        h += `<div class="${cls}" style="--a:${(0.08 + 0.6 * g[i][j] / mx).toFixed(2)}">${(g[i][j] * 100).toFixed(1)}</div>`;
      }
    }
    h += `</div><div class="legend">单位 %。白框 = 盘口线，金框 = 我的线。${L.mine ? `我的比分市场概率 ${pct(pScore(mk, L.mine), 1)}，公平赔率 ${(1 / pScore(mk, L.mine)).toFixed(1)}。` : ""}</div>`;
  }
  const books = Object.entries(m.books || {});
  if (books.length) {
    const best = k => Math.max(...books.map(([, x]) => x[k]));
    const bh = best("h"), bd = best("d"), ba = best("a");
    h += `<h3>各家胜平负赔率</h3><table><tr><th>庄家</th><th>主</th><th>平</th><th>客</th></tr>
      ${books.map(([k, x]) => `<tr><td>${BOOK[k] || esc(k)}</td><td class="${x.h === bh ? "best" : ""}">${x.h.toFixed(2)}</td><td class="${x.d === bd ? "best" : ""}">${x.d.toFixed(2)}</td><td class="${x.a === ba ? "best" : ""}">${x.a.toFixed(2)}</td></tr>`).join("")}</table>
      <div class="legend">金色 = 该项最高价。更新于 ${m.odds_at ? fFull.format(Date.parse(m.odds_at)) : "—"}</div>`;
  }
  openSheet(h);
}

// ---------- 策略工坊：新建 / 查看 ----------
const opt = (val, txt, cur) => `<option value="${esc(val)}"${String(val) === String(cur) ? " selected" : ""}>${esc(txt)}</option>`;
function newBuilder() { return { name: "", league: "all", conds: [{ k: "fav", op: "<", v: 0.45 }], pick: "top" }; }
function builderPreview(spec) {
  const all = Object.values(S.matches).filter(m => result(m) && m.market);
  const a = agg(itemsOf(all, customPick(spec)));
  return a;
}
function builderHtml() {
  const B = S.builder;
  const condRow = (c, i) => {
    const K = C_KINDS[c.k];
    return `<div class="crow">
      <span class="cw">${i === 0 ? "当" : "且"}</span>
      <select data-b="k" data-i="${i}" aria-label="条件">${Object.entries(C_KINDS).map(([k, x]) => opt(k, x.label, c.k)).join("")}</select>
      ${K.ops.length > 1 ? `<select data-b="op" data-i="${i}" aria-label="比较">${K.ops.map(o => opt(o, OP_TXT[o], c.op)).join("")}</select>` : ""}
      <select data-b="v" data-i="${i}" aria-label="数值">${K.vals.map(v => opt(v, K.fmt(v), c.v)).join("")}</select>
      <button class="x" data-act="bdel" data-i="${i}" aria-label="删除这个条件">×</button></div>`;
  };
  const a = builderPreview(B);
  return `<h2>新建策略</h2>
    <label class="lab" for="bname">名字</label>
    <input id="bname" type="text" maxlength="12" value="${esc(B.name)}" placeholder="例如：英冠平局线">
    <div class="sentence">
      <div class="crow"><span class="cw">在</span><select data-b="league" aria-label="联赛">${Object.entries(C_LEAGUE).map(([k, n]) => opt(k, n, B.league)).join("")}</select><span class="cw">的比赛里，</span></div>
      ${B.conds.map(condRow).join("")}
      ${B.conds.length < 4 ? `<button class="addc" data-act="badd">+ 再加一个条件</button>` : ""}
      <div class="crow"><span class="cw">买</span><select data-b="pick" aria-label="选哪个比分">${Object.entries(C_PICKS).map(([k, n]) => opt(k, n, B.pick)).join("")}</select></div>
    </div>
    <div class="sec preview"><div class="prow"><span>历史回看 · ${a.n} 场符合</span><b class="${a.roiB >= 0 ? "pos" : "neg"}">ROI ${a.n ? `${a.roiB >= 0 ? "+" : ""}${(a.roiB * 100).toFixed(0)}%` : "—"}</b></div>
      <div class="bars"><span>命中</span><i><em style="width:${a.n ? Math.min(100, a.hits / Math.max(a.hits, a.exp) * 100) : 0}%"></em></i><b>${a.hits}</b></div>
      <div class="bars"><span>预期</span><i><em class="exp" style="width:${a.n ? Math.min(100, a.exp / Math.max(a.hits, a.exp) * 100) : 0}%"></em></i><b>${a.exp.toFixed(1)}</b></div>
      <p>历史回看只供参考。保存后，只有从现在起开赛的比赛才计入它的联赛成绩。${a.n < 20 ? "符合的场次太少，结果不可靠。" : ""}</p></div>
    <button class="btn wide" data-act="bsave">保存并加入联赛</button>`;
}
function stratSheet(id) {
  const st = allStrats(true).find(x => x.id === id); if (!st) return;
  const season = seasonOf(Date.now()) || "2026-12", stat = statusMap(season);
  const row = standings(season).find(r => r.id === id);
  const hist = agg(itemsOf(Object.values(S.matches).filter(m => result(m) && m.market), st.pick));
  const fwdAll = agg(itemsOf(Object.values(S.matches).filter(m => result(m) && m.market && kt(m) >= (st.from || TEST_FROM)), st.pick));
  const r = (l, a) => `<tr><td>${l}</td><td>${a.n ? `<b>${a.hits}</b>/${a.n}（预期 ${a.exp.toFixed(1)}）` : "—"}</td><td>${a.n ? signed(a.roiB) : "—"}</td></tr>`;
  openSheet(`<h2>${esc(st.name)}</h2><p class="hint">${esc(st.rule)}</p>
    <p class="hint">身份：${st.custom && !st.active ? "已停用" : STATUS_TXT[stat[id]] || "观察"}${st.custom ? ` · 建于 ${fFull.format(st.from)}` : ""}</p>
    <table><tr><th></th><th>命中 / 场数</th><th>ROI 扣水</th></tr>
    ${r("本赛季", row || { n: 0 })}${r("正式测试累计", fwdAll)}${r("历史回看", hist)}</table>
    ${st.custom ? `<button class="btn ghost wide" data-act="${st.active ? "stoff" : "ston"}" data-id="${esc(id)}">${st.active ? "停用这条策略" : "重新启用"}</button>` : ""}`);
}

// ---------- 账本 ----------
const BOOKS = ["Paddy Power", "BoyleSports", "William Hill", "Ladbrokes", "Bet365", "Betfair", "投注站", "其他"];
function betOutcome(b) {
  const m = S.matches[b.match]; if (!m) return { state: "pending", pl: 0 };
  if (m.result && m.result.void) return { state: "void", pl: 0 };
  const res = result(m); if (!res) return { state: "pending", pl: 0 };
  const win = res[0] === b.h && res[1] === b.a;
  return { state: win ? "win" : "lose", pl: win ? b.stake * (b.odds - 1) : -b.stake, m };
}
function ledgerCalc() {
  const L = S.ledger, bets = (L.bets || []).map(b => ({ ...b, ...betOutcome(b) }));
  const done = bets.filter(b => b.state === "win" || b.state === "lose").sort((a, b) => kt(S.matches[a.match]) - kt(S.matches[b.match]));
  let bal = +L.bankroll || 0, peak = bal, dd = 0; const curve = [bal];
  let staked = 0, sim = 0;
  for (const b of done) {
    bal += b.pl; curve.push(bal); peak = Math.max(peak, bal); dd = Math.min(dd, bal - peak); staked += b.stake;
    const m = S.matches[b.match], p = m.market ? pScore(m.market, [b.h, b.a]) : 0;
    if (b.state === "win" && p > 0) sim += b.stake * (Math.max(1.01, (1 / p) * (1 - MARGIN)) - 1); else sim -= b.stake;
  }
  const pending = bets.filter(b => b.state === "pending");
  const open = pending.reduce((x, b) => x + b.stake, 0);
  return { bets, done, bal, curve, dd, roi: staked ? (bal - L.bankroll) / staked : 0, simRoi: staked ? sim / staked : 0, staked, pending, open };
}
function suggestStake() { const c = ledgerCalc(); return Math.max(1, Math.round((c.bal - c.open) * 0.015)); }
function curveSvg(curve, base) {
  if (curve.length < 2) return `<p class="empty" style="padding:28px 0">结算了下注后，这里显示资金曲线。</p>`;
  const lo = Math.min(...curve), hi = Math.max(...curve), span = hi - lo || 1, W = 326, H = 120;
  const xy = curve.map((v, i) => [i / (curve.length - 1) * W, 8 + (1 - (v - lo) / span) * (H - 16)]);
  const pts = xy.map(p => p.map(n => n.toFixed(1)).join(",")).join(" ");
  const yb = (8 + (1 - (base - lo) / span) * (H - 16)).toFixed(1), last = xy[xy.length - 1];
  return `<svg class="curve" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="资金曲线，从 €${base} 到 €${curve[curve.length - 1].toFixed(0)}">
    <line x1="0" y1="${yb}" x2="${W}" y2="${yb}" stroke="#2a313b" stroke-dasharray="3 5"/>
    <polygon fill="rgba(212,185,127,.10)" points="0,${H} ${pts} ${W},${H}"/>
    <polyline fill="none" stroke="#d4b97f" stroke-width="2" vector-effect="non-scaling-stroke" points="${pts}"/>
    <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3.5" fill="#d4b97f"/></svg>`;
}
const euro = x => `${x < 0 ? "−" : ""}€${Math.abs(x).toFixed(x % 1 ? 2 : 0)}`;
function viewLedger() {
  const L = S.ledger, c = ledgerCalc(), pl = c.bal - L.bankroll;
  let out = `<div class="bal"><small>本金（起始 €${L.bankroll}${c.open ? ` · 未结算 €${c.open}` : ""}）</small>
    <div><b>€${c.bal.toFixed(0)}</b>${c.done.length ? `<span class="chip-pl ${pl >= 0 ? "pos" : "neg"}">${pl >= 0 ? "+" : "−"}€${Math.abs(pl).toFixed(0)}</span>` : ""}</div></div>
    <div class="sec">${curveSvg(c.curve, L.bankroll)}<div class="axis"><span>第一注</span><span>最大回撤 <span class="neg">${c.dd ? euro(Math.round(c.dd)) : "€0"}</span></span><span>现在</span></div></div>
    <div class="kpis"><div class="sec"><small>模拟 ROI</small><b>${c.staked ? signed(c.simRoi) : "—"}</b><small>同样的注，按 25% 抽水估算</small></div>
      <div class="sec gold"><small>真实 ROI</small><b>${c.staked ? signed(c.roi) : "—"}</b><small>按你实际拿到的赔率</small></div></div>`;
  const last30 = c.done.slice(-30);
  out += `<div class="sec"><div class="prow"><span>${last30.length ? `近 ${last30.length} 注` : "还没有结算的下注"}</span><span class="hint" style="margin:0"><i class="dot win"></i> 中 <i class="dot"></i> 未中</span></div>
    ${last30.length ? `<div class="dots">${last30.map(b => `<i class="dot ${b.state === "win" ? "win" : ""}"></i>`).join("")}</div>` : ""}
    ${last30.length ? `<p class="hint">${last30.filter(b => b.state === "win").length} 注中 · 下一注建议 €${suggestStake()}（当前本金的 1.5%）</p>` : `<p class="hint">建议每注 €${suggestStake()}（当前本金的 1.5%）。比分盘波动很大，单注不要超过本金的 2%。</p>`}</div>
    <button class="btn wide" data-act="newbet">记一注：填实际赔率</button>`;
  const list = c.bets.slice().sort((a, b) => (b.at || "").localeCompare(a.at || "")).slice(0, 15);
  if (list.length) out += `<div class="sec">${list.map(b => {
    const m = S.matches[b.match], name = m ? `${esc(m.home)} v ${esc(m.away)}` : "（比赛已不在记录中）";
    const st = b.state === "win" ? `<span class="pos">+${euro(b.pl)}</span>` : b.state === "lose" ? `<span class="neg">−€${b.stake}</span>` : b.state === "void" ? "退回" : "待结算";
    return `<div class="brow"><span class="nm">${name}<small>${esc(b.strat_name || "")} · ${esc(b.book)} · €${b.stake} @ ${(+b.odds).toFixed(2)}</small></span>
      <b>${b.h}-${b.a}</b><span class="pl">${st}${b.state === "pending" ? `<button class="x" data-act="betdel" data-id="${esc(b.id)}" aria-label="删除这注">×</button>` : ""}</span></div>`; }).join("")}</div>`;
  out += `<button class="btn ghost wide" data-act="bankroll">设置起始本金</button>`;
  return out;
}
function betCandidates() {
  const now = Date.now();
  return Object.values(S.matches).filter(m => m.market && !result(m) && kt(m) > now - 6 * 3600e3 && kt(m) < now + 48 * 3600e3).sort((a, b) => kt(a) - kt(b));
}
function betSheet() {
  const D = S.betDraft, ms = betCandidates();
  if (!ms.length) return openSheet(`<h2>记一注</h2><p class="hint">现在没有可以记录的比赛（开赛前 48 小时到开赛后 6 小时之间）。</p>`);
  if (!D.match || !S.matches[D.match]) D.match = ms[0].id;
  const m = S.matches[D.match], C = certStrats().list;
  const stOpts = [...allStrats(), { id: "free", name: "自己判断" }];
  if (!D.strat) D.strat = C[0] ? C[0].id : "free";
  if (D.h == null) { const st = allStrats().find(x => x.id === D.strat), t = st ? st.pick(m) : null; [D.h, D.a] = t || pickOf(m) || [1, 1]; }
  const p = pScore(m.market, [D.h, D.a]);
  openSheet(`<h2>记一注</h2>
    <label class="lab" for="bm">比赛</label><select id="bm" data-bet="match">${ms.map(x => opt(x.id, `${fTime.format(kt(x))} ${LEAGUE[x.league] || ""} · ${x.home} v ${x.away}`, D.match)).join("")}</select>
    <label class="lab" for="bs">按哪条策略</label><select id="bs" data-bet="strat">${stOpts.map(x => opt(x.id, x.name, D.strat)).join("")}</select>
    <div class="score-in" style="margin:14px 0 4px"><div class="stepper"><button data-act="bdec" data-i="0" aria-label="主队减一">−</button><b>${D.h}</b><button data-act="binc" data-i="0" aria-label="主队加一">+</button></div>
      <span class="colon">:</span><div class="stepper"><button data-act="bdec" data-i="1" aria-label="客队减一">−</button><b>${D.a}</b><button data-act="binc" data-i="1" aria-label="客队加一">+</button></div></div>
    <p class="hint" style="text-align:center">市场概率 ${pct(p, 1)} · 公平赔率 ${p ? (1 / p).toFixed(1) : "—"}</p>
    <div class="two"><div><label class="lab" for="bo">实际赔率</label><input id="bo" type="text" inputmode="decimal" value="${esc(D.odds || "")}" placeholder="例如 7.5"></div>
      <div><label class="lab" for="bk">金额 €</label><input id="bk" type="text" inputmode="decimal" value="${esc(D.stake || suggestStake())}"></div></div>
    <label class="lab" for="bb">在哪里下的</label><select id="bb" data-bet="book">${BOOKS.map(x => opt(x, x, D.book || BOOKS[0])).join("")}</select>
    <button class="btn wide" data-act="betsave">保存这一注</button>`);
}
const num = x => parseFloat(String(x).replace(",", "."));

// ---------- 登录 ----------
function accountSheet() {
  if (S.token) {
    openSheet(`<h2>已登录</h2><p class="hint">仓库：${esc(S.repo)}</p><p class="hint">令牌只保存在这台手机的浏览器里。</p>
      <button class="btn ghost" data-act="logout">退出登录</button>`);
    return;
  }
  openSheet(`<h2>登录</h2>
    <p class="hint">粘贴你在 GitHub 生成的访问令牌（只授权 duvaro-pro 仓库的 Contents 读写）。令牌只保存在这台手机上。</p>
    <input id="tok" type="password" placeholder="github_pat_…" autocomplete="off">
    <input id="repo" type="text" value="${esc(S.repo)}" placeholder="用户名/duvaro-pro">
    <button class="btn" data-act="login">登录</button>`);
}
async function login() {
  const tok = $("#tok").value.trim(), repo = $("#repo").value.trim();
  if (!tok) return toast("请粘贴令牌");
  const old = [S.token, S.repo]; S.token = tok; S.repo = repo;
  const r = await gh("").catch(() => null);
  if (!r || !r.ok) { [S.token, S.repo] = old; return toast(`令牌无效或无权访问 ${repo}`); }
  const j = await r.json();
  if (!j.permissions || !j.permissions.push) { [S.token, S.repo] = old; return toast("这个令牌没有写入权限（Contents 需选 Read and write）"); }
  lsSet("duvaro_token", tok); lsSet("duvaro_repo", repo);
  closeSheet(); toast("登录成功"); loadAll();
}

// ---------- 事件 ----------
document.addEventListener("click", async e => {
  const sb = e.target.closest("[data-sub]");
  if (sb) { S.sub = sb.dataset.sub; render(); window.scrollTo(0, 0); return; }
  const stEl = e.target.closest("[data-strat]");
  if (stEl) return stratSheet(stEl.dataset.strat);
  const lgb = e.target.closest("[data-league]");
  if (lgb) { S.league = lgb.dataset.league; lsSet("duvaro_league", S.league); render(); return; }
  const tab = e.target.closest(".tabs button");
  if (tab) { S.tab = tab.dataset.tab; render(); window.scrollTo(0, 0); return; }
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (e.target.id === "account") return accountSheet();
  if (e.target.id === "sheet" || act === "close") return closeSheet();
  if (act === "login") return login();
  if (act === "newstrat") { if (!S.token) return toast("请先登录"); S.builder = newBuilder(); return openSheet(builderHtml()); }
  if (act === "badd") { builderSync(); S.builder.conds.push({ k: "total", op: "<=", v: 2.5 }); return openSheet(builderHtml()); }
  if (act === "bdel") { builderSync(); S.builder.conds.splice(+e.target.dataset.i, 1); return openSheet(builderHtml()); }
  if (act === "bsave") {
    builderSync(); const B = S.builder, name = B.name.trim();
    if (!name) return toast("给策略起个名字");
    if (allStrats(true).some(x => x.name === name)) return toast("已经有同名的策略");
    if (S.strategies.filter(x => x.active !== false).length >= 12) return toast("最多 12 条自建策略，先停用一条");
    const spec = { id: "c" + Date.now().toString(36), name, created_at: new Date().toISOString(), active: true, league: B.league, conds: B.conds, pick: B.pick };
    e.target.disabled = true;
    try { const j = await saveJson("data/strategies.json", cur => ({ list: [...(cur.list || []), spec] }), { list: [] }); S.strategies = j.list; closeSheet(); toast("已保存，从现在起计入联赛"); render(); }
    catch (err) { toast(err.message); e.target.disabled = false; }
    return;
  }
  if (act === "stoff" || act === "ston") {
    const id = e.target.dataset.id, on = act === "ston";
    if (!on && !confirm("停用后它不再参加联赛，也不进今日单。确定？")) return;
    try { const j = await saveJson("data/strategies.json", cur => ({ list: (cur.list || []).map(x => x.id === id ? { ...x, active: on } : x) }), { list: [] }); S.strategies = j.list; closeSheet(); toast(on ? "已重新启用" : "已停用"); render(); }
    catch (err) { toast(err.message); }
    return;
  }
  if (act === "newbet") { if (!S.token) return toast("请先登录"); S.betDraft = {}; return betSheet(); }
  if (act === "binc" || act === "bdec") { betSync(); const i = +e.target.closest("[data-i]").dataset.i, D = S.betDraft, k = i ? "a" : "h"; D[k] = Math.max(0, Math.min(9, D[k] + (act === "binc" ? 1 : -1))); return betSheet(); }
  if (act === "betsave") {
    betSync(); const D = S.betDraft, odds = num(D.odds), stake = num(D.stake);
    if (!(odds > 1 && odds < 1000)) return toast("请填实际赔率（小数，例如 7.5）");
    if (!(stake > 0 && stake < 100000)) return toast("请填金额");
    const m = S.matches[D.match], st = allStrats().find(x => x.id === D.strat);
    if (!confirm(`记录：${m.home} ${D.h}-${D.a} ${m.away}\n€${stake} @ ${odds}（${D.book || BOOKS[0]}）`)) return;
    const bet = { id: "b" + Date.now().toString(36), match: D.match, strat: D.strat, strat_name: st ? st.name : "自己判断", h: D.h, a: D.a, odds, stake, book: D.book || BOOKS[0], at: new Date().toISOString() };
    try { S.ledger = await saveJson("data/ledger.json", cur => ({ bankroll: cur.bankroll ?? 500, ...cur, bets: [...(cur.bets || []), bet] }), { bankroll: 500, bets: [] }); closeSheet(); toast("已记录"); render(); }
    catch (err) { toast(err.message); }
    return;
  }
  if (act === "betdel") {
    const id = e.target.dataset.id; if (!confirm("删除这一注？")) return;
    try { S.ledger = await saveJson("data/ledger.json", cur => ({ ...cur, bets: (cur.bets || []).filter(b => b.id !== id || betOutcome(b).state !== "pending") }), { bankroll: 500, bets: [] }); toast("已删除"); render(); }
    catch (err) { toast(err.message); }
    return;
  }
  if (act === "bankroll") {
    if (!S.token) return toast("请先登录");
    const v = prompt("起始本金（€）", S.ledger.bankroll); if (v == null) return;
    const n = num(v); if (!(n > 0)) return toast("请输入大于 0 的数字");
    try { S.ledger = await saveJson("data/ledger.json", cur => ({ bets: [], ...cur, bankroll: n }), { bankroll: 500, bets: [] }); toast("已更新"); render(); }
    catch (err) { toast(err.message); }
    return;
  }
  if (act === "logout") { lsSet("duvaro_token", null); S.token = null; closeSheet(); toast("已退出"); return loadAll(); }
  const cardEl = e.target.closest(".card");
  if (!cardEl) return;
  const id = cardEl.dataset.id, m = S.matches[id];
  if (act === "inc" || act === "dec") {
    const i = +e.target.closest("[data-i]").dataset.i, d = (S.draft[id] ||= [0, 0]);
    d[i] = Math.max(0, Math.min(9, d[i] + (act === "inc" ? 1 : -1)));
    cardEl.querySelectorAll(".stepper b").forEach((b, k) => (b.textContent = d[k])); // 只改数字，不重画页面
    const hp = cardEl.querySelector(".hedge-pick"); if (hp) hp.outerHTML = hedgePickerHtml(m, d); // 对冲默认边随比分更新
    return;
  }
  if (act === "hedge") {
    S.hedgeDraft[id] = e.target.closest("[data-side]").dataset.side;
    const hp = cardEl.querySelector(".hedge-pick"); if (hp) hp.outerHTML = hedgePickerHtml(m, S.draft[id] || [0, 0]);
    return;
  }
  if (act === "lock" || act === "skip") {
    if (Date.now() >= kt(m)) return toast("已经开赛，不能再选");
    const d = S.draft[id] || [0, 0];
    const side = pickSide(m, d), hOdds = side !== "none" ? whOdds(m, side) : null;
    const hTxt = side === "none" ? "不对冲" : `对冲 ${SIDE[side]} €${(STAKE / (hOdds - 1)).toFixed(2)}（${hOdds.toFixed(2)}）`;
    const ok = act === "lock" ? confirm(`锁定 ${m.home} ${d[0]} : ${d[1]} ${m.away}？\n${hTxt}\n锁定后不能修改。`) : confirm("跳过这场？跳过后不能再选。");
    if (!ok) return;
    const btns = cardEl.querySelectorAll(".btn"); btns.forEach(b => (b.disabled = true));
    try {
      await savePick(id, act === "lock" ? { h: d[0], a: d[1], hedge: side, hedge_odds: hOdds, hedge_book: hOdds ? HEDGE_BOOK : null, locked_at: new Date().toISOString() } : { skip: true, locked_at: new Date().toISOString() });
      toast(act === "lock" ? "已锁定，系统答案已揭晓" : "已跳过");
    } catch (err) { toast(err.message || "保存失败"); }
    render(); return;
  }
  detail(id);
});
function builderSync() { const n = $("#bname"); if (n && S.builder) S.builder.name = n.value; }
function betSync() { const D = S.betDraft; if (!D) return; const o = $("#bo"), k = $("#bk"); if (o) D.odds = o.value; if (k) D.stake = k.value; }
document.addEventListener("change", e => {
  const b = e.target.dataset.b, bt = e.target.dataset.bet;
  if (b && S.builder) {
    builderSync(); const B = S.builder, i = +e.target.dataset.i, v = e.target.value;
    if (b === "league" || b === "pick") B[b] = v;
    else if (b === "k") { const K = C_KINDS[v]; B.conds[i] = { k: v, op: K.ops[0], v: K.vals[Math.floor(K.vals.length / 2)] }; }
    else if (b === "op") B.conds[i].op = v;
    else if (b === "v") B.conds[i].v = isNaN(+v) ? v : +v;
    openSheet(builderHtml());
  }
  if (bt && S.betDraft) {
    betSync(); const D = S.betDraft; D[bt] = e.target.value;
    if (bt === "match" || bt === "strat") { D.h = null; D.a = null; }
    betSheet();
  }
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) loadAll(); });
loadAll();
