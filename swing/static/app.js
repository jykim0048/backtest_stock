/* 스윙 모의투자 대시보드 — swing/server.py API 만 읽는다(표시 전용). 디자인은 backtest_stock 메인 대시보드 양식. */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  // 청산 사유 — 2026-09-29 부터 목표가·만기는 재판별 후 매도(review_*), target/expiry 는 이전 기록 호환
  var REASON = { fut_none: "선물 미상장 환매", margin: "담보 부족 반대매매", stop: "손절", stop_gap: "갭 손절(시가)", review_target: "목표 후 매도", review_expiry: "만기 후 매도",
    max_hold: "최대 보유", pm_sell: "PM 매도", cash: "현금 확보", target: "목표가", expiry: "보유 만기",
    switch: "스위칭", livepm_exit: "Live PM 청산", livepm_trim: "Live PM 축소" };
  var SW_TIER = { A: "손실 정리", B: "정체", C: "소폭 손익", D: "승자 초과분" };   // 스위칭 4등급(2026-11-03, 체결 기록 swA~swD)
  var REVIEW_ACT = { sell: ["sell-next", "매도 예약"], sell_fallback: ["sell-next", "판단 실패 → 원 규칙대로 매도"],
    hold_updated: ["ext", "계속 보유 · 가격 갱신"], hold: ["hold-ok", "계속 보유"] };
  var KIND_TXT = { fill_stop: "체결일 손절", target: "목표 도달", expiry: "보유 만기", extended: "연장 재판별", signal: "신호" };
  var STATUS = { filled: "체결", cancelled: "취소", skipped: "스킵", open: "대기" };
  // Short 청산 라벨 — 매도 → 환매(2026-09-29)
  function reasonTxt(r, side) {
    var t = REASON[r] || r;
    return side === "short" ? String(t).replace("PM 매도", "PM 환매").replace("후 매도", "후 환매") : t;
  }
  function tradeReason(t) {
    var m = t.reason === "switch" && /\bsw([A-D])\b/.exec(t.note || "");
    return m ? "스위칭 " + m[1] + " · " + SW_TIER[m[1]] : reasonTxt(t.reason, t.side);
  }
  var SIG_ORDER = ["동반강세", "수급유입", "수급이탈", "동반약세"];
  var SIG_C = { "동반강세": "var(--sig-strong)", "수급유입": "var(--sig-inflow)", "수급이탈": "var(--sig-outflow)", "동반약세": "var(--sig-weak)" };
  var SIG_SUB = { "동반강세": "추세 지속형 상방", "수급유입": "초기 유입형 상방", "수급이탈": "상승 후 약화 · Short 후보 · Long 매도 검토", "동반약세": "약세 지속형 하방 · Short 후보 · Long 매도 검토" };
  // 판단 원문 = 스킬 종합 리포트(complete_report.md)와 같은 I~V 단계 묶음. 수집 정보는 부록(스킬은 사용자 보고에만 표시)
  var ROLE_GROUPS = [
    ["I. 애널리스트 리포트", [["market", "I-1. Market Analyst · 기술적 분석"], ["sentiment", "I-2. Sentiment Analyst · 심리"],
      ["news", "I-3. News Analyst · 뉴스·공시"], ["fundamentals", "I-4. Fundamentals Analyst · 펀더멘털"],
      ["flow", "I-5. Flow Analyst · 수급"]]],
    ["II. 강세·약세 토론과 Research Manager", [["debate", "II-1. 강세·약세 토론"], ["research_manager", "II-2. Research Manager"]]],
    ["III. Trader", [["trader", "Trader"]]],
    ["IV. 리스크 토론", [["risk_debate", "공격 → 보수 → 중립"]]],
    ["V. Portfolio Manager", [["pm", "Portfolio Manager"]]],
    ["부록 · 수집 정보", [["peers", "해외 비교기업"], ["ca", "예탁원 CA 일정(원자료)"], ["collect", "수집 상태"]]]];

  function HOLD_N() { return (S.config && S.config.holdDays) || 5; }
  var S = { summary: null, positions: [], trades: [], equity: [], config: null, held: {} };

  function api(path) {
    return fetch(path, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error(path + " " + r.status);
      return r.json();
    });
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  // 판단 원문 마크다운 → HTML. LLM 출력이라 먼저 esc 하고 허용 문법(제목·표·목록·인용·굵게·코드·구분선)만 태그로 바꾼다
  function mdInline(s) {
    return esc(s).replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\s][^*]*)\*(?!\*)/g, "$1<em>$2</em>");
  }
  function md(src) {
    var lines = String(src == null ? "" : src).replace(/\r/g, "").split("\n"), out = [], i = 0, para = [];
    var cells = function (l) { return l.trim().replace(/^\||\|$/g, "").split("|").map(function (c) { return c.trim(); }); };
    var isSep = function (l) { return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l); };
    function flush() { if (para.length) { out.push("<p>" + para.map(mdInline).join("<br>") + "</p>"); para = []; } }
    while (i < lines.length) {
      var l = lines[i], m;
      if (!l.trim()) { flush(); i++; continue; }
      if (/^```/.test(l)) {
        flush(); var code = []; i++;
        while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
        out.push("<pre><code>" + esc(code.join("\n")) + "</code></pre>"); i++; continue;
      }
      if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) {
        flush(); var lv = Math.min(m[1].length + 2, 6);   // 대화상자 안이라 h3~h6 로 낮춤
        out.push("<h" + lv + ">" + mdInline(m[2]) + "</h" + lv + ">"); i++; continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { flush(); out.push("<hr>"); i++; continue; }
      if (l.indexOf("|") >= 0 && i + 1 < lines.length && isSep(lines[i + 1])) {
        flush(); var head = cells(l), rows = []; i += 2;
        while (i < lines.length && lines[i].indexOf("|") >= 0 && lines[i].trim()) rows.push(cells(lines[i++]));
        out.push('<div class="md-table"><table><thead><tr>' + head.map(function (c) { return "<th>" + mdInline(c) + "</th>"; }).join("") +
          "</tr></thead><tbody>" + rows.map(function (r) {
            return "<tr>" + r.map(function (c) { return "<td>" + mdInline(c) + "</td>"; }).join("") + "</tr>";
          }).join("") + "</tbody></table></div>");
        continue;
      }
      if (/^\s*>/.test(l)) {
        flush(); var q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ""));
        out.push("<blockquote>" + md(q.join("\n")) + "</blockquote>"); continue;
      }
      if ((m = /^\s*([-*+]|\d+[.)])\s+/.exec(l))) {
        flush(); var ol = /\d/.test(m[1]), items = [];
        while (i < lines.length && (m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i])) && /\d/.test(m[2]) === ol) {
          items.push((m[1].length >= 2 ? '<li class="sub">' : "<li>") + mdInline(m[3]) + "</li>"); i++;
        }
        out.push((ol ? "<ol>" : "<ul>") + items.join("") + (ol ? "</ol>" : "</ul>")); continue;
      }
      para.push(l); i++;
    }
    flush();
    return out.join("");
  }
  function won(v) { return v == null ? "—" : Math.round(v).toLocaleString("ko-KR"); }
  function eok(v) { return v == null ? "—" : (v / 1e8).toFixed(2) + "억"; }
  function pctTxt(v, d) { return v == null ? "—" : (v > 0 ? "+" : "") + Number(v).toFixed(d == null ? 2 : d) + "%"; }
  function pct(v, d) { return '<span class="num ' + (v > 0 ? "up" : v < 0 ? "down" : "") + '">' + pctTxt(v, d) + "</span>"; }
  function pnlBadge(v, suffix) {
    var cls = v > 0 ? "profit" : v < 0 ? "loss" : "none";
    return '<span class="pnl-badge ' + cls + '">' + (v > 0 ? "▲ " : v < 0 ? "▼ " : "") + suffix + "</span>";
  }
  function sig(s) { return s ? '<span class="sig s-' + esc(s) + '">' + esc(s) + "</span>" : ""; }
  // 판단 원문은 행(셀) 클릭으로 연다 — table() 의 {key, cells} 행(2026-09-29)
  function stock(name, code, sub, key, tag) {
    var nm = '<span class="stock-name">' + esc(name) + "</span>";
    return '<div class="stock-info"><span class="name-row">' + nm + (tag || "") + '</span><span class="stock-code">' +
      esc(code) + (sub ? " · " + sub : "") + "</span></div>";
  }
  function testTag(x) { return x && x.demo ? '<span class="test-tag">TEST</span>' : ""; }
  function levels(e, s, t) {
    return '<div class="levels">' +
      '<div class="param"><span class="param-label">진입</span><span class="param-value entry">' + won(e) + "</span></div>" +
      '<div class="param"><span class="param-label">손절</span><span class="param-value stop">' + won(s) + "</span></div>" +
      '<div class="param"><span class="param-label">목표</span><span class="param-value target">' + (t ? won(t) : "—") + "</span></div></div>";
  }
  function rating(r, err) {
    if (err) return '<span class="rating err">실패</span>';
    var cls = /^(Buy|Overweight)$/.test(r) ? "buy" : /^(Sell|Underweight)$/.test(r) ? "sell" : "";
    return '<span class="rating ' + cls + '">' + esc(r || "—") + "</span>";
  }
  function table(el, head, rows, empty) {
    var h = "<thead><tr>" + head.map(function (c) { return '<th class="' + (c[1] || "") + '">' + c[0] + "</th>"; }).join("") + "</tr></thead><tbody>";
    h += rows.length ? rows.map(function (r) {
      if (Array.isArray(r)) return "<tr>" + r.join("") + "</tr>";
      return "<tr" + (r.key ? ' data-key="' + esc(r.key) + '" title="판단 원문 보기"' : "") + ">" + r.cells.join("") + "</tr>";
    }).join("")
      : '<tr class="empty"><td colspan="' + head.length + '">' + empty + "</td></tr>";
    el.innerHTML = h + "</tbody>";
  }
  function td(v, cls) { return '<td class="' + (cls || "") + '">' + v + "</td>"; }
  function wpct(w) { return w == null ? "—" : (w * 100).toFixed(1) + "%"; }   // 포트폴리오 비중(0~1 → %) — pct(수익률 %)와 이름 분리(2026-10-18 덮어쓰기 버그)
  function nextWeekday(iso) {                                   // 휴장일 미반영 근사(구 런 폴백)
    if (!iso) return "";
    var d = new Date(iso + "T00:00:00"); d.setDate(d.getDate() + 1);
    while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
    // 로컬 날짜로 포맷(2026-10-16 수정: toISOString 은 UTC 라 KST 에서 하루 앞당겨졌음)
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function setCount(id, n) { $(id).textContent = n ? n : ""; }

  // ── 탭 ──
  document.querySelectorAll(".main-tab").forEach(function (b) {
    b.addEventListener("click", function () {
      document.querySelectorAll(".main-tab").forEach(function (x) { x.classList.toggle("active", x === b); });
      document.querySelectorAll(".tab-pane").forEach(function (p) { p.classList.toggle("active", p.id === "pane-" + b.dataset.tab); });
      try { localStorage.setItem("swing.tab", b.dataset.tab); } catch (e) { /* 저장 불가 무시 */ }
      if (b.dataset.tab === "report" && S.summary) renderReport();
    });
  });
  try {
    var saved = localStorage.getItem("swing.tab");
    var btn = saved && document.querySelector('.main-tab[data-tab="' + saved + '"]');
    if (btn) btn.click();
  } catch (e) { /* 무시 */ }

  // ── 헤더·계좌 ──
  function renderHeader(s) {
    var lr = s.lastRun, dot = $("run-dot");
    if (!lr) { dot.className = "status-dot idle"; $("run-status").textContent = "실행 기록 없음"; }
    else {
      dot.className = "status-dot" + ((lr.notes || []).length || lr.skip ? " warn" : "");
      $("run-status").textContent = "최근 실행 " + lr.date + (lr.finishedAt ? " " + lr.finishedAt.slice(11, 16) : "");
    }
    $("agent-status").textContent = lr && lr.agent ? "판단 엔진 " + lr.agent : "판단 엔진 —";
  }
  // ── 실행 진행률(daily.Progress) — 실행 중이면 헤더에 n/N·마지막 판단, 30초마다 갱신, 끝나면 새로고침 ──
  var PROG_STALE_MIN = 20;                     // 이 시간 넘게 갱신이 없으면 중단된 것으로 표시
  var progWasRunning = false, progTimer = null;
  function progAgeMin(p) {
    var t = Date.parse(p && (p.updatedAt || p.startedAt));
    return isNaN(t) ? 1e9 : (Date.now() - t) / 60000;
  }
  function progressText(p) {
    var ph = { settle: "정산", review: "청산 검토", long: "Long 판단", short: "Short 판단" }[p.phase] || "";
    var t = "실행 중 " + p.date + " · " + (p.total ? p.done + "/" + p.total : ph || "준비");
    if (p.last) t += " · 마지막 " + p.last.name + " " + (p.last.error ? "실패" : (p.last.rating || "")) +
      (p.last.side === "short" ? "(Short)" : "");
    return t;
  }
  function pollProgress() {
    clearTimeout(progTimer);
    api("/api/swing/progress").then(function (p) {
      var lr = S.summary && S.summary.lastRun;
      var running = p && p.status === "running";
      if (running && progAgeMin(p) > PROG_STALE_MIN) {
        $("run-dot").className = "status-dot warn";
        $("run-status").textContent = "실행 응답 없음 " + p.date + " · " + p.done + "/" + p.total + " (" + Math.round(progAgeMin(p)) + "분째 갱신 없음)";
        running = false;
      } else if (running) {
        $("run-dot").className = "status-dot run";
        $("run-status").textContent = progressText(p);
        $("run-status").title = "시작 " + (p.startedAt || "").slice(11, 16) + " · 갱신 " + (p.updatedAt || "").slice(11, 16);
      } else if (p && p.status === "failed" && (!lr || p.date >= lr.date)) {
        $("run-dot").className = "status-dot warn";
        $("run-status").textContent = "실행 실패 " + p.date + " · " + (p.error || "");
      }
      if (progWasRunning && !running && p && p.status === "done") { location.reload(); return; }
      progWasRunning = running;
      if (running) progTimer = setTimeout(pollProgress, 30000);
    }).catch(function () { /* 진행률은 보조 정보 — 실패해도 무시 */ });
  }

  // ── 계좌 현황: 평가액(원) · 기간 수익률(YTD/3M/1M/1W) · 포트폴리오 평가 지표(2026-09-29) ──
  // 일별 평가액(equity 행) 기준. 기간 시작 전 기록이 없으면 운용 시작(초기 자본) 대비로 계산하고 *로 표시.
  function periodReturn(rows, cap, days, ytd) {
    if (!rows.length) return null;
    var last = rows[rows.length - 1], ref = new Date(last.date + "T00:00:00");
    var start = ytd ? new Date(ref.getFullYear(), 0, 1) : new Date(ref.getTime() - days * 864e5);
    var startIso = start.getFullYear() + "-" + ("0" + (start.getMonth() + 1)).slice(-2) + "-" + ("0" + start.getDate()).slice(-2);
    var base = null;
    for (var i = rows.length - 1; i >= 0; i--) {
      if (rows[i].date < startIso) { base = rows[i].equity; break; }  // 기간 시작 직전 마지막 평가액
    }
    var since = base == null;
    return { v: ((last.equity / (since ? cap : base)) - 1) * 100, since: since };
  }
  // 당일 수익률(2026-11-05) — 마지막 평가액(장중이면 Live) ÷ 직전 영업일 종가 평가액 − 1. 첫날이면 초기 자본 대비.
  function dayReturn(rows, cap) {
    if (!rows.length) return null;
    var last = rows[rows.length - 1], prev = rows.length > 1 ? rows[rows.length - 2].equity : cap;
    if (!prev) return null;
    return { v: (last.equity / prev - 1) * 100, amt: last.equity - prev, date: last.date, live: !!last.live };
  }
  function riskMetrics(rows, cap) {
    var eq = [cap].concat(rows.map(function (r) { return r.equity; }));
    var rets = [];
    for (var i = 1; i < eq.length; i++) rets.push(eq[i] / eq[i - 1] - 1);
    var n = rets.length;
    if (n < 2) return { n: n };
    var mean = rets.reduce(function (a, b) { return a + b; }, 0) / n;
    var sd = Math.sqrt(rets.reduce(function (a, r) { return a + (r - mean) * (r - mean); }, 0) / (n - 1));
    var dn = Math.sqrt(rets.reduce(function (a, r) { return a + Math.min(r, 0) * Math.min(r, 0); }, 0) / n);
    var peak = eq[0], mdd = 0, pkI = 0, ddFrom = null, ddTo = null;
    for (var j = 1; j < eq.length; j++) {
      if (eq[j] > peak) { peak = eq[j]; pkI = j; }
      var dd = eq[j] / peak - 1;
      if (dd < mdd) { mdd = dd; ddFrom = pkI; ddTo = j; }
    }
    var dates = ["시작"].concat(rows.map(function (r) { return r.date.slice(5); }));
    var total = eq[eq.length - 1] / eq[0] - 1, ann = Math.pow(1 + total, 252 / n) - 1;
    return { n: n, sharpe: sd > 0 ? mean / sd * Math.sqrt(252) : null, sortino: dn > 0 ? mean / dn * Math.sqrt(252) : null,
      vol: sd * Math.sqrt(252) * 100, mdd: mdd * 100, mddSpan: ddFrom == null ? "" : dates[ddFrom] + " 고점 → " + dates[ddTo] + " 저점",
      calmar: mdd < 0 ? ann / -mdd : null, curDD: (eq[eq.length - 1] / peak - 1) * 100,
      // VaR 95% 1일(2026-11-06) — 모수적 = 1.645σ − μ(일간), 역사적 = 일간 수익률 하위 5% 분위(선형 보간). 손실을 양수 %로
      var95: (1.645 * sd - mean) * 100, var95h: -pctile(rets, 0.05) * 100 };
  }
  function pctile(a, p) {
    var s = a.slice().sort(function (x, y) { return x - y; }), i = p * (s.length - 1), lo = Math.floor(i);
    return s.length ? s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo) : 0;
  }
  // 장중(정산 전)이면 오늘 장중 평가액을 마지막 점으로 붙인다(2026-11-03) — 기간 수익률·현재 낙폭·추이 그래프용.
  // Sharpe·Sortino·변동성·MDD 는 하루가 덜 끝난 값이 섞이지 않게 종가 행만
  function liveRows(rows, s) {
    var last = rows[rows.length - 1];
    if (!s || !s.liveTs || !s.liveDate || (last && last.date >= s.liveDate)) return rows;
    return rows.concat([{ date: s.liveDate, equity: s.equity, retPct: s.retPct, cash: cashNow(s), positions: s.positions, live: s.liveTs }]);
  }
  // 노출·현금 한도(PLAN_EXPOSURE.md, 2026-11-10) — /api/swing/config 의 exposure. 표시 전용(주문 단계 적용은 서버)
  function expLim() { return (S.config && S.config.exposure) || null; }
  function wCap(code) { var L = expLim(); return L ? ((L.topCodes || []).indexOf(code) >= 0 ? L.weightMaxTop : L.weightMax) : null; }
  function limFlag(txt, tip) { return ' <span class="lim-flag" title="' + esc(tip) + '">' + esc(txt) + "</span>"; }
  // 순노출 밴드·현금 한도 한 줄 — 안이면 회색, 벗어나면 노랑으로 초과 폭
  // 장중이면 오늘 체결 대금까지 반영한 현금(cashLive, 2026-11-13), 아니면 원장 현금
  function cashNow(s) { return s.liveTs && s.cashLive != null ? s.cashLive : s.cash; }
  function limLine(net, cashPct, live) {
    var L = expLim();
    if (!L) return "";
    // 단계 한도(주당 10%p, 2026-11-10) — 최종 한도에 닿기 전엔 이번 주 한도 대비 초과 폭을 보여 준다
    var st = L.stage && !L.stage.final ? L.stage : null, E = st || L;
    function sg(v) { v = Math.round(v * 10) / 10; return (v > 0 ? "+" : "") + v.toFixed(v % 1 ? 1 : 0); }
    var lo = E.netMin * 100, hi = E.netMax * 100, over = net > hi ? net - hi : net < lo ? net - lo : 0;
    var stTip = st ? " · 주당 10%p 씩 좁히는 단계 한도 " + st.week + "주차(시작 " + st.start + ")" : "";
    var h = '<span class="port-sub lim-line"><span title="순노출 한도 — (Long − Short) ÷ 평가액' + stTip + '">순노출 한도 ' + sg(L.netMin * 100) + " ~ " + sg(L.netMax * 100) + "% " +
      (st ? "(이번 주 " + sg(lo) + " ~ " + sg(hi) + "%) " : "") +
      (over ? '<b class="lim-bad">' + (over > 0 ? "+" : "") + over.toFixed(1) + "%p 초과</b>" : '<b class="lim-ok">안</b>') + "</span>";
    if (cashPct != null) {
      var cm = E.cashMax * 100, co = cashPct - cm;
      h += ' · <span title="현금 한도 — ' + (live ? "장중 현금(전일 정산 현금 ± 오늘 체결 대금, 정산 전 추정)" : "원장 현금") + ' ÷ 평가액' + stTip + '">현금 ' + cashPct.toFixed(1) + "% / 한도 " + (L.cashMax * 100).toFixed(0) + "% " +
        (st ? "(이번 주 " + cm.toFixed(1) + "%) " : "") +
        (co > 0 ? '<b class="lim-bad">+' + co.toFixed(1) + "%p 초과</b>" : '<b class="lim-ok">안</b>') + "</span>";
    }
    return h + "</span>";
  }
  function renderPortfolio(s) {
    var rows = S.equity || [], cap = s.capital0, eqNow = s.equity, lrows = liveRows(rows, s);
    var rt = [["1W", periodReturn(lrows, cap, 7)], ["1M", periodReturn(lrows, cap, 30)],
      ["3M", periodReturn(lrows, cap, 91)], ["YTD", periodReturn(lrows, cap, 0, true)]];   // 당일 → 1W → 1M → 3M → YTD(2026-11-05)
    var m = riskMetrics(rows, cap), ml = riskMetrics(lrows, cap);
    function f2(v) { return v == null ? "—" : v.toFixed(2); }
    // 총노출 = (Long+Short) ÷ 평가액, 순노출 = (Long−Short) ÷ 평가액 — 막대는 Long·Short 비중
    var lv = 0, sv = 0;
    (S.positions || []).forEach(function (p) { if (sideOf(p) === "short") sv += p.value || 0; else lv += p.value || 0; });
    var base = eqNow || 1, wL = lv / base * 100, wS = sv / base * 100;
    var h = '<div class="port-item wide4 hero"><div class="hero-row"><div class="hero-main"><span class="port-lbl">평가액</span><span class="port-val">' +
      '<span class="num">' + won(eqNow) + '</span><small>원</small></span><span class="port-sub">초기 ' + won(cap) + "원 대비 " +
      pct(s.retPct) + (s.liveTs ? ' · <span class="live-on" title="정산 전 — 전일 보유 수량 × Live Trader 현재가(15초 폴링), 화면은 장중 10초마다 갱신. 17:05 정산 뒤 종가 기준으로 바뀜"><i class="live-dot"></i>장중 ' + esc(s.liveTs.slice(0, 8)) + "</span>" : "") +
      " · 기준일 " + (s.asof || "—") + "</span></div>" +
      '<div class="hero-weight"><div class="exp-pair"><div><span class="port-lbl">총노출</span><span class="port-val num">' + (wL + wS).toFixed(1) +
      '%</span></div><div><span class="port-lbl">순노출</span><span class="port-val num ' + (wL - wS > 0 ? "up" : wL - wS < 0 ? "down" : "") + '">' +
      (wL - wS > 0 ? "+" : "") + (wL - wS).toFixed(1) + "%</span></div></div>" +
      // 레버리지(총노출 > 100%, 2026-10-18 대용 담보)면 막대 기준을 총노출로 — Short 가 Long 뒤에서 잘리지 않게
      '<div class="wt-bar"><span class="b-long" style="width:' + (wL / Math.max(100, wL + wS) * 100) + '%"></span><span class="b-short" style="width:' +
      (wS / Math.max(100, wL + wS) * 100) + '%"></span></div>' +
      '<span class="port-sub">Long <b class="up">' + wL.toFixed(1) + "%</b> · Short <b class=\"down\">" + wS.toFixed(1) + "%</b> · " +
      (S.positions || []).length + "종목</span>" + limLine(wL - wS, cashNow(s) != null && base ? cashNow(s) / base * 100 : null, s.liveTs && s.cashLive != null) + "</div></div></div>";
    var dr = dayReturn(lrows, cap);
    h += '<div class="port-item"><span class="port-lbl">당일' + (dr && dr.live ? " (장중)" : "") + '</span><span class="port-val">' +
      (dr ? pct(dr.v) : "—") + '</span><span class="port-sub">' + (dr ? '<span class="' + (dr.amt > 0 ? "up" : dr.amt < 0 ? "down" : "") + '">' +
      (dr.amt > 0 ? "+" : "") + won(dr.amt) + "원</span>" : "") + "</span></div>";
    h += rt.map(function (x) {
      var r = x[1];
      return '<div class="port-item"><span class="port-lbl">' + x[0] + (r && r.since ? " *" : "") + '</span><span class="port-val">' +
        (r ? pct(r.v) : "—") + "</span></div>";
    }).join("");
    var mm = [                                   // Profit Factor → Sharpe → Sortino → VaR → MDD(2026-11-05, 11-06 변동성 → VaR)
      ["Sharpe Ratio", f2(m.sharpe), "연환산 · 무위험 0%"],
      ["Sortino Ratio", f2(m.sortino), "하방 변동성 기준"],
      ["VaR 95% (1일)", m.var95 == null ? "—" : '<span class="down">−' + m.var95.toFixed(2) + "%</span>",
        m.var95 == null ? "표본 부족" : '<span title="모수적 = 1.645 × 일간 표준편차 − 평균 · 역사적 = 실제 일간 수익률 하위 5% · 평가액 ' + won(eqNow) + '원 기준">약 '
          + won(m.var95 / 100 * eqNow) + "원 · 역사적 −" + m.var95h.toFixed(2) + "%</span>"],
      ["MDD", m.mdd == null ? "—" : '<span class="' + (m.mdd < 0 ? "down" : "") + '">' + m.mdd.toFixed(2) + "%</span>",
        (m.mddSpan || "낙폭 없음") + " · 현재 " + (ml.curDD == null ? "—" : ml.curDD.toFixed(2) + "%") + (lrows !== rows ? "(장중)" : "")]
    ];
    // Profit Factor(2026-11-05) — 청산 거래(정산 반영분) 총이익 ÷ 총손실. 리포트 탭 stats() 와 같은 계산(전체 기간·Long+Short)
    // 손익비(payoff) = 평균 이익 ÷ 평균 손실(금액). PF = 손익비 × 이긴 건수 ÷ 진 건수
    var trs = S.trades || [], ts = stats(trs);
    var tw = trs.filter(function (t) { return t.pnl > 0; }), tl = trs.filter(function (t) { return t.pnl < 0; });
    var payoff = tw.length && tl.length ? (tw.reduce(function (a, t) { return a + t.pnl; }, 0) / tw.length) /
      (-tl.reduce(function (a, t) { return a + t.pnl; }, 0) / tl.length) : null;
    mm.unshift(["Profit Factor", ts.n ? '<span class="' + (ts.pf == null ? "" : ts.pf >= 1 ? "up" : "down") + '">' + pfTxt(ts.pf) + "</span>" : "—",
      ts.n ? "승률 " + ts.win.toFixed(0) + "% · 손익비 " + (payoff == null ? "—" : payoff.toFixed(2)) + " · " + ts.n + "건" : "청산 거래 없음"]);
    h += mm.map(function (x) {
      return '<div class="port-item"><span class="port-lbl">' + x[0] + '</span><span class="port-val">' + x[1] +
        '</span><span class="port-sub">' + x[2] + "</span></div>";
    }).join("");
    $("portfolio").innerHTML = h;
    var since = rt.some(function (x) { return x[1] && x[1].since; });
    $("pf-note").textContent = "일별 평가액 " + (m.n || 0) + "영업일 기준" + (lrows !== rows ? " · 기간 수익률·현재 낙폭은 장중 " + s.liveTs + " 평가액 포함" : "") + (since ? " · * 기간 시작 전 기록이 없어 운용 시작 대비" : "") +
      ((m.n || 0) < 60 ? " · 표본이 짧아 Sharpe·Sortino 는 참고용" : "");
  }
  // ── 진입 우선순위(2026-11-04) — 실행기와 같은 순서(engine.entry_priority: PM 등급 → 높은 비중)로 다음/오늘 세션 주문 ──
  var Q = { side: (function () { try { return localStorage.getItem("swing.queueSide") || "long"; } catch (e) { return "long"; } })(), last: null };
  function renderQueue(q) {
    var el = $("queue");
    if (!el) return;
    Q.last = q;
    if (!q || !q.session) { $("queue-sub").textContent = ""; el.innerHTML = '<div class="q-empty">대기 중인 진입 주문이 없습니다</div>'; return; }
    $("queue-sub").textContent = q.session.slice(5).replace("-", "/") + " 주문" + (q.live && q.asof ? (q.complete ? " · 장 마감(정산 전)" : " · 장중 " + q.asof.slice(11, 16) + " 기준") : " · 다음 세션");
    var rl = q.ratings || {};
    var rules = '<div class="q-rules"><span><b>①</b> PM 등급 — Long ' + esc((rl.long || []).join(" › ")) + " · Short " + esc((rl.short || []).join(" › ")) + "</span>" +
      "<span><b>②</b> 같은 등급은 높은 비중 먼저</span><span><b>③</b> 순위가 높아도 그 순간 진입가 리밋·VWAP 조건이 안 맞으면 다음 순위로 — 현금을 묶어 두지 않음</span></div>";
    var block = function (side) {
      var b = q[side] || { items: [] }, it = b.items || [], short = side === "short";
      if (!it.length) return "";
      var res = short ? (q.collateral === "subst" ? "담보 여력" : "현금") : "가용 현금";
      var fill = b.budget ? Math.min(100, b.need / b.budget * 100) : 100, over = b.need > b.budget;
      var head = '<div class="q-head"><span class="q-side ' + side + '">' + (short ? "Short" : "Long") + " " + it.length + "건</span>" +
        '<span class="q-need">필요 ' + eok(b.need) + " / " + res + " " + eok(b.budget) + (over ? ' <b class="q-over">' + eok(b.need - b.budget) + " 초과</b>" : "") + "</span></div>" +
        '<div class="q-bar' + (over ? " over" : "") + '" title="순위대로 쌓은 필요 금액 ÷ ' + res + '"><i style="width:' + fill.toFixed(1) + '%"></i></div>';
      var rows = it.map(function (r) {
        var st;
        if (q.live) {
          var full = r.qty && r.filled >= r.qty;
          st = full ? '<span class="q-st ok">완료</span>' : r.done ? '<span class="q-st stop" title="' + esc(r.why || "") + '">중단 ' + won(r.filled) + "/" + won(r.qty) + "</span>"
            : r.filled ? '<span class="q-st run">' + won(r.filled) + "/" + won(r.qty) + "주</span>" : '<span class="q-st wait">대기</span>';
          if (r.wait) st += '<small class="q-why' + (/^순노출/.test(r.wait) ? " net" : "") + '" title="' + esc(r.waitTip || "") + '">' + esc(r.wait) + "</small>";   // 대기 사유(2026-11-04)
        } else {
          st = r.fits ? '<span class="q-st ok" title="누적 필요 금액이 ' + res + ' 안">' + res + " 안</span>"
            : '<span class="q-st short" title="누적 필요 금액이 ' + res + "를 넘음 — " + (short ? "장중엔 체결되지만 정산 때 담보 여력만큼만 순위대로 진입, 나머지는 다음 영업일 추가 주문" : "그 시점 현금이 모자라면 보유 종목을 팔아 재원 마련(적시 스위칭)") + '">' + (short ? "담보 부족 예상" : "스위칭 필요") + "</span>";
        }
        return "<tr" + (r.fits ? "" : ' class="q-beyond"') + (r.decisionKey ? ' data-key="' + esc(r.decisionKey) + '" title="판단 원문 보기"' : "") + ">" +
          '<td class="q-rank" title="' + (r.fits ? "누적 필요 금액이 " + res + " 안" : "여기부터 누적 필요 금액이 " + res + "를 넘음" + (short ? " — 정산 때 담보 여력만큼만 진입" : " — 현금이 모자라면 스위칭")) + '">' + r.rank + "</td>" +
          "<td>" + '<span class="q-name">' + esc(r.name || r.code) + "</span>" + (r.topup ? ' <span class="flag">채우기 ' + r.topup + "회</span>" : "") + "</td>" +
          "<td>" + rating(r.rating) + "</td>" +
          '<td class="r num">' + wpct(r.weight) + '<small class="sub-qty">' + won(r.qty) + "주</small></td>" +
          '<td class="r num">' + eok(r.need) + '<small class="sub-qty">누적 ' + eok(r.cum) + "</small></td>" +
          '<td class="r">' + st + "</td></tr>";
      }).join("");
      return head + '<table class="q-table"><thead><tr><th>#</th><th>종목</th><th>PM</th><th class="r">비중/수량</th><th class="r">필요 금액</th><th class="r">' + (q.live ? "체결" : "재원") + "</th></tr></thead><tbody>" + rows + "</tbody></table>";
    };
    // Long / Short 토글(2026-11-04) — 버튼에 건수·예산 초과 표시, 선택은 이 브라우저에 기억
    var tog = '<div class="q-toggle">' + ["long", "short"].map(function (sd) {
      var b = q[sd] || { items: [] }, n = (b.items || []).length, over = b.need > b.budget;
      return '<button type="button" data-qside="' + sd + '" class="' + sd + (Q.side === sd ? " on" : "") + '">' + (sd === "short" ? "Short" : "Long") +
        ' <span class="q-n">' + n + "</span>" + (over ? '<i class="q-dot" title="필요 금액이 예산 초과"></i>' : "") + "</button>";
    }).join("") + "</div>";
    // 장중 순노출(2026-11-18) — Live Trader 가 진입 분할 체결 직전에 보는 값. 한 방향 여유가 없으면 그 방향 주문은 '순노출 대기'
    var netLine = "";
    if (q.live && q.net) {
      var N = q.net, sgn = function (v) { return (v > 0 ? "+" : "") + v.toFixed(1); };
      var rm = function (sd) {
        var v = (N.room || {})[sd] || 0, full = v < 1;
        // 진행 중 청산 잔량(2026-11-19) — Short 여유엔 Long 청산, Long 여유엔 Short 환매 잔량을 미리 뺀 값(2026-12-07 반대 쪽 청산과 상쇄한 뒤 = deduct)
        var p = (N.deduct ? N.deduct[sd] : (N.pending || {})[sd === "short" ? "long" : "short"]) || 0;
        var pn = p >= 0.05 ? ' <small>(' + (sd === "short" ? "Long 청산" : "Short 환매") + " 진행 " + p.toFixed(1) + "%p 반영)</small>" : "";
        return '<span class="q-room' + (full ? " full" : "") + '">' + (sd === "short" ? "Short" : "Long") + " 여유 " + (full ? "없음" : eok(v)) + "</span>" + pn;
      };
      netLine = '<div class="q-net" title="원장 보유 + 오늘 체결, 현재가 평가 ÷ 전일 평가액 — Live Trader 가 진입 분할 체결 직전에 이 값으로 한도를 넘기는 수량만 미룹니다(청산은 막지 않음). 여유는 같은 쪽으로 순노출을 밀 진행 중 청산 잔량을 미리 뺀 값">' +
        "장중 순노출 <b>" + sgn(N.netPct) + "%</b> <small>(Long " + N.longPct.toFixed(1) + " · Short " + N.shortPct.toFixed(1) + ")</small> / 한도 " +
        sgn(N.netMin) + " ~ " + sgn(N.netMax) + "% · " + rm("long") + " · " + rm("short") + "</div>";
    }
    var body = block(Q.side) || '<div class="q-empty">' + (Q.side === "short" ? "Short" : "Long") + " 진입 주문이 없습니다</div>";
    el.innerHTML = tog + rules + netLine + '<div class="q-body">' + body + "</div>" +
      '<div class="q-note">Long 은 현금, Short 는 ' + (q.collateralPolicy === "cash_first" ? "현금 담보 먼저 · 모자라면 대용 담보(증거금 " + Math.round((q.margin || 0) * 100) + "%)"
        : q.collateral === "subst" ? "대용 담보(증거금 " + Math.round((q.margin || 0) * 100) + "%)" : "현금 담보") +
      " — 같은 현금을 나눠 쓰므로 두 필요 금액을 함께 봐야 합니다. 비중 채우기 주문도 같은 순서로 경쟁합니다.</div>";
  }

  document.addEventListener("click", function (e) {
    var b = e.target.closest("[data-qside]");
    if (!b) return;
    Q.side = b.getAttribute("data-qside");
    try { localStorage.setItem("swing.queueSide", Q.side); } catch (x) { /* 저장 못 해도 화면은 바뀐다 */ }
    renderQueue(Q.last);
  });

  // ── 평가액 추이 ──
  // 코스피 비교선(2026-11-10) — '초기 자본을 코스피에 넣었다면' = 초기 자본 × 그날 종가 ÷ 기준 종가(첫 평가 기록 직전 영업일).
  // 같은 축(원)에 그려 수익률을 그대로 비교한다. 장중 점은 현재 지수. 종가가 없는 날은 건너뛰고 잇는다. 데이터가 없으면 null
  function benchSeries(rows, cap) {
    var b = S.bench;
    if (!b || !b.base || !cap) return null;
    var out = rows.map(function (r) {
      var k = r.live ? (b.liveDate === r.date ? b.live : null) : (b.closes || {})[r.date];
      return k ? { idx: k, v: cap * k / b.base, ret: (k / b.base - 1) * 100 } : null;
    });
    return out.some(Boolean) ? out : null;
  }
  function loadBench(tries) {
    return api("/api/swing/benchmark").then(function (b) {
      S.bench = b; S.benchAt = Date.now();
      if (S.summary) renderEquity(liveRows(S.equity || [], S.summary), S.summary.capital0);
      // 종가를 백그라운드로 받는 중이면 잠시 뒤 다시(최대 5회) — 허브가 실패 중(wait)이면 기다리지 않는다
      if (b && b.pending && !b.wait && (tries || 0) < 5) setTimeout(function () { loadBench((tries || 0) + 1); }, 4000);
    }).catch(function () { /* 비교선은 보조 — 없으면 평가액만 */ });
  }
  function renderEquity(rows, cap) {
    var box = $("equity-chart");
    if (!rows.length) { box.innerHTML = '<div class="empty-chart">평가 기록이 없습니다</div>'; return; }
    var bm = benchSeries(rows, cap), bname = (S.bench && S.bench.name) || "코스피";
    $("eq-caption").innerHTML = (bm ? '<span class="eq-lg"><i class="eq"></i>평가액<i class="bm"></i><span title="초기 자본을 ' + esc(bname) +
      "에 넣었다면 — 기준 " + esc(S.bench.baseDate || "") + " 종가 " + (S.bench.base || 0).toLocaleString("ko-KR", { maximumFractionDigits: 2 }) + '">' + esc(bname) + "</span></span>" : "") +
      esc(rows[0].date.slice(5) + " ~ " + rows[rows.length - 1].date.slice(5));
    var W = box.clientWidth || 320, H = box.clientHeight || 190, m = { l: 44, r: 8, t: 10, b: 22 };
    var vals = rows.map(function (r) { return r.equity; }).concat([cap]);
    if (bm) bm.forEach(function (p) { if (p) vals.push(p.v); });
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    var pad = (hi - lo) * 0.15 || cap * 0.005; lo -= pad; hi += pad;
    var x = function (i) { return m.l + (rows.length === 1 ? (W - m.l - m.r) / 2 : i * (W - m.l - m.r) / (rows.length - 1)); };
    var y = function (v) { return m.t + (hi - v) / (hi - lo) * (H - m.t - m.b); };
    var svg = '<svg viewBox="0 0 ' + W + " " + H + '"><defs><linearGradient id="eqfill" x1="0" x2="0" y1="0" y2="1">' +
      '<stop offset="0%" stop-color="#00f0ff" stop-opacity=".22"/><stop offset="100%" stop-color="#00f0ff" stop-opacity="0"/></linearGradient></defs><g class="axis">';
    for (var k = 0; k <= 3; k++) {
      var v = lo + (hi - lo) * k / 3;
      svg += '<line class="gridline" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>' +
        '<text x="' + (m.l - 5) + '" y="' + (y(v) + 3) + '" text-anchor="end">' + (v / 1e8).toFixed(2) + "억</text>";
    }
    var step = Math.max(1, Math.ceil(rows.length / 4));
    rows.forEach(function (r, i) {
      if (i % step === 0 || i === rows.length - 1)
        svg += '<text x="' + x(i) + '" y="' + (H - 5) + '" text-anchor="' + (i === rows.length - 1 && rows.length > 1 ? "end" : i === 0 && rows.length > 1 ? "start" : "middle") + '">' + r.date.slice(5) + "</text>";
    });
    svg += '</g><line class="base" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y(cap) + '" y2="' + y(cap) + '"/>';
    var pts = rows.map(function (r, i) { return x(i) + "," + y(r.equity); });
    var live = rows.length > 1 && rows[rows.length - 1].live, solid = live ? pts.slice(0, -1) : pts;   // 장중 점은 점선으로 이어 붙임
    svg += '<path class="area" d="M' + pts.join("L") + "L" + x(rows.length - 1) + "," + (H - m.b) + "L" + x(0) + "," + (H - m.b) + 'Z"/>';
    if (bm) {                                                  // 코스피 비교선 — 평가액 선 아래에 깔고, 장중 점은 점선
      var bpts = [];
      bm.forEach(function (p, i) { if (p) bpts.push({ i: i, s: x(i) + "," + y(p.v) }); });
      var blive = live && bpts.length > 1 && bpts[bpts.length - 1].i === rows.length - 1;
      var bsolid = (blive ? bpts.slice(0, -1) : bpts).map(function (p) { return p.s; });
      if (bsolid.length > 1) svg += '<path class="ln-bm" d="M' + bsolid.join("L") + '"/>';
      else if (bsolid.length === 1) svg += '<circle class="dot-bm" r="2.5" cx="' + bsolid[0].split(",")[0] + '" cy="' + bsolid[0].split(",")[1] + '"/>';
      if (blive) svg += '<path class="ln-bm" stroke-dasharray="4 3" d="M' + bpts.slice(-2).map(function (p) { return p.s; }).join("L") + '"/>';
    }
    svg += '<path class="ln" d="M' + solid.join("L") + '"/>';
    if (live) svg += '<path class="ln" stroke-dasharray="4 3" d="M' + pts.slice(-2).join("L") + '"/>';
    svg += '<line class="cross" id="eq-cross" y1="' + m.t + '" y2="' + (H - m.b) + '" visibility="hidden"/>';
    svg += '<circle class="dot-bm" id="eq-dot-bm" r="3.5" visibility="hidden"/>';
    svg += '<circle class="dot" id="eq-dot" r="4.5" visibility="hidden"/>';
    svg += '<rect x="' + m.l + '" y="0" width="' + (W - m.l - m.r) + '" height="' + H + '" fill="transparent" id="eq-hit"/></svg>';
    box.innerHTML = svg + '<div class="tip" id="eq-tip" hidden></div>';
    var hit = $("eq-hit"), cross = $("eq-cross"), dot = $("eq-dot"), dotBm = $("eq-dot-bm"), tip = $("eq-tip");
    hit.addEventListener("mousemove", function (ev) {
      var rect = box.getBoundingClientRect(), px = (ev.clientX - rect.left) * W / rect.width;
      var i = rows.length === 1 ? 0 : Math.round((px - m.l) / ((W - m.l - m.r) / (rows.length - 1)));
      i = Math.max(0, Math.min(rows.length - 1, i));
      var r = rows[i], b = bm && bm[i];
      cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
      dot.setAttribute("cx", x(i)); dot.setAttribute("cy", y(r.equity)); dot.setAttribute("visibility", "visible");
      if (b) { dotBm.setAttribute("cx", x(i)); dotBm.setAttribute("cy", y(b.v)); }
      dotBm.setAttribute("visibility", b ? "visible" : "hidden");
      tip.hidden = false;
      var ex = b && r.retPct != null ? r.retPct - b.ret : null;   // 초과 수익(%p) = 평가액 수익률 − 코스피 같은 기간 수익률
      tip.innerHTML = "<b>" + r.date + (r.live ? " 장중 " + r.live : "") + "</b>" + won(r.equity) + "원 · " + pctTxt(r.retPct) + "<br>현금 " + eok(r.cash) + " · 보유 " + r.positions +
        (b ? '<br><span class="tip-bm">' + esc(bname) + " " + b.idx.toLocaleString("ko-KR", { maximumFractionDigits: 2 }) + " · " + pctTxt(b.ret) +
          (ex == null ? "" : ' · 초과 <span class="' + signCls(ex) + '">' + (ex > 0 ? "+" : "") + ex.toFixed(2) + "%p</span>") + "</span>" : "");
      var left = x(i) * rect.width / W + 10;
      if (left + tip.offsetWidth > rect.width) left -= tip.offsetWidth + 20;
      tip.style.left = left + "px"; tip.style.top = "4px";
    });
    hit.addEventListener("mouseleave", function () {
      cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); dotBm.setAttribute("visibility", "hidden"); tip.hidden = true;
    });
  }

  // ── 보유 ──
  function holdBar(d) {
    var h = '<span class="hold">';
    var n = HOLD_N();
    for (var i = 1; i <= n; i++) h += '<i class="' + (i <= d ? "on" : "") + '"></i>';
    return h + "<b>" + d + "/" + n + (d > n ? ' <span class="ext-n">+' + (d - n) + "</span>" : "") + "</b></span>";
  }
  function sideOf(x) { return (x && x.side) === "short" ? "short" : "long"; }
  function renderPositions(all) {
    var longs = all.filter(function (p) { return sideOf(p) === "long"; });
    var shorts = all.filter(function (p) { return sideOf(p) === "short"; });
    setCount("cnt-long", longs.length);
    setCount("cnt-short", shorts.length);
    posTable($("positions"), longs, "Long 보유 종목이 없습니다");
    posTable($("short-positions"), shorts, "Short 보유 종목이 없습니다");
  }
  // 선정기준 태그(2026-10-16) — 소스(매트릭스 칸 / 유니버스 통합 순위 / 하방 촉매 강도) + 공통 모멘텀 점수. 후보 표·보유 표 공용.
  // source 없는 구 포지션(2026-10-13 이전)은 매트릭스뿐이었으므로 매트릭스로 본다.
  function basisTag(c) {
    var k = c.catalyst || {};
    var t = c.source === "universe" ? '<span class="flag uni">유니버스' + (c.rankAll ? " 통합 " + c.rankAll + "위" : "") + "</span>"
      : c.source === "catalyst" ? '<span class="flag cat" title="' + esc(k.title || "") + '">하방촉매' + (k.strength ? " ★" + k.strength : "") + (k.direct ? " · 마감후" : "") + "</span>"
      : '<span class="flag" title="주간 브리핑 섹터 시그널 칸">매트릭스</span>';
    return t + (c.score != null ? ' <span class="num muted" title="공통 모멘텀 점수(−5~+5)">' + (c.score > 0 ? "+" : "") + c.score + "</span>" : "");
  }
  // 보유 종목의 진입 당시 후보 행(통합 순위·점수·촉매)을 그날 런에서 찾아 선정기준 칸을 채운다 — 날짜별 1회 조회 캐시
  var RUN_CACHE = {};
  function fillPosBasis(el) {
    el.querySelectorAll(".pos-basis[data-dk]").forEach(function (cell) {
      var m = /^decision\/(\d{4}-\d{2}-\d{2})\/(\d{6})\/entry(-short)?/.exec(cell.getAttribute("data-dk") || "");
      if (!m) return;
      var d = m[1], code = m[2];
      var p = RUN_CACHE[d] || (RUN_CACHE[d] = api("/api/swing/runs?date=" + encodeURIComponent(d)).catch(function () { return null; }));
      p.then(function (run) {
        if (!run) return;
        var c = (run.candidates || []).concat(run.shortCandidates || []).filter(function (x) { return x.code === code; })[0];
        if (c) cell.innerHTML = basisTag(c);
      });
    });
  }
  // 청산 예약 상태(2026-11-03) — Live Trader 는 다음 영업일 시가 10% + VWAP 분할로 집행. 손절 분할이 남으면 다음 날 이어서
  function pendingTag(p) {
    var sp = p.sellPending, w = sideOf(p) === "short" ? "환매" : "매도", k = sp.kind;
    var t = k === "stop" || k === "stop_gap" ? "손절 분할 진행" : k === "max_hold" ? "최대 보유 · 익일 분할 " + w : "익일 분할 " + w;
    return '<span class="state sell-next" title="다음 영업일 시가 10% + VWAP 분할 ' + w + " — " + esc(sp.reason || "") + '">' + t + "</span>";
  }
  // 오늘 장중 청산(정산 전) — 원장은 17:05 정산 때 반영(2026-11-03)
  function liveEntryTag(p) {                   // 오늘 장중 신규 진입(정산 전, 2026-11-04)
    var x = p.liveEntry, w = sideOf(p) === "short" ? "공매도" : "매수", e = p.liveExit;
    if (e) {                                   // 같은 날 체결 직후 손절 등으로 되판 경우
      var ww = sideOf(p) === "short" ? "환매" : "매도";
      return '<span class="state sell-next" title="오늘 ' + w + " " + won(x.qty) + "주 체결 뒤 " + esc(reasonTxt(e.kind || "", sideOf(p))) + " " + won(e.qty) + "주 " + ww +
        (p.liveRealized ? " · 추정 손익 " + wonS(p.liveRealized) + "원" : "") + '">오늘 ' + w + " " + won(x.qty) + "주 → " + esc(reasonTxt(e.kind || "청산", sideOf(p))) +
        (e.done ? " 전량 " + esc(e.at) : " " + won(e.qty) + "주") + "</span>";
    }
    var full = x.planned && x.qty >= x.planned;
    return '<span class="state ext" title="장중 실행기 체결 기록 — 17:05 정산 때 원장 보유로 확정">' + (full ? "오늘 " + w + " 완료 " + esc(x.at)
      : "오늘 " + w + " " + won(x.qty) + "/" + won(x.planned) + "주" + (x.done ? " · 남은 분할 중단" : "")) + "</span>";
  }
  function liveExitTag(p) {
    var x = p.liveExit, w = sideOf(p) === "short" ? "환매" : "매도", what = x.kind === "switch" ? "스위칭 " + w : reasonTxt(x.kind || "청산", sideOf(p));
    return '<span class="state sell-next" title="장중 실행기 기록 — 17:05 정산 때 원장에 반영">' + (x.done ? "오늘 " + what + " 완료 " + esc(x.at)
      : "오늘 " + what + " " + won(x.qty) + "/" + won((p.qtyLedger || 0) + (p.liveAdd ? p.liveAdd.qty : 0) || p.qty) + "주") + "</span>";
  }
  function liveAddTag(p) {                     // 오늘 장중 추가 체결(비중 채우기, 정산 전 — 2026-11-04)
    var x = p.liveAdd, w = sideOf(p) === "short" ? "공매도" : "매수";
    return '<span class="state ext" title="비중 채우기 장중 체결 ' + won(x.qty) + "주 @" + won(x.price) + " — 17:05 정산 때 평균단가로 합산(수량·평단은 이미 반영)" + '">오늘 추가 ' + w + " +" + won(x.qty) + "주 " + esc(x.at) + "</span>";
  }
  // 평가손익 칸(2026-11-04 한화솔루션) — 남은 수량은 평가손익(현재가), 오늘 청산분은 '실현'으로 따로. 전량 청산이면 실현만
  function pnlCell(p) {
    var rz = p.liveRealized, has = rz != null && p.liveExit;
    var rl = has ? '<small class="pnl-realized ' + signCls(rz) + '" title="오늘 장중 청산분 실현 손익(정산 전 추정 — 17:05 정산 때 확정)">실현 ' + wonS(rz) + "원" +
      (p.liveRealizedPct != null ? " (" + pctTxt(p.liveRealizedPct) + ")" : "") + "</small>" : "";
    if (p.unrealPct == null) {               // 전량 청산 — 실현 배지(%) + 금액만
      return has ? '<span class="pnl-kind">실현</span>' + pnlBadge(p.liveRealizedPct, pctTxt(p.liveRealizedPct).replace(/^[+-]/, "")) +
        '<small class="pnl-realized ' + signCls(rz) + '" title="오늘 장중 청산 실현 손익(정산 전 추정 — 17:05 정산 때 확정)">' + wonS(rz) + "원</small>"
        : '<span class="muted">—</span>';
    }
    return pnlBadge(p.unrealPct, pctTxt(p.unrealPct).replace(/^[+-]/, "")) + rl;
  }
  function posTable(el, ps, empty) {
    // 비중(평가금액 = 수량 × 현재가) 큰 순(2026-11-05 사용자 요청) — 오늘 장중 진입·전량 청산 행도 같은 기준(청산은 0이라 맨 아래)
    var pv = function (p) { return p.value != null ? p.value : p.qty * (p.lastClose || p.entry || 0); };
    ps = ps.slice().sort(function (a, b) { return pv(b) - pv(a); });
    // 비중 = 평가금액(수량 × 현재가) ÷ 총 평가액(2026-10-16) — 상단 비중, 하단 수량(작게). 현재가 = 장중이면 Live Trader 시세(2026-11-03)
    var eq = S.summary && S.summary.equity;
    // 현재가 기준 시각은 컬럼명 아래 한 번만, 가격 아래엔 전일대비(2026-11-04)
    var pts = ps.map(function (p) { return p.priceTs || ""; }).sort().pop();
    var pxHead = '현재가<small class="th-sub">' + (pts ? esc(pts.slice(0, 5)) + " 기준" : "종가") + "</small>";
    table(el, [["종목"], ["섹터"], ["신호"], ["선정기준"], ["가격 레벨"], ["비중 / 수량", "r"], [pxHead, "r"], ['평가손익<small class="th-sub">청산분은 실현</small>', "r"], ["보유일"], ["상태"]],
      ps.map(function (p) {
        var val = p.value != null ? p.value : p.qty * (p.lastClose || p.entry || 0);
        var cap = wCap(p.code), wpc = eq ? val / eq * 100 : null;
        var wt = eq ? '<span class="num" title="평가금액 ' + won(val) + '원 ÷ 총 평가액' + (cap ? " · 종목 상한 " + (cap * 100).toFixed(0) + "%" : "") + '">' + wpc.toFixed(1) + "%</span>" +
          (cap && wpc > cap * 100 + 1e-9 ? limFlag("상한 " + (cap * 100).toFixed(0) + "%", "종목당 상한 " + (cap * 100).toFixed(0) + "% 초과 — 추가 매수 중단 대상(강제 축소는 하지 않음)") : "")
          : '<span class="num muted">—</span>';
        return { key: p.decisionKey, cells: [td(stock(p.name, p.code, null, null, testTag(p))),
          td('<span class="sec-name">' + esc(p.sector || "—") + "</span>"), td(sig(p.signal) || '<span class="muted">—</span>'),
          td('<span class="pos-basis" data-dk="' + esc(p.decisionKey || "") + '">' + basisTag({ source: p.source }) + "</span>"),
          td(levels(p.entry, p.stop, p.target)), td(wt + '<small class="sub-qty">' + won(p.qty) + "주</small>", "r"),
          td('<span class="num live-px ' + signCls(p.chgPct) + '" data-pxid="' + esc(p.id) + '">' + won(p.price != null ? p.price : p.lastClose) + "</span>" + (p.chgPct != null ? '<small class="px-chg ' + signCls(p.chgPct) + '" title="전일 종가 대비">' + pctTxt(p.chgPct) + "</small>"
            : ""), "r"),
          td(pnlCell(p), "r"),
          td(holdBar(p.holdDay) + (p.fillDate ? '<small class="hold-fill">진입 ' + esc(p.fillDate.slice(5)) + "</small>" : "")),
          td(p.liveEntry ? liveEntryTag(p) : p.liveExit ? liveExitTag(p) : p.liveAdd ? liveAddTag(p) : p.sellPending ? pendingTag(p)
            : (p.fillStop && !p.fillStop.reviewed) ? '<span class="state sell-next" title="체결일(' + esc((p.fillStop.date || "").slice(5)) + ") 손절가 " + won(p.fillStop.stop) + ' 도달 — 다음 영업일 종가로 재판별, 매도면 그다음 영업일 시가">손절 재판별 대기</span>'
            : p.extended ? '<span class="state ext" title="목표 도달·만기 후 trading_agent 가 계속 보유로 판단 — 매일 재판별">연장 보유</span>'
            : '<span class="state hold-ok">보유</span>')] };
      }), empty);
    fillPosBasis(el);
  }

  // ── 판단·주문 (기준일) — Long·Short 탭이 같은 표 양식, 방향으로 나눔 ──
  function renderRun(run, orders) {
    run = run || {};
    S.run = run;
    var bySd = function (xs, sd) { return (xs || []).filter(function (x) { return sideOf(x) === sd; }); };
    var ex = orders.executed || [];
    runTables("", bySd(run.reviews, "long"), run.candidates || [], bySd(ex, "long"), run, "long");
    runTables("short-", bySd(run.reviews, "short"), run.shortCandidates || [], bySd(ex, "short"), run, "short");
    renderLogs(run);
    return { cands: (run.candidates || []).concat(run.shortCandidates || []), reviews: run.reviews || [], ex: ex };
  }
  function runTables(pre, reviews, cands, ex, run, sd) {
    table($(pre + "reviews"), [["종목"], ["트리거"], ["PM"], ["결과"]],
      reviews.map(function (r) {
        return { key: r.decisionKey, cells: [td(stock(r.name, r.code)), td(esc(r.trigger), "wrap"), td(rating(r.rating, r.error)),
          td(reviewResult(r))] };
      }), sd === "short" ? "환매 검토 대상 없음" : "매도 검토 대상 없음");
    // 진입일 = 다음 영업일(주문 유효일). 구 런(entryDate 없음)은 다음 평일로 근사(2026-10-16)
    var entryDay = run.entryDate || nextWeekday(run.date);
    table($(pre + "candidates"), [["종목"], ["진입일"], ["섹터"], ["신호"], ["선정기준"], ["PM"], ["Trader"], ["가격 레벨"], ["진입 비중"]],
      cands.map(function (c) {
        // 선정기준 열(2026-10-16): 소스(매트릭스 칸 / 유니버스 통합 순위 / 하방 촉매 강도) + 공통 모멘텀 점수
        var srcTag = basisTag(c), scTag = "";
        // 판단 요약 툴팁(2026-10-16): PM 셀 = Executive Summary, Trader 셀 = Reasoning, 결과 셀 = 걸러낸 쪽의 요약.
        // 구 런(pmNote 없음)은 행에 마우스를 올리면 판단 원문을 받아 채운다(attachNoteTooltips).
        var pmT = c.pmNote ? ' title="' + esc(c.pmNote) + '"' : "", trT = c.traderNote ? ' title="' + esc(c.traderNote) + '"' : "";
        var whyNote = /^Trader/.test(c.why || "") ? c.traderNote : c.pmNote;
        return { key: c.decisionKey, cells: [td(stock(c.name, c.code)),
          td('<span class="num ' + (c.ordered ? "" : "muted") + '" title="' + (c.ordered ? "주문 유효일(다음 영업일 1일 지정가)" : "주문 없음 — 진입 예정일 참고") + '">' + esc((entryDay || "").slice(5)) + "</span>"),
          td('<span class="sec-name">' + esc(c.sector || "—") + "</span>"), td(sig(c.signal) || '<span class="muted">—</span>'), td(srcTag + scTag),
          td('<span class="note-pm"' + pmT + ">" + rating(c.rating, /판단 실패/.test(c.why || "")) + "</span>"), td('<span class="note-tr"' + trT + ">" + esc(c.action || "—") + "</span>"),
          td(c.entry ? levels(c.entry, c.stop, c.target) : '<span class="muted">—</span>'),
          // 진입 비중 열(2026-10-16): 주문이면 비중 %만(수량·PM/Trader 비중은 툴팁), 아니면 상태(PM Hold 등)만 — 판단 요약은 툴팁
          td(c.ordered ? '<span class="state ordered" title="' + won(c.qty) + "주 · PM " + wpct(c.pmWeight) + " / Trader " + wpct(c.traderWeight) + '">' + wpct(c.weight) + "</span>"
            : '<span class="muted note-why" style="font-size:12px;border-bottom:1px dotted rgba(255,255,255,.35);cursor:help"' + (whyNote ? ' title="' + esc(whyNote) + '"' : "") + ">" + esc(c.why || "미주문") + "</span>")] };
      }), run.skip ? esc(run.skip) : "후보 없음");
      attachNoteTooltips($(pre + "candidates"));
    candFold(pre);
    // '이 날 체결 결과' 표는 트레이딩 리포트 '진입 내역'으로 이동(2026-10-16)
  }
  // 신규 후보 접기(2026-11-06) — CAND_SHOW 개만, 넘으면 '펼치기' 버튼. 펼친 상태는 Long/Short 따로 유지
  var CAND_SHOW = 10, CAND_OPEN = { "": false, "short-": false };
  function candFold(pre) {
    var rows = $(pre + "candidates").querySelectorAll("tbody tr:not(.empty)"), btn = $(pre + "cand-more");
    var open = CAND_OPEN[pre];
    rows.forEach(function (r, i) { r.hidden = !open && i >= CAND_SHOW; });
    if (!btn) return;
    btn.hidden = rows.length <= CAND_SHOW;
    btn.textContent = open ? "접기 ▲" : "전체보기 ▼ (+" + (rows.length - CAND_SHOW) + "건)";
  }
  ["", "short-"].forEach(function (pre) {
    var btn = $(pre + "cand-more");
    if (btn) btn.addEventListener("click", function () { CAND_OPEN[pre] = !CAND_OPEN[pre]; candFold(pre); });
  });
  function reviewResult(r) {
    var a = REVIEW_ACT[r.action] || (r.sell ? REVIEW_ACT.sell : r.error ? ["skipped", "판단 실패 — 보유 유지"] : REVIEW_ACT.hold);
    if (sideOf(r) === "short") a = [a[0], String(a[1]).replace("매도", "환매")];
    var extra = r.action === "hold_updated" ? '<div class="stock-code">목표 ' + (r.target ? won(r.target) : "없음") + " · 손절 " + won(r.stop) + "</div>" : "";
    var kinds = (r.kinds || []).map(function (k) { return '<span class="kind-chip k-' + k + '">' + (KIND_TXT[k] || k) + "</span>"; }).join("");
    return (kinds ? '<div class="kinds">' + kinds + "</div>" : "") + '<span class="state ' + a[0] + '">' + a[1] + "</span>" + extra;
  }
  function renderLogs(run) {
    var L = [];
    if (!run || !run.date) { $("logs").innerHTML = '<div class="dim">실행 기록 없음</div>'; return; }
    if (run.skip) L.push('<div class="warn">[' + run.date + "] 건너뜀 — " + esc(run.skip) + "</div>");
    else {
      var nOrd = (run.candidates || []).filter(function (c) { return c.ordered; }).length;
      var sc = run.shortCandidates || [], nS = sc.filter(function (c) { return c.ordered; }).length;
      L.push("<div>[" + run.date + "] 청산 " + (run.exits || []).length + " · 검토 " + (run.reviews || []).length +
        " · 후보 " + (run.candidates || []).length + " · 주문 " + nOrd +
        (sc.length ? " · 숏 후보 " + sc.length + " · 공매도 " + nS : "") + "</div>");
    }
    (run.notes || []).forEach(function (n) { L.push('<div class="warn">⚠ ' + esc(n) + "</div>"); });
    // 비중 채우기 — 주문 낸 종목만 펼치고, 멈춘 종목은 사유별 개수로 접는다(2026-11-03)
    var TOPUP_SKIP = { rating: "PM 등급", pending: "청산 예약", exited: "청산 이력", maxhold: "최대 보유 임박", fut: "선물 미상장", noclose: "종가 없음", stop: "손절 침범", cap: "손절 ≥ 상한" };
    var skipN = {};
    (run.topups || []).forEach(function (r) {
      if (r.ok || !r.skip) L.push('<div class="' + (r.ok ? "" : "dim") + '">· 비중 채우기 ' + esc(r.name || r.code) + (r.side === "short" ? "(Short)" : "") + " " + esc(r.why || "") + "</div>");
      else skipN[r.skip] = (skipN[r.skip] || []).concat([r.name || r.code]);
    });
    var sk = Object.keys(skipN);
    if (sk.length) L.push('<div class="dim" title="' + esc(sk.map(function (k) { return (TOPUP_SKIP[k] || k) + ": " + skipN[k].join(", "); }).join(" / ")) + '">· 비중 채우기 중단 ' +
      sk.reduce(function (a, k) { return a + skipN[k].length; }, 0) + "종목 — " + sk.map(function (k) { return (TOPUP_SKIP[k] || k) + " " + skipN[k].length; }).join(" · ") + "</div>");
    (run.retries || []).forEach(function (r) {
      L.push('<div class="' + (r.ok ? "" : "dim") + '">· 미도달 재주문 ' + esc(r.name || r.code) + (r.side === "short" ? "(Short)" : "") + " " + esc(r.why || "") + "</div>");
    });
    (run.exits || []).forEach(function (e) {
      L.push("<div>· 청산 " + esc(e.name) + " " + reasonTxt(e.reason, e.side) + " " + pctTxt(e.retPct) + "</div>");
    });
    if ((run.capSkipped || []).length) L.push('<div class="dim">· 상한 초과로 미분석 ' + run.capSkipped.length + "종목</div>");
    if ((run.shortCapSkipped || []).length) L.push('<div class="dim">· Short 상한 초과로 미분석 ' + run.shortCapSkipped.length + "종목</div>");
    if (run.startedAt) L.push('<div class="dim">' + esc(run.startedAt) + " → " + esc(run.finishedAt || "…") + " · " + esc(run.agent || "") + "</div>");
    $("logs").innerHTML = L.join("");
  }

  // ── 섹터 시그널 (기준일) ──
  function renderSignals(res) {
    var sgn = res && res.signals;
    $("sig-asof").textContent = sgn ? "주간 브리핑 " + (sgn.asof || res.date) + " 기준 · ● 보유 종목 섹터" : "이 날 주간 브리핑 신호 없음(정산만 진행)";
    var m = (sgn && sgn.sectorScreen && sgn.sectorScreen.matrix) || {};
    $("matrix").innerHTML = SIG_ORDER.map(function (k) {
      var xs = m[k] || [];
      var list = xs.length ? "<ul>" + xs.map(function (x) {
        return '<li class="' + (S.held[x.code] ? "held" : "") + '"><span><span class="stock-name" style="font-size:13px">' + esc(x.name) +
          '</span> <span class="mx-sec">' + esc(x.sector || "") + '</span></span><span class="num muted">' + (x.score > 0 ? "+" : "") + (x.score == null ? "" : x.score) + "</span></li>";
      }).join("") + "</ul>" : '<div class="mx-empty">해당 종목 없음</div>';
      return '<div class="mx-cell" style="--c:' + SIG_C[k] + '"><h4>' + k + "<small>" + xs.length + '종목</small></h4><div class="mx-tag">' +
        SIG_SUB[k] + "</div>" + list + "</div>";
    }).join("");
    renderSectorMatrix(sgn && sgn.sectorFlow);
    var buy = (m["동반강세"] || []).length + (m["수급유입"] || []).length;
    return { buy: buy, down: (m["수급이탈"] || []).length + (m["동반약세"] || []).length };
  }

  // ── 섹터 x 수급 매트릭스 — 주간 브리핑(main index.html sectorFlow 렌더)을 그대로 옮김(주간 축 YTD/3M/1M/1W) ──
  var WB_AXES = ["YTD", "3M", "1M", "1W"], WB_KEYS = ["ytd", "m3", "m1", "chgPct"];
  var WB_SIG_C = { "동반강세": "#f04452", "수급이탈": "#fbbf24", "수급유입": "#2dd4bf", "동반약세": "#3182f6", "데이터부족": "#64748b" };
  function fmtAmt(v) { return (v > 0 ? "+" : "") + Math.round(v).toLocaleString(); }
  // 기관 세부(금융투자·투신(사모)·연기금·보험) 접기 — 기본 접힘(사이드바 옆 폭에 맞춤), 상태는 브라우저에 기억
  var sfOpen = false;
  try { sfOpen = localStorage.getItem("swing.sfDetail") === "1"; } catch (e) { /* 무시 */ }
  function sfMinW(det, etc, open) { return 640 + (open ? (det ? 4 : 1) * 78 : 0) + (etc ? 78 : 0); }
  function renderSectorMatrix(sfm) {
    var box = $("sector-matrix");
    if (!sfm || !(sfm.rows || []).length) { box.innerHTML = '<div class="muted" style="font-size:12px">섹터 신호 없음</div>'; return; }
    var heldSec = {};
    S.positions.forEach(function (p) { if (p.sector) heldSec[String(p.sector).replace(/[\s·・()]/g, "")] = 1; });
    var sfDet = sfm.rows.some(function (r) { return r.finInv != null; });
    var sfEtc = sfm.rows.some(function (r) { return r.etcCorp != null; });
    function col(v) { return v > 0 ? "#f04452" : v < 0 ? "#3182f6" : "inherit"; }
    function fp(v) {
      if (v == null || v === "") return '<td class="sf-p na">—</td>';
      return '<td class="sf-p" style="color:' + col(v) + '">' + (v > 0 ? "+" : "") + Number(v).toFixed(2) + "</td>";
    }
    function amt(v, det) {
      return '<td class="sf-a' + (det ? " sf-det" : "") + '" style="color:' + col(v) + '">' + (v == null ? "—" : fmtAmt(v)) + "</td>";
    }
    var rows = sfm.rows.map(function (r) {
      var sg = r.signal === "혼조" ? "" : (r.signal || "");            // 혼조는 표기 생략(주간 브리핑 규칙)
      var badge = sg ? '<span title="핵심수급(외인+기관) ' + fmtAmt(r.coreFlow != null ? r.coreFlow : (r.frgn || 0) + (r.orgn || 0)) +
        '억 · 가격추세=' + WB_AXES.join("/") + ' 3개 이상 동일 방향" style="color:' + (WB_SIG_C[sg] || "#94a3b8") +
        ';font-weight:600;font-size:11px">' + sg + "</span>" : "";
      var held = heldSec[String(r.name || "").replace(/[\s·・()]/g, "")] ? " held" : "";
      return '<tr class="sf-row' + held + '"><td class="sf-name">' + esc(r.name) + '</td><td class="sf-s">' + badge + "</td>" +
        WB_KEYS.map(function (k) { return fp(r[k]); }).join("") +
        amt(r.frgn) + amt(r.orgn) + (sfDet ? amt(r.finInv, 1) + amt(r.trust, 1) : "") + amt(r.fund, 1) + (sfDet ? amt(r.insur, 1) : "") +
        amt(r.prsn) + (sfEtc ? amt(r.etcCorp) : "") + "</tr>";
    }).join("");
    var th = function (t, det) { return "<th" + (det ? ' class="sf-det"' : "") + ">" + t + "</th>"; };
    var orgTh = '<th><button type="button" class="sf-toggle" aria-expanded="' + sfOpen + '" title="기관 세부(금융투자·투신(사모)·연기금·보험) ' +
      (sfOpen ? "접기" : "펼치기") + '">' + (sfDet ? "기관(합)" : "기관") + ' <span class="sf-caret">' + (sfOpen ? "◂" : "▸") + "</span></button></th>";
    var basis = sfm.chgBasis ? " · 1W=전주말 종가 대비" : "";
    var weak = sfm.neutralRatio ? " 또는 수급 미미(|외인+기관| &lt; 섹터 평소 규모의 " + Math.round(sfm.neutralRatio * 100) + "%)" : "";
    var foot = "가격추세 = " + WB_AXES.join("·") + "(%) 중 3개 이상 동일 방향" + basis + " · 핵심수급 = 외인+기관 주간 누적 · KIS 업종(KRX 산업분류)<br>" +
      '<span style="color:#f04452">동반강세</span>=가격강세+수급유입 · <span style="color:#fbbf24">수급이탈</span>=가격강세+수급이탈 · ' +
      '<span style="color:#2dd4bf">수급유입</span>=가격약세+수급유입 · <span style="color:#3182f6">동반약세</span>=가격약세+수급이탈 · ' +
      "공란=혼조(가격방향 불명확" + weak + ") · 데이터부족=일부 기간 결측 · 기관(합) 머리글을 누르면 기관 세부를 펼치거나 접습니다";
    box.innerHTML = '<details class="flow-details" open><summary>섹터 × 수급 매트릭스 — 가격 추세(%) vs 투자자 순매수 (주간, 억원) ▾</summary>' +
      '<div class="sf-wrap"><table class="sf-table' + (sfOpen ? "" : " det-hidden") + '" style="min-width:' + sfMinW(sfDet, sfEtc, sfOpen) +
      'px"><tr class="sf-head"><th>업종</th><th class="sf-sh">신호</th>' +
      WB_AXES.map(function (t) { return th(t); }).join("") + th("외인") + orgTh + (sfDet ? th("금융투자", 1) + th("투신(사모)", 1) : "") +
      th("연기금", 1) + (sfDet ? th("보험", 1) : "") + th("개인") + (sfEtc ? th("기타법인") : "") + "</tr>" + rows +
      '</table><div class="sf-foot">' + foot + "</div></div></details>";
    var tbl = box.querySelector(".sf-table"), btn = box.querySelector(".sf-toggle");
    btn.addEventListener("click", function () {
      sfOpen = !sfOpen;
      try { localStorage.setItem("swing.sfDetail", sfOpen ? "1" : "0"); } catch (e) { /* 무시 */ }
      tbl.classList.toggle("det-hidden", !sfOpen);
      tbl.style.minWidth = sfMinW(sfDet, sfEtc, sfOpen) + "px";
      btn.setAttribute("aria-expanded", sfOpen);
      btn.title = "기관 세부(금융투자·투신(사모)·연기금·보험) " + (sfOpen ? "접기" : "펼치기");
      btn.querySelector(".sf-caret").textContent = sfOpen ? "◂" : "▸";
    });
  }

  // ── 트레이딩 리포트(청산 거래 성과) — 손익 색은 한국식(빨강=이익·파랑=손실)으로 통일(2026-09-29) ──
  var RP = { period: "all", side: "all", sort: "date", limit: 10, day: null };
  var RP_SIDE = { long: ["Long", "var(--up-red)"], short: ["Short", "var(--down-blue)"], all: ["합계", "var(--kospi-blue)"] };
  function signCls(v) { return v > 0 ? "up" : v < 0 ? "down" : ""; }
  function wonS(v) { return v == null ? "—" : (v > 0 ? "+" : "") + won(v); }
  function isoWeek(d) {
    var t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    var day = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - day);
    var y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return t.getUTCFullYear() + "-" + Math.ceil(((t - y) / 864e5 + 1) / 7);
  }
  function periodBy(all, key) {               // 기간 필터 공용(청산 = exitDate, 진입 = validDate)
    var ref = (S.summary && S.summary.asof) || (all.length ? all[all.length - 1][key] : null);
    if (RP.period === "day") return all.filter(function (t) { return t[key] === RP.day; });
    if (RP.period === "all" || !ref) return all;
    var r = new Date(ref + "T00:00:00");
    return all.filter(function (t) {
      var d = new Date(t[key] + "T00:00:00");
      return RP.period === "month" ? (d.getFullYear() === r.getFullYear() && d.getMonth() === r.getMonth()) : isoWeek(d) === isoWeek(r);
    });
  }
  function rpFills() {
    var all = bySide(periodBy((S.fills || []).filter(function (o) { return o.validDate; }), "validDate"), RP.side);
    // 비중 채우기 미체결(상한 위에서 매일 취소)은 따로 세고 표에서 뺀다(2026-11-03)
    var waits = all.filter(function (o) { return o.topupOf && o.status === "cancelled"; });
    var fs = all.filter(function (o) { return !(o.topupOf && o.status === "cancelled"); }).slice().sort(function (a, b) { return a.validDate < b.validDate ? 1 : a.validDate > b.validDate ? -1 : 0; });
    var shown = fs.slice(0, RP.flimit || 10);
    var cnt = { filled: 0, cancelled: 0, skipped: 0 };
    fs.forEach(function (o) { cnt[o.status] = (cnt[o.status] || 0) + 1; });
    table($("fills"), [["진입일"], ["방향"], ["종목"], ["결과"], ["진입가", "r"], ["비중 / 수량", "r"], ["비고"]],
      shown.map(function (o) {
        var retryTag = (o.retry ? '<span class="flag" title="미도달 재주문 — 전날과 같은 진입·손절·목표가(재분석 없음)">재시도 ' + o.retry + "회</span> " : "")
          + (o.partial ? '<span class="flag" title="현금 부족으로 계획 ' + won(o.partial.planned) + '주 중 일부만 진입">부분 ' + won(o.partial.filled) + "/" + won(o.partial.planned) + "</span> " : "")
          + (o.topupOf ? '<span class="flag" title="PM 비중 채우기 — 원 진입가 리밋·현재 손절가로 잔여분 추가 주문, 체결 시 기존 포지션에 합침">비중 채우기 ' + (o.topup || 1) + "회째</span> " : "");
        return { key: o.decisionKey, cells: [td('<span class="num">' + esc((o.validDate || "").slice(5)) + '</span><small class="hold-fill">판단 ' + esc((o.created || "").slice(5)) + "</small>"),
          td('<span class="side-tag ' + sideOf(o) + '">' + (sideOf(o) === "long" ? "LONG" : "SHORT") + "</span>"),
          td(stock(o.name, o.code)), td('<span class="state ' + o.status + '">' + (STATUS[o.status] || o.status) + "</span>"),
          td('<span class="num">' + won(o.entry) + "</span>", "r"),
          td('<span class="num">' + wpct(o.weight) + '</span><small class="sub-qty">' + won(o.qty) + "주</small>", "r"),
          td(retryTag + basisTag({ source: o.source }) + (o.note ? ' <span class="muted">' + esc(o.note) + "</span>" : ""), "wrap")] };
      }), RP.side === "short" ? "Short 진입 내역 없음" : "이 기간 진입 내역이 없습니다");
    var more = $("fills-more");
    if (fs.length > shown.length) { more.hidden = false; more.textContent = "더 보기 (" + (fs.length - shown.length) + "건 남음)"; }
    else more.hidden = true;
    $("fill-caption").textContent = fs.length + "건 · 체결 " + cnt.filled + " · 미도달 취소 " + (cnt.cancelled || 0) + " · 스킵 " + (cnt.skipped || 0) +
      (waits.length ? " · 비중 채우기 미체결 " + waits.length + "건(표 제외)" : "");
  }
  function closedRounds() {                    // 끝난 포지션(swing/reflect.py closed_rounds 와 같은 묶음) — 거래 목록은 최신순
    var g = {};
    (S.trades || []).forEach(function (t) {
      var k = [t.code, sideOf(t), t.entryDate, t.decisionKey].join("|");
      if (!g[k]) g[k] = t;
    });
    return Object.keys(g).map(function (k) { return g[k]; }).filter(function (t) { return !t.partial; });
  }
  function rpReflect() {                       // 매매 복기(2026-11-02, swing/reflect.py) — 청산일 기준
    var rs = bySide(periodBy(S.reflections || [], "exitDate"), RP.side);
    var shown = rs.slice(0, RP.rlimit || 5);
    $("reflects").innerHTML = shown.length ? shown.map(function (r) {
      var verdict = r.text ? '<span class="flag ' + (r.right ? "done" : "miss") + '">' + (r.right ? "적중" : "빗나감") + "</span>" : "";
      var alpha = r.alphaPct != null ? '<span class="stock-code" title="' + esc(r.benchName + " " + pctTxt(r.benchPct)) + ' 기준">시장 대비 ' + pctTxt(r.alphaPct) + "</span>" : "";
      return '<div class="reflect-card"><div class="reflect-head"><span class="side-tag ' + sideOf(r) + '">' + (sideOf(r) === "long" ? "LONG" : "SHORT") + "</span>" +
        '<button type="button" class="reflect-name" data-key="' + esc(r.decisionKey || "") + '" title="진입 판단 원문 보기">' + esc(r.name) + "</button>" +
        verdict + basisTag({ source: r.source }) + '<span class="reason ' + esc(r.reason) + '">' + esc(tradeReason(r)) + "</span>" +
        '<span class="stock-code">' + esc((r.entryDate || "").slice(5)) + " → " + esc((r.exitDate || "").slice(5)) + " · " + (r.holdDays || 0) + "일</span>" +
        '<span class="reflect-ret">' + pnlBadge(r.retPct, pctTxt(r.retPct).replace(/^[+-]/, "")) + alpha + "</span></div>" +
        '<p class="reflect-text">' + esc(r.text || r.why || "복기 없음") + "</p></div>";
    }).join("") : '<div class="rp-note">' + (S.reflections && S.reflections.length ? "이 기간 복기가 없습니다" : "아직 복기가 없습니다 — 청산이 끝난 포지션부터 장 마감 후 배치에서 작성합니다") + "</div>";
    var more = $("reflects-more");
    if (rs.length > shown.length) { more.hidden = false; more.textContent = "더 보기 (" + (rs.length - shown.length) + "건 남음)"; }
    else more.hidden = true;
    var w = rs.filter(function (r) { return r.text && r.right; }).length, n = rs.filter(function (r) { return r.text; }).length;
    var wait = Math.max(0, bySide(periodBy(closedRounds(), "exitDate"), RP.side).length - rs.length);
    $("reflect-caption").textContent = (n ? n + "건 · 적중 " + w + " · 빗나감 " + (n - w) : "") +
      (wait ? (n ? " · " : "") + "복기 대기 " + wait + "건(장 마감 후 런마다 " + ((S.config && S.config.reflectMax) || 15) + "건씩 작성)" : "");
    rpDayReview();
  }
  function rpDayReview() {                     // 일 단위 조회 — 그날 판단 결과 요약(주문 안 낸 종목·미도달·스킵, LLM 없음)
    var el = $("reflect-day"), d = RP.period === "day" ? RP.day : null;
    if (!d) { el.hidden = true; return; }
    var p = RUN_CACHE[d] || (RUN_CACHE[d] = api("/api/swing/runs?date=" + encodeURIComponent(d)).catch(function () { return null; }));
    p.then(function (run) {
      if (!run || RP.period !== "day" || RP.day !== d) return;
      var cs = bySide((run.candidates || []).concat(run.shortCandidates || []), RP.side);
      var no = cs.filter(function (c) { return !c.ordered; });
      var fs = bySide((S.fills || []).filter(function (o) { return o.validDate === d; }), RP.side);
      var nc = fs.filter(function (o) { return o.status === "cancelled" && !o.topupOf; }).length, ns = fs.filter(function (o) { return o.status === "skipped"; }).length;
      el.innerHTML = '<span class="rp-note">신규 판단 ' + cs.length + " · 주문 " + (cs.length - no.length) + " · 미주문 " + no.length + " · 미도달 취소 " + nc + " · 스킵 " + ns + "</span>" +
        no.map(function (c) { return '<span class="flag" title="' + esc((c.why || "") + (c.pmNote ? " — " + c.pmNote : "")) + '">' + esc(c.name) + "</span>"; }).join("");
      el.hidden = false;
    });
  }
  function periodTrades(all) {
    var ref = (S.summary && S.summary.asof) || (all.length ? all[all.length - 1].exitDate : null);
    if (RP.period === "day") return all.filter(function (t) { return t.exitDate === RP.day; });
    if (RP.period === "all" || !ref) return all;
    var r = new Date(ref + "T00:00:00");
    return all.filter(function (t) {
      var d = new Date(t.exitDate + "T00:00:00");
      return RP.period === "month" ? (d.getFullYear() === r.getFullYear() && d.getMonth() === r.getMonth())
        : isoWeek(d) === isoWeek(r);
    });
  }
  function stats(ts) {
    var w = ts.filter(function (t) { return t.pnl > 0; }), l = ts.filter(function (t) { return t.pnl < 0; });
    var gp = w.reduce(function (a, t) { return a + t.pnl; }, 0), gl = -l.reduce(function (a, t) { return a + t.pnl; }, 0);
    var n = ts.length, rets = ts.map(function (t) { return t.retPct; });
    function avg(a) { return a.length ? a.reduce(function (x, y) { return x + y; }, 0) / a.length : null; }
    return { n: n, pnl: gp - gl, pf: gl > 0 ? gp / gl : (gp > 0 ? Infinity : null),
      win: n ? w.length / n * 100 : null, avgRet: avg(rets), exp: n ? (gp - gl) / n : null,
      avgWin: avg(w.map(function (t) { return t.retPct; })), avgLoss: avg(l.map(function (t) { return t.retPct; })),
      best: n ? Math.max.apply(null, rets) : null, worst: n ? Math.min.apply(null, rets) : null,
      hold: avg(ts.map(function (t) { return t.holdDays || 0; })) };
  }
  function pfTxt(v) { return v == null ? "—" : v === Infinity ? "∞" : v.toFixed(2); }
  function bySide(ts, sd) { return sd === "all" ? ts : ts.filter(function (t) { return sideOf(t) === sd; }); }

  function renderReport() {
    var all = S.trades.slice().sort(function (a, b) { return a.exitDate < b.exitDate ? -1 : a.exitDate > b.exitDate ? 1 : 0; });
    setCount("cnt-trades", all.length);
    rpDaySelect(all);
    var ts = periodTrades(all);
    var lbl = { all: "전체 기간", week: "이번 주", month: "이번 달", day: RP.day + " 하루" }[RP.period];
    $("rp-sub").textContent = lbl + " · 청산 " + ts.length + "건 · 세후(매도세 0.2%) · 기준일 " + ((S.summary && S.summary.asof) || "—");
    var dayMode = RP.period === "day";          // 일자 모드: 곡선·요약은 전체 기간을 보여 주고 선택일만 표시
    rpKpis(ts); rpCum(dayMode ? all : ts, dayMode ? RP.day : null); rpDaily(all, dayMode ? all : ts); rpCompare(ts); rpReasons(ts); rpDist(ts); rpReflect(); rpFills(); rpTrades(ts);
  }

  // 일자 선택 목록(청산일, 최신 먼저) — "일자" 모드일 때만 보임
  function rpDaySelect(all) {
    var sel = $("rp-day"), days = [], seen = {};
    all.forEach(function (t) { if (!seen[t.exitDate]) { seen[t.exitDate] = 1; days.push(t.exitDate); } });
    (S.fills || []).forEach(function (o) { if (o.validDate && !seen[o.validDate]) { seen[o.validDate] = 1; days.push(o.validDate); } });
    days.sort().reverse();
    if (!RP.day || days.indexOf(RP.day) < 0) RP.day = days[0] || null;
    var cur = Array.prototype.map.call(sel.options, function (o) { return o.value; }).join(",");
    if (cur !== days.join(",")) sel.innerHTML = days.map(function (d) { return "<option>" + d + "</option>"; }).join("");
    sel.value = RP.day || "";
    sel.hidden = RP.period !== "day";
  }

  // 일자별 요약 — 선택 기간 안의 청산일마다 건수·손익·승률·누적, 행 클릭 = 그 날짜 조회
  var DAILY_SHOW = 5;                          // 일자별 요약 기본 표시 일수 — 나머지는 접음(2026-11-03)
  function rpDaily(all, ts) {
    var days = {}, order = [];
    ts.forEach(function (t) {
      if (!days[t.exitDate]) { days[t.exitDate] = []; order.push(t.exitDate); }
      days[t.exitDate].push(t);
    });
    var acc = 0, rows = order.map(function (d) {
      var a = days[d], p = a.reduce(function (x, t) { return x + t.pnl; }, 0);
      acc += p;
      return { d: d, a: a, p: p, acc: acc };
    }).reverse();
    var maxAbs = Math.max.apply(null, rows.map(function (r) { return Math.abs(r.p); }).concat([1]));
    var total = rows.length, selAt = RP.period === "day" ? rows.map(function (r) { return r.d; }).indexOf(RP.day) : -1;
    var open = RP.dailyOpen || selAt >= DAILY_SHOW;       // 고른 날짜가 접힌 쪽이면 펼쳐서 보여 준다
    if (!open) rows = rows.slice(0, DAILY_SHOW);
    var h = '<thead><tr><th>청산일</th><th class="r">건수</th><th class="r">Long · Short</th><th class="r">승률</th>' +
      '<th class="r">평균 수익률</th><th class="r">실현 손익</th><th></th><th class="r">누적 손익</th></tr></thead><tbody>';
    h += rows.length ? rows.map(function (r) {
      var n = r.a.length, w = r.a.filter(function (t) { return t.pnl > 0; }).length;
      var l = r.a.filter(function (t) { return sideOf(t) === "long"; }).length;
      var avg = r.a.reduce(function (x, t) { return x + t.retPct; }, 0) / n;
      return '<tr data-day="' + r.d + '"' + (RP.period === "day" && r.d === RP.day ? ' class="sel"' : "") + ' title="' + r.d + ' 조회">' +
        '<td class="num">' + r.d + "</td>" + '<td class="r num">' + n + "건</td>" +
        '<td class="r num">' + l + " · " + (n - l) + "</td>" + '<td class="r num">' + (w / n * 100).toFixed(0) + "%</td>" +
        '<td class="r">' + pct(avg) + "</td>" + '<td class="r num ' + signCls(r.p) + '">' + wonS(r.p) + "</td>" +
        '<td class="dcell"><div class="dbar"><span class="' + (r.p >= 0 ? "l" : "s") + '" style="width:' + (Math.abs(r.p) / maxAbs * 50) + '%"></span></div></td>' +
        '<td class="r num ' + signCls(r.acc) + '">' + wonS(r.acc) + "</td></tr>";
    }).join("") : '<tr class="empty"><td colspan="8">이 기간 청산 거래가 없습니다</td></tr>';
    $("rp-daily").innerHTML = h + "</tbody>";
    var more = $("daily-more");
    more.hidden = total <= DAILY_SHOW || selAt >= DAILY_SHOW;
    more.textContent = RP.dailyOpen ? "접기" : "이전 " + (total - DAILY_SHOW) + "일 더 보기";
  }

  // ① 핵심 지표
  function rpKpis(ts) {
    var a = stats(ts), L = stats(bySide(ts, "long")), Sh = stats(bySide(ts, "short"));
    function sub(f) { return "Long " + f(L) + " · Short " + f(Sh); }
    var k = [
      ["실현 손익", '<span class="' + signCls(a.pnl) + '">' + (a.n ? wonS(a.pnl) + "원" : "—") + "</span>",
        sub(function (s) { return s.n ? '<span class="' + signCls(s.pnl) + '">' + wonS(s.pnl) + "</span>" : "—"; })],
      ["Profit Factor", pfTxt(a.pf), sub(function (s) { return pfTxt(s.pf); }) + " · 1 초과 = 이익 우위"],
      ["승률", a.win == null ? "—" : a.win.toFixed(1) + "%", sub(function (s) { return s.win == null ? "—" : s.win.toFixed(0) + "%"; })],
      ["거래당 기대값", '<span class="' + signCls(a.exp) + '">' + (a.exp == null ? "—" : wonS(a.exp) + "원") + "</span>",
        "평균 수익률 " + (a.avgRet == null ? "—" : pct(a.avgRet))]
    ];
    $("rp-kpis").innerHTML = k.map(function (x) {
      return '<div class="kpi"><div class="kpi-lbl">' + x[0] + '</div><div class="kpi-val">' + x[1] + '</div><div class="kpi-sub">' + x[2] + "</div></div>";
    }).join("");
  }

  // ② 누적 실현손익(청산일 기준) — 합계·Long·Short 3선, 크로스헤어 툴팁
  function rpCum(ts, markDay) {
    var box = $("rp-cum");
    if (!ts.length) { box.innerHTML = '<div class="empty-chart">이 기간 청산 거래가 없습니다</div>'; $("rp-cum-legend").innerHTML = ""; return; }
    var dates = [], seen = {};
    ts.forEach(function (t) { if (!seen[t.exitDate]) { seen[t.exitDate] = 1; dates.push(t.exitDate); } });
    var series = ["all", "long", "short"].map(function (sd) {
      var acc = 0, pts = dates.map(function (d) {
        bySide(ts, sd).forEach(function (t) { if (t.exitDate === d) acc += t.pnl; });
        return acc;
      });
      return { sd: sd, pts: pts, any: bySide(ts, sd).length > 0 };
    }).filter(function (s) { return s.any; });
    var W = box.clientWidth || 800, H = box.clientHeight || 220, m = { l: 64, r: 12, t: 12, b: 24 };
    var vals = [0];
    series.forEach(function (s) { vals = vals.concat(s.pts); });
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals), pad = (hi - lo) * 0.12 || 1e5;
    lo -= pad; hi += pad;
    var n = dates.length;
    var x = function (i) { return m.l + (n === 1 ? (W - m.l - m.r) / 2 : i * (W - m.l - m.r) / (n - 1)); };
    var y = function (v) { return m.t + (hi - v) / (hi - lo) * (H - m.t - m.b); };
    var svg = '<svg viewBox="0 0 ' + W + " " + H + '"><g class="axis">';
    for (var k = 0; k <= 4; k++) {
      var v = lo + (hi - lo) * k / 4;
      svg += '<line class="gridline" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>' +
        '<text x="' + (m.l - 6) + '" y="' + (y(v) + 3) + '" text-anchor="end">' + (v / 1e4).toFixed(0) + "만</text>";
    }
    var step = Math.max(1, Math.ceil(n / 7));
    dates.forEach(function (d, i) {
      if (i % step === 0 || i === n - 1)
        svg += '<text x="' + x(i) + '" y="' + (H - 6) + '" text-anchor="' + (i === 0 && n > 1 ? "start" : i === n - 1 && n > 1 ? "end" : "middle") + '">' + d.slice(5) + "</text>";
    });
    svg += '</g><line class="base" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y(0) + '" y2="' + y(0) + '"/>';
    var mi = markDay ? dates.indexOf(markDay) : -1;
    if (mi >= 0) {
      svg += '<line class="mark-ln" x1="' + x(mi) + '" x2="' + x(mi) + '" y1="' + m.t + '" y2="' + (H - m.b) + '"/>' +
        '<text class="mark-tx" x="' + x(mi) + '" y="' + (m.t + 10) + '" text-anchor="' + (mi > n / 2 ? "end" : "start") + '" dx="' +
        (mi > n / 2 ? -6 : 6) + '">' + markDay.slice(5) + " 조회</text>";
    }
    series.forEach(function (s) {
      svg += '<path class="cum-ln ' + s.sd + '" d="M' + s.pts.map(function (v, i) { return x(i) + "," + y(v); }).join("L") + '"/>';
    });
    svg += '<line class="cross" id="rp-cross" y1="' + m.t + '" y2="' + (H - m.b) + '" visibility="hidden"/>';
    series.forEach(function (s) { svg += '<circle class="cum-dot ' + s.sd + '" id="rp-dot-' + s.sd + '" r="4" visibility="hidden"/>'; });
    svg += '<rect x="' + m.l + '" y="0" width="' + (W - m.l - m.r) + '" height="' + H + '" fill="transparent" id="rp-hit"/></svg>';
    box.innerHTML = svg + '<div class="tip" id="rp-tip" hidden></div>';
    $("rp-cum-legend").innerHTML = series.map(function (s) {
      var last = s.pts[s.pts.length - 1];
      return '<span><i class="lg ' + s.sd + '"></i>' + RP_SIDE[s.sd][0] + ' <b class="' + signCls(last) + '">' + wonS(last) + "</b></span>";
    }).join("");
    var hit = $("rp-hit"), tip = $("rp-tip"), cross = $("rp-cross");
    hit.addEventListener("mousemove", function (ev) {
      var rect = box.getBoundingClientRect(), px = (ev.clientX - rect.left) * W / rect.width;
      var i = n === 1 ? 0 : Math.max(0, Math.min(n - 1, Math.round((px - m.l) / ((W - m.l - m.r) / (n - 1)))));
      cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
      var h = "<b>" + dates[i] + "</b>";
      series.forEach(function (s) {
        var d = $("rp-dot-" + s.sd);
        d.setAttribute("cx", x(i)); d.setAttribute("cy", y(s.pts[i])); d.setAttribute("visibility", "visible");
        h += RP_SIDE[s.sd][0] + " " + wonS(s.pts[i]) + "원<br>";
      });
      tip.hidden = false; tip.innerHTML = h;
      var left = x(i) * rect.width / W + 12;
      if (left + tip.offsetWidth > rect.width) left -= tip.offsetWidth + 24;
      tip.style.left = left + "px"; tip.style.top = "6px";
    });
    hit.addEventListener("mouseleave", function () {
      tip.hidden = true; cross.setAttribute("visibility", "hidden");
      series.forEach(function (s) { $("rp-dot-" + s.sd).setAttribute("visibility", "hidden"); });
    });
  }

  // ③ Long vs Short 비교표 — 두 방향 모두 거래가 있을 때만 더 좋은 값 강조
  function rpCompare(ts) {
    var st = { long: stats(bySide(ts, "long")), short: stats(bySide(ts, "short")), all: stats(ts) };
    var both = st.long.n && st.short.n;
    var rows = [
      ["청산 거래", function (s) { return s.n + "건"; }, null],
      ["실현 손익", function (s) { return s.n ? '<span class="' + signCls(s.pnl) + '">' + wonS(s.pnl) + "</span>" : "—"; }, "pnl"],
      ["Profit Factor", function (s) { return pfTxt(s.pf); }, "pf"],
      ["승률", function (s) { return s.win == null ? "—" : s.win.toFixed(1) + "%"; }, "win"],
      ["평균 수익률", function (s) { return s.avgRet == null ? "—" : pct(s.avgRet); }, "avgRet"],
      ["거래당 기대값", function (s) { return s.exp == null ? "—" : '<span class="' + signCls(s.exp) + '">' + wonS(s.exp) + "</span>"; }, "exp"],
      ["평균 이익 / 평균 손실", function (s) { return (s.avgWin == null ? "—" : pct(s.avgWin)) + " / " + (s.avgLoss == null ? "—" : pct(s.avgLoss)); }, null],
      ["최대 이익 / 최대 손실", function (s) { return (s.best == null ? "—" : pct(s.best)) + " / " + (s.worst == null ? "—" : pct(s.worst)); }, null],
      ["평균 보유", function (s) { return s.hold == null ? "—" : s.hold.toFixed(1) + "일"; }, null]
    ];
    var h = '<thead><tr><th>지표</th>' + ["long", "short", "all"].map(function (sd) {
      return '<th class="r"><span class="cmp-h" style="--c:' + RP_SIDE[sd][1] + '">' + RP_SIDE[sd][0] + "</span></th>";
    }).join("") + "</tr></thead><tbody>";
    rows.forEach(function (r) {
      var best = null;
      if (both && r[2]) {
        var a = st.long[r[2]], b = st.short[r[2]];
        if (a != null && b != null && a !== b) best = a > b ? "long" : "short";
      }
      h += "<tr><td>" + r[0] + "</td>" + ["long", "short", "all"].map(function (sd) {
        var off = sd !== "all" && !st[sd].n;
        return '<td class="r num' + (off ? " off" : "") + (best === sd ? " best" : "") + '">' + (off ? "—" : r[1](st[sd])) + "</td>";
      }).join("") + "</tr>";
    });
    $("rp-compare").innerHTML = h + "</tbody>";
    $("rp-compare-note").textContent = both ? "굵게 = Long·Short 중 더 좋은 값" : "한쪽 방향 거래가 없어 비교 강조는 생략";
  }

  // ④ 청산 사유 — 평균 수익률 높은 순(이익 사유 위), 막대 = 건수, 칩 = 평균 수익률, 기여 = 손익 합
  function rpReasons(ts) {
    var g = {};
    ts.forEach(function (t) { (g[t.reason] = g[t.reason] || []).push(t); });
    var keys = Object.keys(g).map(function (k) {
      var a = g[k], avg = a.reduce(function (x, t) { return x + t.retPct; }, 0) / a.length;
      return { k: k, n: a.length, avg: avg, pnl: a.reduce(function (x, t) { return x + t.pnl; }, 0),
        l: a.filter(function (t) { return sideOf(t) === "long"; }).length, s: a.filter(function (t) { return sideOf(t) === "short"; }).length };
    }).sort(function (a, b) { return b.avg - a.avg; });
    var maxN = Math.max.apply(null, keys.map(function (r) { return r.n; }).concat([1]));
    $("rp-reasons").innerHTML = keys.length ? keys.map(function (r) {
      return '<div class="rs-row"><span class="reason ' + r.k + '">' + (REASON[r.k] || r.k) + "</span>" +
        '<div class="rs-bar"><span class="' + signCls(r.avg) + '" style="width:' + (r.n / maxN * 100) + '%"></span></div>' +
        '<span class="rs-n num">' + r.n + '건 <small>L' + r.l + " · S" + r.s + "</small></span>" +
        '<span class="rs-chip ' + signCls(r.avg) + '">' + pctTxt(r.avg) + "</span>" +
        '<span class="rs-pnl num ' + signCls(r.pnl) + '">' + wonS(r.pnl) + "원</span></div>";
    }).join("") : '<div class="muted" style="font-size:13px">이 기간 청산 거래가 없습니다</div>';
  }

  // ⑤ 수익률 분포 — 2%p 구간, 막대 위 건수 직접 표기
  function rpDist(ts) {
    var edges = [-Infinity, -8, -6, -4, -2, 0, 2, 4, 6, 8, Infinity];
    var labels = ["≤−8", "−8~−6", "−6~−4", "−4~−2", "−2~0", "0~2", "2~4", "4~6", "6~8", "≥8"];
    var cnt = labels.map(function () { return 0; });
    ts.forEach(function (t) {
      for (var i = 0; i < labels.length; i++) if (t.retPct >= edges[i] && t.retPct < edges[i + 1]) { cnt[i]++; break; }
    });
    var mx = Math.max.apply(null, cnt.concat([1]));
    $("rp-dist").innerHTML = ts.length ? '<div class="dist">' + cnt.map(function (c, i) {
      return '<div class="dist-col" title="' + labels[i] + "%: " + c + '건"><span class="dist-n">' + (c || "") + '</span>' +
        '<span class="dist-bar ' + (i < 5 ? "down" : "up") + '" style="height:' + (c / mx * 100) + '%"></span>' +
        '<span class="dist-lbl">' + labels[i] + "</span></div>";
    }).join("") + '</div><div class="dist-foot">거래별 수익률(%) · 손절·목표 구간에 몰리는지, 꼬리 손실이 있는지 확인</div>'
      : '<div class="muted" style="font-size:13px">이 기간 청산 거래가 없습니다</div>';
  }

  // ⑥ 청산 내역 — 방향 필터·정렬·최근 N건 + 더 보기
  function rpTrades(ts0) {
    var ts = bySide(ts0, RP.side).slice();
    if (RP.sort === "date") ts.sort(function (a, b) { return a.exitDate < b.exitDate ? 1 : a.exitDate > b.exitDate ? -1 : 0; });
    else if (RP.sort === "best") ts.sort(function (a, b) { return b.retPct - a.retPct; });
    else ts.sort(function (a, b) { return a.retPct - b.retPct; });
    var shown = ts.slice(0, RP.limit);
    table($("trades"), [["청산일"], ["방향"], ["종목"], ["사유"], ["진입 → 청산", "r"], ["보유", "r"], ["수익률 · 손익", "r"]],
      shown.map(function (t) {
        return { key: t.decisionKey, cells: [td('<span class="num">' + t.exitDate.slice(5) + "</span>"),
          td('<span class="side-tag ' + sideOf(t) + '">' + (sideOf(t) === "long" ? "LONG" : "SHORT") + "</span>"),
          td(stock(t.name, t.code, "진입 " + (t.entryDate || "").slice(5), null, testTag(t))),
          td(t.exitDecisionKey
            ? '<button type="button" class="reason ' + t.reason + ' name-link" data-key="' + esc(t.exitDecisionKey) + '" title="청산 판단 원문 보기">' + esc(tradeReason(t)) + " ›</button>"
            : '<span class="reason ' + t.reason + '"' + (t.note ? ' title="' + esc(t.note) + '"' : "") + ">" + esc(tradeReason(t)) + "</span>"),
          td('<div class="stock-info" style="align-items:flex-end"><span class="num">' + won(t.entryPrice) + " → " + won(t.exitPrice) +
            '</span><span class="stock-code">' + won(t.qty) + "주</span></div>", "r"),
          td('<span class="num">' + t.holdDays + "일</span>", "r"),
          td('<div class="stock-info" style="align-items:flex-end">' + pnlBadge(t.retPct, pctTxt(t.retPct).replace(/^[+-]/, "")) +
            '<span class="stock-code ' + signCls(t.pnl) + '">' + wonS(t.pnl) + "원</span></div>", "r")] };
      }), RP.side === "short" ? "Short 청산 내역 없음" : "이 기간 청산 내역이 없습니다");
    var more = $("trades-more");
    if (ts.length > RP.limit) { more.hidden = false; more.textContent = "더 보기 (" + (ts.length - RP.limit) + "건 남음)"; }
    else more.hidden = true;
    $("trade-caption").textContent = ts.length + "건 중 " + shown.length + "건 표시 · 행을 누르면 진입 판단, 사유 ›는 매도 판단";
  }

  function segBind(id, key, reset) {
    document.querySelectorAll("#" + id + " button").forEach(function (b) {
      b.addEventListener("click", function () {
        RP[key] = b.dataset.v;
        if (reset) RP.limit = 10;
        document.querySelectorAll("#" + id + " button").forEach(function (x) { x.classList.toggle("active", x === b); });
        renderReport();
      });
    });
  }
  segBind("rp-period", "period", true);
  $("rp-day").addEventListener("change", function () { RP.day = this.value; RP.limit = 10; renderReport(); });
  $("rp-daily").addEventListener("click", function (e) {
    var tr = e.target.closest("tr[data-day]");
    if (!tr) return;
    RP.period = "day"; RP.day = tr.getAttribute("data-day"); RP.limit = 10;
    document.querySelectorAll("#rp-period button").forEach(function (x) { x.classList.toggle("active", x.dataset.v === "day"); });
    renderReport();
  });
  segBind("trade-filter", "side", true);
  $("fills-more").addEventListener("click", function () { RP.flimit = (RP.flimit || 10) + 20; rpFills(); });
  $("reflects-more").addEventListener("click", function () { RP.rlimit = Infinity; rpReflect(); });
  $("daily-more").addEventListener("click", function () { RP.dailyOpen = !RP.dailyOpen; renderReport(); });
  segBind("trade-sort", "sort", false);
  $("trades-more").addEventListener("click", function () { RP.limit += 20; renderReport(); });

  // ── Long·Short 포트폴리오(현재 보유 구성: 노출·비중·섹터) ──
  function renderHoldingsPF(ps, summary) {
    var total = summary.equity || 1, cash = cashNow(summary) || 0;
    var L = ps.filter(function (p) { return sideOf(p) === "long"; });
    var Sh = ps.filter(function (p) { return sideOf(p) === "short"; });
    function sum(a, f) { return a.reduce(function (x, p) { return x + (f(p) || 0); }, 0); }
    function val(p) { return p.value; }
    function unreal(p) { return (p.value || 0) * (p.unrealPct || 0) / (100 + (p.unrealPct || 0)); }
    function pc(v) { return (v / total * 100).toFixed(1) + "%"; }
    function sgn(v) { return (v > 0 ? "+" : "") + won(v); }
    function cls(v) { return v > 0 ? "up" : v < 0 ? "down" : ""; }
    var lv = sum(L, val), sv = sum(Sh, val), ul = sum(L, unreal), us = sum(Sh, unreal);
    setCount("cnt-pf", ps.length);
    $("pf-asof").textContent = "현재 보유 기준(" + (summary.asof || "—") + " 종가) · 비중 = 평가금액 ÷ 총자산 " + won(total) + "원";
    var maxV = Math.max.apply(null, ps.map(val).concat([0]));
    var tiles = [
      ["총자산", won(total) + "원", "현금 " + won(cash) + "원 · " + pc(cash)],
      ["Long 노출", '<span class="up">' + won(lv) + "원</span>", L.length + "종목 · " + pc(lv)],
      ["Short 노출", '<span class="down">' + won(sv) + "원</span>", Sh.length + "종목 · " + pc(sv)],
      ["총노출 · 순노출", pc(lv + sv) + " · " + (lv - sv > 0 ? "+" : "") + pc(lv - sv),
        "Gross " + won(lv + sv) + "원 · Net " + (lv - sv > 0 ? "+" : "") + won(lv - sv) + "원"],
      ["미실현 손익", '<span class="' + cls(ul + us) + '">' + sgn(ul + us) + "원</span>", "Long " + sgn(ul) + " · Short " + sgn(us)],
      ["보유 종목", ps.length + "종목", "Long " + L.length + " · Short " + Sh.length],
      ["최대 비중", ps.length ? pc(maxV) : "—", "종목당 상한 " + (((S.config && S.config.maxWeight) || 0.1) * 100) + "%"],
      ["섹터 수", Object.keys(ps.reduce(function (a, p) { a[p.sector || "-"] = 1; return a; }, {})).length + "개", "보유 종목 기준"]
    ];
    var col = summary.collateral;
    if (col && col.mode === "subst") {                 // Short 담보 여력(2026-10-18, 주식 대용)
      var use = col.usePct || 0, ucls = col.room < 0 ? "down" : use >= 80 ? "warn" : "";
      tiles.push(["Short 담보 여력",
        '<span class="' + (col.room < 0 ? "down" : "") + '">' + won(col.room) + "원</span><small>평가액의 " + pc(col.room) + "</small>",
        '<div class="col-bar" title="요구 담보 ÷ (현금 + 대용가)"><span class="' + ucls + '" style="width:' + Math.min(use, 100) + '%"></span></div>' +
        "사용률 " + use.toFixed(1) + "% · 요구 담보 " + won(col.req) + "원 (Short 평가액 × " + Math.round(col.margin * 100) + "%) · 담보 = 현금 " + won(col.cash) +
        "원 + 대용가 " + won(col.subst) + "원 (Long × " + Math.round(col.substRate * 100) + "%)" +
        (col.pledged > 0 ? ' · <span class="down">현금 묶임 ' + won(col.pledged) + "원</span>" : "") +
        (col.room < 0 ? ' · <span class="down">담보 부족 — 다음 영업일 반대매매</span>' : ""), "wide4"]);
    }
    $("pf-tiles").innerHTML = tiles.map(function (x) {
      return '<div class="port-item' + (x[3] ? " " + x[3] : "") + '"><span class="port-lbl">' + x[0] + '</span><span class="port-val">' + x[1] +
        '</span><span class="port-sub">' + x[2] + "</span></div>";
    }).join("");
    var base = Math.max(total, lv + sv + cash);
    $("pf-exposure").innerHTML = '<div class="exp-bar"><span class="b-long" style="width:' + (lv / base * 100) + '%"></span>' +
      '<span class="b-short" style="width:' + (sv / base * 100) + '%"></span><span class="b-cash" style="width:' + (cash / base * 100) + '%"></span></div>' +
      '<div class="exp-legend"><span><i style="background:var(--up-red)"></i>Long<b>' + pc(lv) + "</b></span>" +
      '<span><i style="background:var(--down-blue)"></i>Short<b>' + pc(sv) + "</b></span>" +
      '<span><i style="background:rgba(148,163,184,.5)"></i>현금<b>' + pc(cash) + "</b></span></div>";

    // 섹터별 노출 표는 성과 기여도 표로 합침(2026-11-06) — renderAttrib 의 Long·Short·순노출·순비중 칸
    var sorted = ps.slice().sort(function (a, b) { return (b.value || 0) - (a.value || 0); });
    table($("pf-holdings"), [["방향"], ["종목"], ["섹터"], ["평가금액", "r"], ["비중"], ["평가손익", "r"], ["보유일"]],
      sorted.map(function (p) {
        return { key: p.decisionKey, cells: [td('<span class="side-tag ' + sideOf(p) + '">' + sideOf(p).toUpperCase() + "</span>"),
          td(stock(p.name, p.code, null, null, testTag(p))), td('<span class="sec-name">' + esc(p.sector || "") + "</span>"),
          td('<span class="num">' + won(p.value) + "</span>", "r"),
          td('<span class="wbar ' + sideOf(p) + '" style="width:' + Math.max(4, (p.value || 0) / (maxV || 1) * 90) + 'px"></span>' +
            '<span class="num">' + pc(p.value || 0) + "</span>"),
          td(pnlCell(p), "r"), td(holdBar(p.holdDay))] };
      }), "보유 종목 없음");
  }

  // ── 성과 기여도(2026-11-05) — /api/swing/attribution(swing/attrib.py). 기여도(%p) = 손익 ÷ 기간 시작 평가액, 종목 합 + 기타 = 기간 수익률 ──
  var AT = { period: "day", side: "all", view: "dir", data: null, at: 0, open: {}, retry: null };
  try {
    AT.period = localStorage.getItem("swing.atPeriod") || "day"; AT.side = localStorage.getItem("swing.atSide") || "all";
    AT.view = localStorage.getItem("swing.atView") || "dir";
  } catch (e) { /* 무시 */ }
  function loadAttrib(force) {
    if (!force && AT.data && Date.now() - AT.at < 30000) return;   // 장중 10초 갱신마다 부르지 않게 30초 간격
    AT.at = Date.now();
    api("/api/swing/attribution").then(function (d) {
      AT.data = d; renderAttrib();
      // 분해용 종가를 서버가 백그라운드로 받는 중이면 잠시 뒤 다시(2026-11-06)
      if (d.closesPending && !AT.retry) AT.retry = setTimeout(function () { AT.retry = null; loadAttrib(true); }, 8000);
    }).catch(function () { /* 보조 정보 */ });
  }
  function ppTxt(v) { return v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "%p"; }
  function ppCell(v) { return '<span class="num ' + (v > 0 ? "up" : v < 0 ? "down" : "") + '">' + ppTxt(v) + "</span>"; }
  function atWon(v) { return '<span class="num ' + (v > 0 ? "up" : v < 0 ? "down" : "") + '">' + (v > 0 ? "+" : "") + won(v) + "</span>"; }   // 기존 wonS(부호 붙은 평문)와 이름 분리 — 같은 이름이 덮어써 툴팁에 HTML 이 새던 버그(2026-11-06)
  // Long·Short 포지션 막대(2026-11-10) — 가운데 기준 오른쪽 빨강 = Long, 왼쪽 파랑 = Short 현재 평가금액. max = 표에서 가장 큰 한쪽 노출
  function atPosBar(l, s, max) {
    if (!l && !s) return '<div class="dbar" title="현재 보유 없음(청산)"></div>';
    var w = function (v) { return Math.min(50, v / (max || 1) * 50); };
    return '<div class="dbar" title="Long ' + (l ? eok(l) : "—") + " · Short " + (s ? eok(s) : "—") + '">' +
      (s ? '<span class="s" style="width:' + w(s) + '%"></span>' : "") + (l ? '<span class="l" style="width:' + w(l) + '%"></span>' : "") + "</div>";
  }
  // 선정·트레이딩 분해(2026-11-06) — 행의 split {sel, ent, ext, miss}(원). 분해 못 한 종목(종가 미확보)은 none 으로 따로
  function atSplitSum(rows) {
    var T = { sel: 0, ent: 0, ext: 0, cost: 0, miss: 0, mkt: 0, nMktNone: 0, none: 0, nNone: 0, n: 0 };
    rows.forEach(function (e) {
      if (!e.split) { T.none += e.pnl; T.nNone += 1; return; }
      T.sel += e.split.sel; T.ent += e.split.ent; T.ext += e.split.ext; T.cost += e.split.cost || 0; T.miss += e.split.miss || 0; T.n += 1;
      if (e.split.mkt == null) T.nMktNone += 1; else T.mkt += e.split.mkt;
    });
    T.pure = T.sel - T.mkt;          // 시장 미분리(지수 없음) 종목의 선정은 PM 선정 쪽에 남긴다
    return T;
  }
  function atSplitCells(x, base, e) {
    var dash = '<span class="at-mut" title="판단일·청산일 종가를 아직 못 받아 분해하지 못함">—</span>';
    if (!x || (e == null && !x.n)) return td(dash, "r") + td(dash, "r") + td(dash, "r") + td(dash, "r") + td(dash, "r");
    var pe = x.ent + (x.miss || 0);
    var tip = "체결가 효과 " + (pe > 0 ? "+" : "") + won(pe) + "원" + (x.miss ? " · 미체결 기회손익 " + (x.miss > 0 ? "−" : "+") + won(Math.abs(x.miss)) + "원" : "") +
      (e == null && x.nNone ? " · 미분해 " + x.nNone + "종목 제외" : "");
    // 시장 = 상장시장 지수(β = 1) 같은 기간 등락 × 계획 금액, PM 선정 = 선정 − 시장효과
    var noMkt = e != null ? x.mkt == null : !!x.nMktNone, mk = x.mkt || 0, pu = x.sel - mk;
    var mTip = (e != null && x.mkt == null) ? "지수를 아직 못 받아 시장 효과를 나누지 못함 — PM 선정 = 선정 전체"
      : won(mk) + "원" + (noMkt ? " · 지수 미수신 " + x.nMktNone + "종목 제외" : "");
    return td(e != null && x.mkt == null ? '<span class="at-mut" title="' + esc(mTip) + '">—</span>'
        : '<span title="' + esc(mTip) + '">' + ppCell(mk / base * 100) + (noMkt ? '<sup class="at-mut">†</sup>' : "") + "</span>", "r") +
      td('<span title="선정 ' + (x.sel > 0 ? "+" : "") + won(x.sel) + "원 − 시장효과 " + (mk > 0 ? "+" : "") + won(mk) + "원 = " +
        (pu > 0 ? "+" : "") + won(pu) + '원">' + ppCell(pu / base * 100) + "</span>", "r") +
      td('<span title="' + esc(tip) + '">' + ppCell(x.ent / base * 100) + (x.miss ? '<sup class="at-mut">*</sup>' : "") + "</span>", "r") +
      td('<span title="' + won(x.ext) + '원">' + ppCell(x.ext / base * 100) + "</span>", "r") +
      td('<span title="' + won(x.cost || 0) + '원">' + ppCell((x.cost || 0) / base * 100) + "</span>", "r");
  }
  function renderAttrib() {
    var d = AT.data;
    if (!d) return;
    // 당일을 낼 수 없으면(정산 뒤인데 전일 종가 기록 전) 누적으로 대신 보여준다 — 빈 표 대신(2026-11-06)
    var per = AT.period, fallback = per === "day" && (d.day || {}).available === false;
    if (fallback) per = "all";
    ["at-period", "at-side", "at-view"].forEach(function (id) {
      var v = id === "at-period" ? per : id === "at-side" ? AT.side : AT.view;
      $(id).querySelectorAll("button").forEach(function (b) { b.classList.toggle("active", b.dataset.v === v); });
    });
    var P = d[per] || {}, side = AT.side, base = P.base || 1;
    var codes = (P.byCode || []).filter(function (e) { return side === "all" || e.side === side; });
    var when = (fallback ? '<span class="at-fb">당일 기여도는 종목별 전일 종가를 기록한 정산(11/6 17:05)부터 나옵니다 — 누적을 대신 표시합니다</span><br>' : "") + (per === "day"
      ? "당일 " + (d.date || "").slice(5) + (d.live ? " 장중" + (S.summary && S.summary.liveTs ? " " + S.summary.liveTs.slice(0, 5) : "") : " 종가") +
        " · 기준 = 직전 영업일 종가 평가액 " + won(P.base) + "원"
      : "누적(운용 시작 이후" + (d.live ? " · 오늘 장중 포함" : "") + ") · 기준 = 초기 자본 " + won(P.base) + "원");
    var sum = codes.reduce(function (a, e) { return a + e.pnl; }, 0);
    $("at-sum").innerHTML = when + " · 기여도 = 손익 ÷ 기준<br>" + (side === "all"
      ? "종목 기여 합계 <b>" + ppTxt(P.sum / base * 100) + '</b> + 기타 <span title="세금·대차료·반올림 등 종목에 나누지 않은 몫">' + ppTxt(P.residualPct) +
        "</span> = 기간 수익률 <b>" + pctTxt(P.totalPct) + "</b> (" + atWon(P.total) + "원)"
      : (side === "long" ? "Long" : "Short") + " 기여 합계 <b>" + ppTxt(sum / base * 100) + "</b> (" + atWon(sum) + "원) · " + codes.length + "종목");
    var split = AT.view === "split";
    if (split) {
      var T = atSplitSum(codes);
      $("at-sum").innerHTML += '<br><span class="at-split">' +
        '<span title="판단일 종가에 계획 수량을 샀다고 치고 끝 가격(청산일 종가·현재가)까지 — PM 종목 선정 몫">선정 <b>' + ppTxt(T.sel / base * 100) + "</b></span>" +
        ' <span class="at-mut">(<span title="상장시장 지수(코스피·코스닥) 같은 기간 등락 × 계획 금액, β = 1">시장효과 ' + ppTxt(T.mkt / base * 100) +
        '</span> · <span title="선정 − 시장효과 — 시장 대비 종목을 잘 고른 몫">PM 선정 ' + ppTxt(T.pure / base * 100) + "</span>)</span> · " +
        '<span title="판단일 종가 대비 실제 평단(싸게 샀으면 +) − 미체결 기회손익">진입 <b>' + ppTxt(T.ent / base * 100) + "</b></span> · " +
        '<span title="실제 청산가 − 청산일 종가(장중 손절·익절이 종가보다 나았으면 +)">청산 <b>' + ppTxt(T.ext / base * 100) + "</b></span> · " +
        '<span title="거래세(Long 매도·Short 진입 0.2%) + 대차료(Short 연 4%) — 수수료·슬리피지는 미반영">비용 <b>' + ppTxt(T.cost / base * 100) + "</b></span>" +
        (T.miss ? ' <span class="at-mut">(진입 중 미체결 기회손익 ' + ppTxt(-T.miss / base * 100) + ")</span>" : "") +
        (T.nNone ? ' · <span class="at-mut" title="판단일·청산일 종가를 아직 못 받은 종목">미분해 ' + T.nNone + "종목 " + ppTxt(T.none / base * 100) + "</span>" : "") +
        (T.nMktNone ? ' · <span class="at-mut" title="지수 종가(허브 /index-chart)·장중 지수(/market)를 아직 못 받은 종목 — 그 종목 선정은 PM 선정에 포함">† 지수 미수신 ' +
          T.nMktNone + "종목</span>" : "") +
        (d.closesPending ? ' <span class="at-fb">종가 ' + d.closesPending + "건 받는 중 — 잠시 후 자동 갱신</span>" : "") + "</span>";
    }
    // 섹터 — (방향 필터된) 종목 행을 다시 묶는다: 노출(현재 Long·Short, 기간 노출) + 손익(2026-11-06 노출 표 합침)
    var eqNow = d.equityNow || base, bySec = {};
    codes.forEach(function (e) { (bySec[e.sector] = bySec[e.sector] || []).push(e); });
    var secs = Object.keys(bySec).map(function (k) {
      var x = { sector: k, expL: 0, expS: 0, cd: 0, pnl: 0, pnlL: 0, pnlS: 0, codes: {} };
      bySec[k].forEach(function (e) {
        x[e.side === "short" ? "expS" : "expL"] += e.expNow || 0;
        x.cd += e.expCD || 0; x.pnl += e.pnl; x[e.side === "short" ? "pnlS" : "pnlL"] += e.pnl; x.codes[e.code] = 1;
      });
      x.n = Object.keys(x.codes).length;
      x.days = ((P.secDays || {})[side] || {})[k] || 1;
      x.expB = x.cd / x.days;          // 섹터 보유 기간 평균 노출 = 자본 × 일 ÷ 그 섹터를 들고 있던 영업일
      return x;
    }).sort(function (a, b) { return b.pnl - a.pnl; });
    // 막대 눈금(2026-11-10) — 포지션 막대 = 섹터 중 가장 큰 한쪽(Long 또는 Short) 노출, 노출 대비 막대 = 섹터 중 가장 큰 |노출 대비|
    // (종목 행도 같은 눈금 — 넘으면 칸 끝에서 잘린다)
    // 섹터 브레이크(R6)가 꺼져 있으면 서버가 sectorNetMax 를 null 로 준다(2026-11-10 저녁 사용자 결정) — 섹터 '한도' 표시·요약 줄 생략
    var EL = expLim(), secLim = EL && EL.sectorNetMax ? EL.sectorNetMax : null;
    var secTip = secLim ? "섹터 순노출 ±" + (secLim * 100).toFixed(0) + "% 도달 — 같은 방향 신규·비중 채우기 중단, 반대 방향 후보 우선 검토(±" + (EL.sectorNetRelease * 100).toFixed(0) + "% 안으로 오면 해제)" : "";
    if (secLim && side === "all") {                           // 섹터 한도(±10%) 도달 목록 — 방향 필터가 걸리면 순노출이 아니라 생략
      var overS = secs.map(function (x) { return { s: x.sector, n: (x.expL - x.expS) / eqNow * 100 }; })
        .filter(function (x) { return Math.abs(x.n) >= secLim * 100 - 1e-9; }).sort(function (p1, p2) { return Math.abs(p2.n) - Math.abs(p1.n); });
      $("at-sum").innerHTML += '<br><span class="lim-line" title="' + esc(secTip) + '">섹터 순노출 한도 ±' + (secLim * 100).toFixed(0) + "% — " +
        (overS.length ? '<b class="lim-bad">' + overS.length + "개 섹터 도달</b> " + overS.map(function (x) { return esc(x.s) + " " + (x.n > 0 ? "+" : "") + x.n.toFixed(1) + "%"; }).join(" · ")
          : '<b class="lim-ok">전 섹터 안</b>') + "</span>";
    }
    var maxPos = Math.max.apply(null, secs.map(function (x) { return Math.max(x.expL, x.expS); }).concat([1]));
    var maxRet = Math.max.apply(null, secs.map(function (x) { return x.expB ? Math.abs(x.pnl / x.expB) : 0; }).concat([1e-9]));
    var maxPnl = Math.max.apply(null, secs.map(function (x) { return Math.abs(x.pnl); }).concat([1]));   // 기여도 막대 눈금 = 섹터 중 가장 큰 |손익|
    var expNote = per === "day" ? "장 시작 노출(전일 종가 × 수량) + 오늘 체결 금액" : "보유 기간 평균 노출(진입 금액 × 보유일 ÷ 보유 영업일)";
    function expRetCell(pnl, eb, days) {
      if (!eb) return td('<span class="at-mut">—</span>', "r");
      // 숫자 뒤에 깔리는 막대 — 길이 = |노출 대비| ÷ 섹터 최대, 색 = 부호(빨강 +, 파랑 −), 칸 오른쪽 끝에서 왼쪽으로 자란다
      var r = pnl / eb, w = Math.min(100, Math.abs(r) / maxRet * 100);
      return td('<span class="at-cellbar ' + (r > 0 ? "up" : r < 0 ? "down" : "") + '" style="width:' + w.toFixed(1) + '%"></span>' +
        '<span class="at-cellnum" title="손익 ' + (pnl > 0 ? "+" : "") + won(pnl) + "원 ÷ " + expNote + " " + won(Math.round(eb)) + "원" +
        (per === "day" ? "" : " (" + days + "영업일)") + '">' + pct(r * 100) + "</span>", "r at-ret");
    }
    function netCells(l, sh, lim, limTip) {   // 현재 노출 — 순노출(억) · 순비중(현재 평가액 대비). lim(비율) 이상이면 한도 표시(2026-11-10)
      var net = l - sh;
      if (!l && !sh) return td('<span class="at-mut" title="현재 보유 없음(청산)">—</span>', "r") + (split ? "" : td('<span class="at-mut">—</span>', "r"));
      var c = net > 0 ? "up" : net < 0 ? "down" : "", np = net / eqNow * 100;
      var flag = lim && Math.abs(np) >= lim * 100 - 1e-9 ? limFlag("한도", limTip) : "";
      return td('<span class="num ' + c + '" title="Long ' + eok(l) + " · Short " + eok(sh) + '">' + (net > 0 ? "+" : net < 0 ? "−" : "") + eok(Math.abs(net)) + "</span>" + (split ? flag : ""), "r") +
        (split ? "" : td(pct(np, 1) + flag, "r"));
    }
    function contribCell(pnl, pl, ps_) {
      var tip = "손익 " + (pnl > 0 ? "+" : "") + won(pnl) + "원" + (pl && ps_ ? " · Long " + ppTxt(pl / base * 100) + " · Short " + ppTxt(ps_ / base * 100) : "");
      // 숫자 뒤 막대(2026-11-10, 노출 대비와 같은 방식) — 길이 = |손익| ÷ 섹터 최대, 색 = 부호. 종목 행도 같은 눈금
      var w = Math.min(100, Math.abs(pnl) / maxPnl * 100);
      return td('<span class="at-cellbar ' + (pnl > 0 ? "up" : pnl < 0 ? "down" : "") + '" style="width:' + w.toFixed(1) + '%"></span>' +
        '<span class="at-cellnum" title="' + esc(tip) + '">' + ppCell(pnl / base * 100) + "</span>", "r at-ret");
    }
    var chgHead = '<th class="r" title="종목별 당일 등락률 — 장중 = 현재가 ÷ 전일 종가, 정산 뒤 = 종가 ÷ 전일 종가(가격 기준, Short 도 같은 부호)">당일 등락</th>';
    function chgCell(v) {     // 종목별 당일 등락률(2026-11-17) — 섹터 행은 빈칸
      return td(v == null ? '<span class="at-mut">—</span>' : '<span class="num ' + signCls(v) + '">' + pctTxt(v) + "</span>", "r");
    }
    var h = '<thead><tr><th>섹터 · 종목</th><th class="r">종목</th>' + chgHead + (split
      ? '<th class="r" title="현재 Long − Short 평가금액">순노출</th>' +
        '<th class="r" title="선정 중 시장(상장시장 지수) 등락 몫, β = 1">시장효과</th><th class="r" title="선정 − 시장효과 — 판단일 종가 → 끝 가격 중 지수를 넘어선 몫">PM 선정</th>' +
        '<th class="r" title="판단일 종가 대비 체결 평단 − 미체결 기회손익">진입</th>' +
        '<th class="r" title="청산가 − 청산일 종가">청산</th><th class="r" title="거래세 + 대차료(수수료·슬리피지 미반영)">비용</th>'
      : '<th class="r" title="현재 Long 평가금액">Long</th><th class="r" title="현재 Short 평가금액">Short</th><th class="r" title="Long − Short">순노출</th>' +
        '<th class="r" title="순노출 ÷ 현재 평가액">순비중</th><th class="r">손익(원)</th>') +
      '<th class="r" title="손익 ÷ 기준 — 숫자 뒤 막대 = 섹터 최대 대비 크기">기여도</th><th class="r" title="손익 ÷ ' + expNote + ' — 숫자 뒤 막대 = 섹터 최대 대비 크기">노출 대비</th>' +
      '<th title="현재 보유 평가금액 — 가운데에서 왼쪽 파랑 = Short, 오른쪽 빨강 = Long"><span class="at-poshead"><span class="down">Short ◀</span><span class="up">▶ Long</span></span></th></tr></thead><tbody>';
    if (!secs.length) h += '<tr class="empty"><td colspan="' + (split ? 12 : 11) + '">기여 내역 없음</td></tr>';
    secs.forEach(function (x) {
      var open = !!AT.open[x.sector], kids = bySec[x.sector].slice().sort(function (a, b) { return b.pnl - a.pnl; });
      h += '<tr class="at-sec' + (open ? " open" : "") + '" data-sec="' + esc(x.sector) + '" title="종목별 ' + (open ? "접기" : "펼치기") + '">' +
        td('<span class="at-caret">' + (open ? "▾" : "▸") + '</span><span class="stock-name" style="font-size:13px">' + esc(x.sector) + "</span>") +
        td('<span class="num">' + x.n + "</span>", "r") + td("", "r") +
        (split ? netCells(x.expL, x.expS, secLim, secTip) + atSplitCells(atSplitSum(bySec[x.sector]), base)
          : td('<span class="num up">' + (x.expL ? eok(x.expL) : "—") + "</span>", "r") + td('<span class="num down">' + (x.expS ? eok(x.expS) : "—") + "</span>", "r") +
            netCells(x.expL, x.expS, secLim, secTip) + td(atWon(x.pnl), "r")) +
        contribCell(x.pnl, x.pnlL, x.pnlS) + expRetCell(x.pnl, x.expB, x.days) + td(atPosBar(x.expL, x.expS, maxPos)) + "</tr>";
      if (!open) return;
      kids.forEach(function (e) {
        var st = e.held ? (e.realized ? "보유 · 일부 실현" : "보유") : "청산", sh = e.side === "short";
        var l = sh ? 0 : e.expNow || 0, s2 = sh ? e.expNow || 0 : 0;
        h += '<tr class="at-kid"' + (e.decisionKey ? ' data-key="' + esc(e.decisionKey) + '" title="판단 원문 보기"' : "") + ">" +
          td('<span class="side-tag ' + e.side + '">' + e.side.toUpperCase() + "</span>" + stock(e.name || e.code, e.code)) +
          td('<span class="at-state">' + st + "</span>", "r") + chgCell(e.dayChg) +
          (split ? netCells(l, s2) + atSplitCells(e.split, base, e)
            : td(l ? '<span class="num up">' + eok(l) + "</span>" : "", "r") + td(s2 ? '<span class="num down">' + eok(s2) + "</span>" : "", "r") +
              netCells(l, s2) + td(atWon(e.pnl), "r")) +
          contribCell(e.pnl) + expRetCell(e.pnl, e.expBase, e.expDays) + td(atPosBar(l, s2, maxPos)) + "</tr>";
      });
    });
    $("at-sectors").innerHTML = h + "</tbody>";
    var allOpen = secs.length && secs.every(function (x) { return AT.open[x.sector]; });
    $("at-expand").textContent = allOpen ? "모두 접기" : "모두 펼치기";
  }
  $("at-sectors").addEventListener("click", function (e) {
    var r = e.target.closest("tr.at-sec");
    if (!r) return;
    var k = r.getAttribute("data-sec");
    if (AT.open[k]) delete AT.open[k]; else AT.open[k] = 1;
    renderAttrib();
  });
  $("at-expand").addEventListener("click", function () {
    var D = AT.data || {}, per = AT.period === "day" && (D.day || {}).available === false ? "all" : AT.period;
    var P = D[per] || {}, secs = (P.bySector || []).map(function (x) { return x.sector; });
    var allOpen = secs.length && secs.every(function (k) { return AT.open[k]; });
    AT.open = {};
    if (!allOpen) secs.forEach(function (k) { AT.open[k] = 1; });
    renderAttrib();
  });
  ["at-period", "at-side", "at-view"].forEach(function (id) {
    $(id).addEventListener("click", function (e) {
      var b = e.target.closest("button");
      if (!b) return;
      if (id === "at-period") AT.period = b.dataset.v; else if (id === "at-side") AT.side = b.dataset.v; else AT.view = b.dataset.v;
      try { localStorage.setItem({ "at-period": "swing.atPeriod", "at-side": "swing.atSide", "at-view": "swing.atView" }[id], b.dataset.v); } catch (x) { /* 무시 */ }
      renderAttrib();
    });
  });

  // ── I-1 기술적 분석 차트(Decision.chart — swing/chart.py, 2026-09-29) ──
  // 가격(캔들·EMA10·SMA50·SMA200·볼린저) + 진입·손절·목표 수평선 / 거래량 / RSI(30·70) / MACD. 손익 색은 한국식.
  var TC = { up: "#ef4444", down: "#3b82f6", ema10: "#00f0ff", sma50: "#fbbf24", sma200: "#a78bfa",
    band: "rgba(148,163,184,.10)", bandLine: "rgba(148,163,184,.45)", grid: "rgba(255,255,255,.06)",
    text: "#94a3b8", entry: "#00f0ff", stop: "#ef4444", target: "#10b981", macd: "#00f0ff", macds: "#fbbf24" };
  function techChart(ch, d) {
    var n = (ch && ch.dates || []).length;
    if (!n) return "";
    var W = 760, L = 6, R = 64, pw = W - L - R, step = pw / n;
    var P = { top: 22, h: 200 }, V = { top: 228, h: 44 }, RS = { top: 284, h: 56 }, M = { top: 352, h: 64 }, H = 438;
    var X = function (i) { return L + (i + 0.5) * step; };
    var lv = [["진입", d.entry, TC.entry], ["손절", d.stop, TC.stop], ["목표", d.target, TC.target]]
      .filter(function (x) { return x[1]; });
    var lo = Infinity, hi = -Infinity;
    for (var i = 0; i < n; i++) {
      [ch.l[i], ch.bl[i]].forEach(function (v) { if (v != null && v < lo) lo = v; });
      [ch.h[i], ch.bu[i]].forEach(function (v) { if (v != null && v > hi) hi = v; });
    }
    lv.forEach(function (x) { lo = Math.min(lo, x[1]); hi = Math.max(hi, x[1]); });
    var pad = (hi - lo) * 0.04 || 1; lo -= pad; hi += pad;
    var Y = function (v) { return P.top + (hi - v) / (hi - lo) * P.h; };
    var s = [];
    s.push('<rect x="0" y="0" width="' + W + '" height="' + H + '" fill="transparent"/>');
    // 가격 눈금(5개)
    for (var g = 0; g <= 4; g++) {
      var gv = lo + (hi - lo) * g / 4, gy = Y(gv);
      s.push('<line x1="' + L + '" x2="' + (L + pw) + '" y1="' + gy + '" y2="' + gy + '" stroke="' + TC.grid + '"/>' +
        '<text x="' + (L + pw + 4) + '" y="' + (gy + 3) + '" fill="' + TC.text + '" font-size="9">' + won(gv) + "</text>");
    }
    // 볼린저 밴드(채움 + 경계)
    var up = [], dn = [];
    for (i = 0; i < n; i++) if (ch.bu[i] != null && ch.bl[i] != null) { up.push(X(i) + "," + Y(ch.bu[i])); dn.unshift(X(i) + "," + Y(ch.bl[i])); }
    if (up.length) s.push('<polygon points="' + up.concat(dn).join(" ") + '" fill="' + TC.band + '"/>');
    var line = function (key, col, dash, w) {
      var pts = [], segs = [];
      for (var j = 0; j < n; j++) {
        if (ch[key][j] == null) { if (pts.length) segs.push(pts), pts = []; continue; }
        pts.push(X(j).toFixed(1) + "," + Y(ch[key][j]).toFixed(1));
      }
      if (pts.length) segs.push(pts);
      return segs.map(function (p) {
        return '<polyline points="' + p.join(" ") + '" fill="none" stroke="' + col + '" stroke-width="' + (w || 1.2) + '"' +
          (dash ? ' stroke-dasharray="' + dash + '"' : "") + "/>";
      }).join("");
    };
    s.push(line("bu", TC.bandLine, "2 2", 0.8), line("bl", TC.bandLine, "2 2", 0.8));
    // 캔들
    var bw = Math.max(1.5, step * 0.62);
    for (i = 0; i < n; i++) {
      var o = ch.o[i], c = ch.c[i], h = ch.h[i], l = ch.l[i];
      if (o == null || c == null) continue;
      var col = c >= o ? TC.up : TC.down, y1 = Y(Math.max(o, c)), y2 = Y(Math.min(o, c));
      s.push('<line x1="' + X(i) + '" x2="' + X(i) + '" y1="' + Y(h) + '" y2="' + Y(l) + '" stroke="' + col + '"/>' +
        '<rect x="' + (X(i) - bw / 2) + '" y="' + y1 + '" width="' + bw + '" height="' + Math.max(1, y2 - y1) + '" fill="' + col + '"/>');
    }
    s.push(line("sma200", TC.sma200), line("sma50", TC.sma50), line("ema10", TC.ema10, null, 1));
    // 진입·손절·목표
    lv.forEach(function (x) {
      var yy = Y(x[1]);
      s.push('<line x1="' + L + '" x2="' + (L + pw) + '" y1="' + yy + '" y2="' + yy + '" stroke="' + x[2] + '" stroke-dasharray="5 3" stroke-width="1.2"/>' +
        '<rect x="' + (L + pw + 1) + '" y="' + (yy - 7) + '" width="' + (R - 2) + '" height="14" rx="3" fill="' + x[2] + '"/>' +
        '<text x="' + (L + pw + 4) + '" y="' + (yy + 3.5) + '" fill="#0b1020" font-size="9" font-weight="700">' + x[0] + " " + won(x[1]) + "</text>");
    });
    // 거래량
    var vmax = Math.max.apply(null, ch.v.concat([1]));
    for (i = 0; i < n; i++) {
      var vh = ch.v[i] / vmax * V.h;
      s.push('<rect x="' + (X(i) - bw / 2) + '" y="' + (V.top + V.h - vh) + '" width="' + bw + '" height="' + vh + '" fill="' +
        ((ch.c[i] >= ch.o[i]) ? TC.up : TC.down) + '" opacity=".45"/>');
    }
    // RSI
    var RY = function (v) { return RS.top + (100 - v) / 100 * RS.h; };
    [30, 70].forEach(function (t) {
      s.push('<line x1="' + L + '" x2="' + (L + pw) + '" y1="' + RY(t) + '" y2="' + RY(t) + '" stroke="' + TC.grid + '" stroke-dasharray="3 3"/>' +
        '<text x="' + (L + pw + 4) + '" y="' + (RY(t) + 3) + '" fill="' + TC.text + '" font-size="9">' + t + "</text>");
    });
    var rpts = [];
    for (i = 0; i < n; i++) if (ch.rsi[i] != null) rpts.push(X(i).toFixed(1) + "," + RY(ch.rsi[i]).toFixed(1));
    if (rpts.length) s.push('<polyline points="' + rpts.join(" ") + '" fill="none" stroke="#e2e8f0" stroke-width="1.1"/>');
    // MACD
    var mm = 0;
    for (i = 0; i < n; i++) [ch.macd[i], ch.macds[i], ch.macdh[i]].forEach(function (v) { if (v != null) mm = Math.max(mm, Math.abs(v)); });
    mm = mm || 1;
    var MY = function (v) { return M.top + M.h / 2 - v / mm * (M.h / 2); };
    s.push('<line x1="' + L + '" x2="' + (L + pw) + '" y1="' + MY(0) + '" y2="' + MY(0) + '" stroke="' + TC.grid + '"/>');
    for (i = 0; i < n; i++) {
      var hv = ch.macdh[i];
      if (hv == null) continue;
      s.push('<rect x="' + (X(i) - bw / 2) + '" y="' + Math.min(MY(0), MY(hv)) + '" width="' + bw + '" height="' +
        Math.max(0.5, Math.abs(MY(hv) - MY(0))) + '" fill="' + (hv >= 0 ? TC.up : TC.down) + '" opacity=".55"/>');
    }
    var mline = function (key, col) {
      var p = [];
      for (var j = 0; j < n; j++) if (ch[key][j] != null) p.push(X(j).toFixed(1) + "," + MY(ch[key][j]).toFixed(1));
      return p.length ? '<polyline points="' + p.join(" ") + '" fill="none" stroke="' + col + '" stroke-width="1.1"/>' : "";
    };
    s.push(mline("macd", TC.macd), mline("macds", TC.macds));
    // 패널 제목·날짜 축
    [["거래량", V.top], ["RSI 14", RS.top], ["MACD 12·26·9", M.top]].forEach(function (x) {
      s.push('<text x="' + (L + 2) + '" y="' + (x[1] + 9) + '" fill="' + TC.text + '" font-size="9">' + x[0] + "</text>");
    });
    for (i = 0; i < n; i += Math.ceil(n / 6)) {
      s.push('<text x="' + X(i) + '" y="' + (H - 4) + '" fill="' + TC.text + '" font-size="9" text-anchor="middle">' + ch.dates[i].slice(5) + "</text>");
    }
    var leg = [["EMA10", TC.ema10], ["SMA50", TC.sma50], ["SMA200", TC.sma200], ["볼린저 20·2σ", TC.bandLine]]
      .map(function (x, k) {
        return '<g transform="translate(' + (L + k * 92) + ',6)"><rect width="14" height="3" y="3" fill="' + x[1] + '"/>' +
          '<text x="18" y="8" fill="' + TC.text + '" font-size="9.5">' + x[0] + "</text></g>";
      }).join("");
    s.push(leg);
    s.push('<line class="tc-x" x1="0" x2="0" y1="' + P.top + '" y2="' + (M.top + M.h) + '" stroke="rgba(255,255,255,.35)" visibility="hidden"/>');
    return '<div class="tchart" data-n="' + n + '"><svg viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="none">' + s.join("") +
      '</svg><div class="tc-tip"></div><div class="tc-note">최근 ' + n + '거래일 · 스킬 ohlcv(수정주가) 기준 · 점선 = 판단 가격</div></div>';
  }
  function bindTechChart(root, ch) {
    var box = root.querySelector(".tchart");
    if (!box || !ch) return;
    var svg = box.querySelector("svg"), tip = box.querySelector(".tc-tip"), xl = box.querySelector(".tc-x");
    var n = ch.dates.length, W = 760, L = 6, pw = W - 6 - 64;
    svg.addEventListener("mousemove", function (e) {
      var r = svg.getBoundingClientRect(), vx = (e.clientX - r.left) / r.width * W;
      var i = Math.max(0, Math.min(n - 1, Math.floor((vx - L) / (pw / n))));
      var x = L + (i + 0.5) * pw / n;
      xl.setAttribute("x1", x); xl.setAttribute("x2", x); xl.setAttribute("visibility", "visible");
      var f = function (v, nd) { return v == null ? "—" : nd ? Number(v).toFixed(nd) : won(v); };
      var chg = i > 0 && ch.c[i - 1] ? (ch.c[i] / ch.c[i - 1] - 1) * 100 : null;
      tip.innerHTML = "<b>" + ch.dates[i] + "</b> " + (chg == null ? "" : '<span class="' + (chg >= 0 ? "up" : "down") + '">' +
        (chg >= 0 ? "+" : "") + chg.toFixed(2) + "%</span>") +
        "<br>시 " + f(ch.o[i]) + " · 고 " + f(ch.h[i]) + " · 저 " + f(ch.l[i]) + " · 종 <b>" + f(ch.c[i]) + "</b>" +
        "<br>EMA10 " + f(ch.ema10[i]) + " · SMA50 " + f(ch.sma50[i]) + " · SMA200 " + f(ch.sma200[i]) +
        "<br>볼린저 " + f(ch.bl[i]) + " ~ " + f(ch.bu[i]) + " · 거래량 " + won(ch.v[i]) +
        "<br>RSI " + f(ch.rsi[i], 1) + " · MACD " + f(ch.macd[i], 1) + " / " + f(ch.macds[i], 1) + " (" + f(ch.macdh[i], 1) + ")";
      tip.style.display = "block";
      var left = (x / W) * r.width;
      tip.style.left = (left > r.width / 2 ? left - tip.offsetWidth - 12 : left + 12) + "px";
    });
    svg.addEventListener("mouseleave", function () { tip.style.display = "none"; xl.setAttribute("visibility", "hidden"); });
  }

  // ── 판단 원문 ──
  // 구 런 행: 마우스 올리면 판단 원문 1회 조회 → PM/Trader/결과 셀 title 채움(2026-10-16)
  var NOTE_CACHE = {};
  function noteFromDecision(d) {
    var tr = ((d.reports || {}).trader || ""), m = /\*\*(Reasoning|Rationale)\*\*\s*:\s*(.+)/.exec(tr);
    return { pm: (d.summary || "").slice(0, 240), tr: m ? m[2].trim().slice(0, 240) : "" };
  }
  function attachNoteTooltips(el) {
    el.querySelectorAll("tr[data-key]").forEach(function (row) {
      if (row.querySelector(".note-pm[title], .note-tr[title]")) return;
      row.addEventListener("mouseenter", function () {
        if (row.dataset.noted) return;
        row.dataset.noted = "1";
        var key = row.getAttribute("data-key");
        var p = NOTE_CACHE[key] || (NOTE_CACHE[key] = api("/api/swing/decision?key=" + encodeURIComponent(key)).then(noteFromDecision).catch(function () { return null; }));
        p.then(function (n) {
          if (!n) return;
          var pm = row.querySelector(".note-pm"), tr = row.querySelector(".note-tr"), why = row.querySelector(".note-why");
          if (pm && n.pm) pm.title = n.pm;
          if (tr && n.tr) tr.title = n.tr;
          if (why) why.title = (/^Trader/.test(why.textContent) ? n.tr : n.pm) || n.pm || n.tr || "";
        });
      }, { once: true });
    });
  }
  // 트레이딩 히스토리(2026-11-03, swing/history.py) — 판단 원문 팝업의 카드. 누르면 타임라인이 펼쳐진다
  var HIST = { open: false, mode: "all", doc: null, key: null, day: null, dayViews: {} };
  function loadHistory(key) {
    HIST.key = key; HIST.doc = null; HIST.day = null; HIST.dayViews = {};
    api("/api/swing/history?key=" + encodeURIComponent(key)).then(function (h) {
      if (HIST.key !== key) return;
      HIST.doc = h; renderHistory();
      var av = $("dec-avg");
      if (av && h.avg) av.textContent = "평단 " + won(h.avg) + (h.status === "closed" ? " · 청산" : "");
    }).catch(function () { var el = $("dec-hist"); if (el) el.hidden = true; });
  }
  // 체결 표시(2026-11-03) — 세모 = 실제 매매 방향(매수·환매 ▲ / 매도·공매도 ▼), 색 = 보유 증가(노랑)/감소(보라), 테두리 = 시가·전량·손절·스위칭, 크기 = 수량
  var FILL_RING = { open: "#ffffff", force: "#f472b6", stop: "#f97316", stop_gap: "#f97316" };
  var FILL_WORD = { open: "시가", vwap: "VWAP", force: "전량", stop: "손절", stop_gap: "갭 손절", livepm: "지시" };
  function fillRank(m) { return { stop: 4, stop_gap: 4, force: 3, open: 2 }[m] || (/^sw/.test(m || "") ? 1 : 0); }
  function sideLegend(side) {
    var t = side === "short" ? [["▼", "add", "공매도"], ["▲", "cut", "환매"]] : [["▲", "add", "매수"], ["▼", "cut", "매도"]];
    return t.map(function (x) { return '<span><b class="lg-tri ' + x[1] + '">' + x[0] + "</b>" + x[2] + "</span>"; }).join("");
  }
  function hm2m(t) { return +t.slice(0, 2) * 60 + +t.slice(3, 5); }
  function two(n) { return (n < 10 ? "0" : "") + n; }
  // 공용 봉차트 — slots 한 칸 = 봉 하나({o,h,l,c}). 비중 면·평단선·VWAP선·체결 점은 opt 로
  function candleSvg(slots, opt) {
    var SH = opt.SH || 0, GAP = SH && opt.PH ? 6 : 0;   // SH = 아래 비중 띠 높이(같은 날짜 축)
    var W = 820, L = 8, R = 92, PT = 6, PH = opt.PH, B = 16, H = PT + PH + GAP + SH + B, bot = PT + PH, m = slots.length;
    var step = (W - L - R) / m, x = function (i) { return L + step * (i + 0.5); }, s = "";
    (opt.seps || []).forEach(function (i) { s += '<line x1="' + (L + step * i) + '" x2="' + (L + step * i) + '" y1="' + PT + '" y2="' + (bot + GAP + SH) + '" stroke="rgba(255,255,255,.08)"/>'; });
    if (opt.weight) s += opt.weight(L, step, bot + GAP, SH, W - R);
    var px = slots.filter(function (b) { return b.h != null; });
    if (px.length) {
      var ext = (opt.avg && !opt.avgEdge ? [opt.avg] : []).concat((opt.fills || []).map(function (f) { return f.px; }));
      var hi = Math.max.apply(null, px.map(function (b) { return b.h; }).concat(ext));
      var lo = Math.min.apply(null, px.map(function (b) { return b.l; }).concat(ext));
      var pad = (hi - lo) * 0.08 || hi * 0.01;
      var y = function (v) { return PT + PH * (1 - (v - lo + pad) / (hi - lo + pad * 2)); };
      var bw = Math.max(1.5, Math.min(step * 0.62, 12));
      slots.forEach(function (b, i) {
        if (b.h == null) return;
        var c = b.c >= b.o ? "var(--up-red)" : "var(--down-blue)";
        s += '<g><title>' + esc(opt.label(b)) + " 시 " + won(b.o) + " 고 " + won(b.h) + " 저 " + won(b.l) + " 종 " + won(b.c) + '</title><line x1="' + x(i) + '" x2="' + x(i) + '" y1="' + y(b.h) + '" y2="' + y(b.l) + '" stroke="' + c + '"/>' +
          '<rect x="' + (x(i) - bw / 2) + '" y="' + y(Math.max(b.o, b.c)) + '" width="' + bw + '" height="' + Math.max(1, Math.abs(y(b.o) - y(b.c))) + '" fill="' + c + '"/></g>';
      });
      if (opt.vw) {
        var vp = slots.map(function (b, i) { return b.vw ? [x(i), y(b.vw)] : null; }).filter(Boolean);
        if (vp.length > 1) s += '<path d="M' + vp.map(function (p) { return p[0] + " " + p[1]; }).join("L") + '" fill="none" stroke="#e2e8f0" stroke-opacity=".55" stroke-width="1.2"/>';
      }
      var out = opt.avgEdge && opt.avg ? (opt.avg > hi + pad ? -1 : opt.avg < lo - pad ? 1 : 0) : 0;   // 평단이 그날 범위 밖이면 가장자리 표시만
      if (out) {
        var ye = out < 0 ? PT + 9 : bot - 9;
        s += '<rect x="' + (W - R + 2) + '" y="' + (ye - 9) + '" width="' + (R - 4) + '" height="18" rx="4" fill="rgba(0,240,255,.10)"/>' +
          '<text x="' + (W - 4 - (R - 4) / 2) + '" y="' + (ye + 4) + '" text-anchor="middle" font-size="11" fill="var(--kospi-blue)">' + (out < 0 ? "↑" : "↓") + " 평단 " + won(opt.avg) + "</text>";
      } else if (opt.avg) {
        var ya = y(opt.avg);
        s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + ya + '" y2="' + ya + '" stroke="var(--kospi-blue)" stroke-width="1.5" stroke-dasharray="6 3"/>' +
          '<rect x="' + (W - R + 2) + '" y="' + (ya - 9) + '" width="' + (R - 4) + '" height="18" rx="4" fill="rgba(0,240,255,.16)"/>' +
          '<text x="' + (W - 4 - (R - 4) / 2) + '" y="' + (ya + 4) + '" text-anchor="middle" font-size="11.5" font-weight="700" fill="var(--kospi-blue)">평단 ' + won(opt.avg) + "</text>";
      }
      var agg = {}, qmax = 0, short = opt.side === "short";
      (opt.fills || []).forEach(function (f) {
        var i = opt.slotOf(f);
        if (i < 0) return;
        var k = i + (f.q > 0 ? "+" : "-") + (opt.byMode ? f.mode : ""), a = agg[k] || (agg[k] = { i: i, add: f.q > 0, q: 0, v: 0, n: 0, mode: f.mode, t0: f.ts.slice(11, 16) });
        a.q += Math.abs(f.q); a.v += Math.abs(f.q) * f.px; a.n++; a.t1 = f.ts.slice(11, 16);
        if (fillRank(f.mode) > fillRank(a.mode)) a.mode = f.mode;
        qmax = Math.max(qmax, a.q);
      });
      Object.keys(agg).map(function (k) { return agg[k]; }).sort(function (a, b) { return b.q - a.q; }).forEach(function (a) {
        var ring = FILL_RING[a.mode] || (/^sw/.test(a.mode || "") ? "#a3e635" : null);
        var word = short ? (a.add ? "공매도" : "환매") : (a.add ? "매수" : "매도"), up = a.add !== short;
        var cx = x(a.i), cy = y(a.v / a.q), r = 3.5 + 5 * Math.sqrt(a.q / qmax), tip = up ? -r : r, base = up ? r * 0.75 : -r * 0.75;
        s += '<path d="M' + cx + " " + (cy + tip) + "L" + (cx + r * 0.95) + " " + (cy + base) + "L" + (cx - r * 0.95) + " " + (cy + base) + 'Z" fill="' + (a.add ? "#fbbf24" : "#c4b5fd") + '" fill-opacity=".9" stroke-linejoin="round" stroke="' +
          (ring || "rgba(0,0,0,.55)") + '" stroke-width="' + (ring ? 1.8 : 0.8) + '"><title>' + esc(opt.label(slots[a.i]) + " · " + word + " " + a.n + "회 " + won(a.q) + "주 @" + won(a.v / a.q) +
          " (" + a.t0 + (a.t1 !== a.t0 ? "~" + a.t1 : "") + (a.mode && a.mode !== "vwap" ? " · " + (FILL_WORD[a.mode] || (/^sw/.test(a.mode) ? "스위칭" : a.mode)) : "") + ")") + "</title></path>";
      });
      if (opt.extra) s += opt.extra(x, y);
    }
    (opt.xlabels || []).forEach(function (t) { s += '<text x="' + (L + step * t[0]) + '" y="' + (H - 4) + '" text-anchor="middle" font-size="10.5" fill="var(--text-muted)">' + t[1] + "</text>"; });
    return '<svg class="hist-chart" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(opt.aria) + '">' + s + "</svg>";
  }
  // 체결 시각 → 그 분봉 칸. 그 칸에 틱이 없으면 같은 날 직전 칸
  function slotFinder(slots, step) {
    var ix = {}, days = {};
    slots.forEach(function (b, i) { ix[b.d + " " + b.t] = i; (days[b.d] = days[b.d] || []).push(i); });
    return function (f) {
      var d = f.ts.slice(0, 10), m = Math.min(hm2m(f.ts.slice(11, 16)), 929), k = 540 + Math.floor(Math.max(0, m - 540) / step) * step;
      var i = ix[d + " " + two(Math.floor(k / 60)) + ":" + two(k % 60)];
      if (i != null) return i;
      var js = days[d] || [], best = js.length ? js[0] : -1;
      js.forEach(function (j) { if (hm2m(slots[j].t) <= k) best = j; });
      return best;
    };
  }
  function histChart(h) {
    var ds = h.days || [];
    if (!ds.length) return "";
    // 주가 위 · 비중 아래 띠(같은 날짜 축) — 비중은 날짜별 막대 + 값, 목표 도달(95%↑) 날은 진하게. 회차 전 기간에 틱이 있으면 분봉 + 체결 세모
    var ib = h.step && h.ibars && h.ibars.length ? h.ibars : null, slots = ib || ds, first = {}, last = {};
    slots.forEach(function (b, i) { if (!(b.d in first)) first[b.d] = i; last[b.d] = i; });
    var PH = h.hasBars || ib ? 78 : 0, wmax = Math.max.apply(null, ds.map(function (d) { return d.w; }).concat([h.targetWeight || 0, 0.1])) * 1.3;
    var dates = Object.keys(first), every = Math.max(1, Math.ceil(dates.length / 7));
    var dayIx = {}; ds.forEach(function (d, i) { dayIx[d.d] = i; });
    return candleSvg(slots, {
      PH: PH, SH: PH ? 32 : 44, avg: h.avg, side: h.side, aria: "주가 " + (ib ? h.step + "분봉" : "일봉") + "과 비중 변화",
      label: function (b) { return ib ? b.d.slice(5) + " " + b.t : b.d; },
      seps: ib ? dates.slice(1).map(function (d) { return first[d]; }) : [],
      fills: ib ? h.fills : null, slotOf: ib ? slotFinder(ib, h.step) : null,
      xlabels: dates.filter(function (d, i) { return i % every === 0; }).map(function (d) { return [(first[d] + last[d] + 1) / 2, d.slice(5)]; }),
      weight: function (L, step, top, SH, xr) {
        var base = top + SH, yw = function (v) { return base - SH * v / wmax; }, tg = h.targetWeight;
        var w = '<rect x="' + L + '" y="' + top + '" width="' + (xr - L) + '" height="' + SH + '" rx="3" fill="rgba(255,255,255,.03)"/>';
        ds.forEach(function (d) {
          if (!(d.d in first) || !d.w) return;
          var x0 = L + step * first[d.d] + 1.5, x1 = L + step * (last[d.d] + 1) - 1.5, yy = yw(d.w), hit = tg && d.w >= tg * 0.95;
          w += '<rect x="' + x0 + '" y="' + yy + '" width="' + Math.max(1, x1 - x0) + '" height="' + (base - yy) + '" rx="2" fill="' + (hit ? "rgba(0,240,255,.6)" : "rgba(0,240,255,.28)") +
            '"><title>' + d.d + " 비중 " + d.w.toFixed(2) + "% · " + won(d.held) + "주</title></rect>";
          if (x1 - x0 >= 30) w += '<text x="' + (x0 + x1) / 2 + '" y="' + (base - 4) + '" text-anchor="middle" font-size="10" font-weight="700" fill="var(--text-main)">' + d.w.toFixed(1) + "%</text>";
        });
        if (tg) w += '<line x1="' + L + '" x2="' + xr + '" y1="' + yw(tg) + '" y2="' + yw(tg) + '" stroke="var(--amber)" stroke-width="1.2" stroke-dasharray="4 3"/>' +
          '<text x="' + (xr + 4) + '" y="' + (yw(tg) + 4) + '" font-size="10.5" fill="var(--amber)">목표 ' + tg.toFixed(1) + "%</text>";
        return w + (!tg || base - yw(tg) > 15 ? '<text x="' + (xr + 4) + '" y="' + (base - 1) + '" font-size="10" fill="var(--kospi-blue)">비중</text>' : "");
      },
      extra: ib ? null : function (x, y) {      // 일봉 — 그날 체결은 화살표(실제 매매 방향, 공매도 진입은 ▼)
        return (h.events || []).map(function (e) {
          var i = dayIx[e.date];
          if (!e.qty || i == null || ds[i].h == null) return "";
          var add = e.qty > 0, buy = add !== (h.side === "short");
          return '<text x="' + x(i) + '" y="' + (buy ? y(ds[i].l) + 10 : y(ds[i].h) - 4) + '" text-anchor="middle" font-size="10" fill="' + (add ? "#fbbf24" : "#c4b5fd") + '">' + (buy ? "▲" : "▼") + "</text>";
        }).join("");
      }
    });
  }
  // 날짜별 5분봉 — 분할 1회 = 봉 1개. VWAP(당일 누적)선과 비교
  function dayChart(h, dv) {
    if (!dv.bars.length) return '<p class="muted hist-day-empty">' + dv.d.slice(5) + " — 저장된 틱이 없어 분봉을 그릴 수 없습니다.</p>";
    var bars = dv.bars.map(function (b) { return Object.assign({ d: dv.d }, b); });
    return candleSvg(bars, {
      PH: 120, avg: h.avg, avgEdge: true, side: h.side, vw: true, byMode: true, aria: dv.d + " 5분봉과 체결",
      label: function (b) { return dv.d.slice(5) + " " + b.t; },
      fills: dv.fills, slotOf: slotFinder(bars, 5),
      xlabels: bars.map(function (b, i) { return b.t.slice(3) === "00" ? [i + 0.5, b.t] : null; }).filter(Boolean)
    }) + '<div class="hist-legend"><span><i class="lg-vw"></i>VWAP(당일 누적)</span><span><i class="lg-avg"></i>평단</span>' +
      sideLegend(h.side) + '<span>테두리 <b style="color:#fff">시가</b> · <b style="color:#f472b6">전량</b> · <b style="color:#f97316">손절</b> · <b style="color:#a3e635">스위칭</b></span>' +
      (dv.close ? "<span>종가 " + won(dv.close) + "(KRX)</span>" : "") + "</div>";
  }
  function renderHistory() {
    var el = $("dec-hist"), h = HIST.doc;
    if (!el || !h) return;
    if (h.status === "none") { el.hidden = true; return; }
    var ws = h.side === "short" ? "SHORT" : "LONG";
    var vs = h.vsAvgPct != null ? (h.qty ? "현재가 " + won(h.last) + (h.lastTs ? "(" + h.lastTs + ")" : "") + " · 평단 대비 " : "마지막 종가 " + won(h.last) + " · 평단 대비 ") + pctTxt(h.vsAvgPct) : "";
    var pnl = h.realized ? '<div class="hist-num"><span>실현 손익' + (h.realizedPending ? " · 정산 전 포함" : "") +
      '</span><b class="' + signCls(h.realized) + '">' + wonS(h.realized) + "</b>" + (h.realizedPct != null ? "<small>" + pctTxt(h.realizedPct) + "</small>" : "") + "</div>" : "";
    if (!pnl && h.qty && h.avg && h.last) {    // 실현손익이 없으면 보유분 평가손익(2026-11-03) — 장중이면 장중 현재가 기준
      var ur = (h.side === "short" ? -1 : 1) * (h.last - h.avg) * h.qty;
      pnl = '<div class="hist-num" title="' + won(h.qty) + "주 × (현재가 " + won(h.last) + (h.lastTs ? "(" + h.lastTs + ")" : "") + " − 평단 " + won(h.avg) + ')"><span>평가 손익</span><b class="' + signCls(ur) + '">' +
        wonS(ur) + "</b>" + (h.vsAvgPct != null ? "<small>" + pctTxt(h.vsAvgPct) + "</small>" : "") + "</div>";
    }
    var html = '<div class="hist-card" role="button" tabindex="0" aria-expanded="' + HIST.open + '">' +
      '<div class="hist-top"><strong>트레이딩 히스토리</strong><span class="side-tag ' + h.side + '">' + ws + "</span>" + (h.status === "open" ? '<span class="flag held">보유 ' + won(h.qty) + "주</span>" : '<span class="flag">청산 완료</span>') +
      '<em>' + (HIST.open ? "타임라인 접기 ▴" : "타임라인 펼치기 ▾") + "</em></div>" +
      '<div class="hist-main"><div class="hist-avg"><span>평단</span><b>' + (h.avg ? won(h.avg) : "—") + "</b><small>" + esc(vs) + "</small></div>" +
      '<div class="hist-num"><span>PM 목표</span><b>' + (h.targetWeight || 0).toFixed(1) + "%</b></div>" +
      '<div class="hist-num"><span>현재</span><b>' + (h.nowWeight || 0).toFixed(1) + "%</b></div>" + pnl + "</div>" +
      histChart(h) +
      '<div class="hist-foot"><div class="hist-sub">' + esc(h.summary || "") + (h.deviations ? ' · <b>계획과 다른 체결 ' + h.deviations + "건</b>" : "") + "</div>" +
      '<div class="hist-legend">' + (h.step && h.ibars && h.ibars.length ? "<span>" + h.step + "분봉</span>" : "<span>일봉</span>") +
      ((h.events || []).some(function (e) { return e.qty; }) ? sideLegend(h.side) : "") +   // 일봉 화살표도 같은 범례(2026-11-04 HMM)
      '<span><i class="lg-w"></i>비중</span></div></div></div>';
    if (HIST.open) {
      var rows = (h.events || []).filter(function (e) { return HIST.mode === "all" || (e.kind !== "review" && e.kind !== "wait"); });
      var td = h.tickDays || [];
      html += '<div class="hist-body">' + (td.length ? '<div class="hist-days"><span>5분봉</span>' + td.map(function (d) {
        return '<button type="button" data-hday="' + d + '" class="' + (HIST.day === d ? "active" : "") + '">' + d.slice(5) + "</button>";
      }).join("") + "</div>" + (HIST.day ? '<div class="hist-day">' + (HIST.dayViews[HIST.day] ? dayChart(h, HIST.dayViews[HIST.day]) : '<p class="muted">불러오는 중…</p>') + "</div>" : "") : "") +
        '<div class="hist-tl"><h4>타임라인</h4><div class="seg"><button type="button" data-hm="all" class="' + (HIST.mode === "all" ? "active" : "") + '">전체</button><button type="button" data-hm="trade" class="' + (HIST.mode === "trade" ? "active" : "") + '">매매만</button></div></div>' +
        '<div class="hist-row head"><span>날짜</span><span>사건</span><span>내용</span><span class="r">평균가</span><span class="r">보유</span><span class="r">비중</span></div>' +
        rows.map(function (e, i) {
          return '<div class="hist-row"' + (e.more ? ' data-more="' + i + '"' : "") + '><span class="num hist-d">' + esc((e.date || "").slice(5)) + '</span><span class="hist-ev ' + esc(e.cls) + '">' + esc(e.label) + "</span>" +
            '<div class="hist-why">' + esc(e.text) + (e.more ? " ›" : "") + (e.decisionKey ? ' <button type="button" class="hist-raw" data-key="' + esc(e.decisionKey) + '">원문 ›</button>' : "") +
            (e.sub ? "<small" + (e.warn ? ' class="warn"' : "") + ">" + esc(e.sub) + "</small>" : "") + "</div>" +
            '<span class="r num">' + (e.price ? won(e.price) : "—") + '</span><span class="r num">' + won(e.held) + '</span><span class="r num">' + (e.weight || 0).toFixed(1) + "%</span></div>" +
            (e.more ? '<div class="hist-more" id="hist-m' + i + '" hidden>' + esc(e.more) + "</div>" : "");
        }).join("") + "</div>";
    }
    el.innerHTML = html;
    el.hidden = false;
  }
  // 해외 비교기업(2026-11-03) — swing/agent/peers.py JSON 을 표로. 파싱 실패 시 원문 그대로
  var PEER_SRC = { "llm-proposed": "LLM 제안 · yfinance 시세 검증", curated: "큐레이션 목록", none: "비교기업 없음" };
  var PEER_MKT = { T: "일본", HK: "홍콩", SS: "상하이", SZ: "선전", TW: "대만", L: "런던", PA: "파리", DE: "독일", AS: "암스테르담", SW: "스위스",
    MI: "밀라노", MC: "마드리드", ST: "스톡홀름", CO: "코펜하겐", HE: "헬싱키", OL: "오슬로", BR: "브뤼셀", TO: "토론토", AX: "호주", NS: "인도", BO: "인도", SI: "싱가포르", IL: "런던(IOB)" };
  function peersHtml(raw) {
    var x;
    try { x = JSON.parse(raw); } catch (e) { return "<pre><code>" + esc(raw) + "</code></pre>"; }
    var ps = x.peers || [], ind = x.industry || {}, rej = x.rejected || [];
    var mkt = function (t) { var m = /\.([A-Z]+)$/.exec(t || ""); return m ? (PEER_MKT[m[1]] || m[1]) : "미국"; };
    var head = '<p class="peer-meta">' + esc(PEER_SRC[x.source] || x.source || "—") +
      (ind.sector || ind.industry ? " · 업종 " + esc([ind.sector, ind.industry].filter(Boolean).join(" / ")) : "") +
      (x.model ? " · " + esc(x.model) : "") + "</p>";
    var body = ps.length ? '<table class="peer-table"><thead><tr><th>기업</th><th>티커</th><th>시장</th><th>유사점</th></tr></thead><tbody>' + ps.map(function (p) {
      return "<tr><td>" + esc(p.name || "—") + '</td><td class="num">' + esc(p.ticker || "—") + "</td><td>" + esc(mkt(p.ticker)) + "</td><td>" + esc(p.note || "") + "</td></tr>";
    }).join("") + "</tbody></table>" : '<p class="muted">선정된 해외 비교기업이 없습니다.</p>';
    var tail = (rej.length ? '<p class="peer-meta">제외 ' + rej.map(function (r) { return esc(r.ticker) + "(" + esc(r.reason || "") + ")"; }).join(", ") + "</p>" : "") +
      (x.note ? '<p class="peer-meta">' + esc(x.note) + "</p>" : "");
    return head + body + tail;
  }
  function openDecision(key) {
    api("/api/swing/decision?key=" + encodeURIComponent(key)).then(function (d) {
      var sh = d.side === "short";
      $("dec-title").textContent = d.code + " · " + d.date + " · " +
        (d.purpose === "review" ? (sh ? "Short 환매 검토" : "매도 검토") : (sh ? "공매도 진입" : "신규 진입"));
      // 진입 판단이라도 재판별이 있으면 등급·Trader·손절·목표는 마지막 재판별 기준(2026-11-03), 진입가·비중은 진입 판단 그대로
      var lr = d.latestReview, rv = lr ? " · " + esc(lr.date.slice(5)) + " 재판별" : "";
      var stop = lr && lr.stop != null ? lr.stop : d.stop, tgt = lr ? lr.target : d.target;
      var g = [["PM 등급" + rv, lr ? rating(lr.rating, lr.error) : rating(d.rating, d.error)], ["Trader" + rv, esc((lr ? lr.trader : d.action) || "—")],
        // 판단 진입가 = 주문 진입가 상한(Long 이하·Short 이상에서만 체결), 아래에 실제 평단(히스토리 로드 후, 2026-11-04)
        ["진입가 리밋", '<span class="param-value entry">' + won(d.entry) + '</span><small class="dec-sub" id="dec-avg"></small>'], ["손절가" + (lr ? " · 재판별 후" : ""), '<span class="param-value stop">' + won(stop) + "</span>" +
          // PM 이 Trader 손절가를 바꿨으면(2026-11-17 PM **Stop Loss**) 아래에 Trader 값
          (!lr && d.trader_stop != null && d.stop != null && d.trader_stop !== d.stop ? '<small class="dec-sub">PM 조정 · Trader ' + won(d.trader_stop) + "</small>" : "")],
        ["목표가(PM)" + (lr ? " · 재판별 후" : ""), '<span class="param-value target">' + (tgt ? won(tgt) : "—") + "</span>"],
        ["비중", (d.pm_weight ? "PM " + (d.pm_weight * 100).toFixed(1) + "%" : "PM —") + " · Trader " + (d.weight ? (d.weight * 100).toFixed(1) + "%" : "—")]];
      g = [g[0], g[1], g[5], g[2], g[3], g[4]];     // 1열 PM 등급·Trader·비중 / 2열 진입가 리밋·손절가·목표가(2026-11-12)
      var h = '<div class="dec-grid">' + g.map(function (x) {
        return '<div class="port-item"><span class="port-lbl">' + x[0] + '</span><span class="port-val">' + x[1] + "</span></div>";
      }).join("") + "</div>";
      if (d.error) h += '<div class="dec-sec"><h4>판단 실패</h4><div class="report" style="color:#fca5a5">' + esc(d.error) + "</div></div>";
      if (lr && lr.summary) {                  // 진입 판단 팝업 — PM 요약은 같은 회차 마지막 재판별 기준, 최초 진입 요약은 접어서(2026-11-03)
        h += '<div class="dec-sec"><h4>PM 요약 <span class="muted">· 최근 재판별 ' + esc(lr.date.slice(5)) + (lr.count > 1 ? "(" + lr.count + "회 중 마지막)" : "") +
          "</span> " + rating(lr.rating) + ' <button type="button" class="hist-raw" data-key="' + esc(lr.key) + '">원문 ›</button></h4><div class="report">' + esc(lr.summary) + "</div>" +
          (d.summary ? '<details class="dec-first"><summary>최초 진입 판단 요약 · ' + esc((d.date || "").slice(5)) + "</summary>" + '<div class="report">' + esc(d.summary) + "</div></details>" : "") + "</div>";
      } else if (d.summary) h += '<div class="dec-sec"><h4>PM 요약</h4><div class="report">' + esc(d.summary) + "</div></div>";
      // 당일 등락 요인 분해 3D(2026-11-12, static/pf3d.js) — 요인이 있으면 맨 윗줄: 왼쪽 카드 3×2 + PM 요약 · 오른쪽 3D 카드
      var pf3d = window.PF3D ? PF3D.html(d) : "";
      if (pf3d) h = '<div class="dec-top"><div class="dec-left">' + h + "</div>" + pf3d + "</div>";
      h += '<div class="dec-sec" id="dec-hist" hidden></div>';
      var reps = d.reports || {}, known = {};
      ROLE_GROUPS.forEach(function (g) { g[1].forEach(function (r) { known[r[0]] = 1; }); });
      var extra = Object.keys(reps).filter(function (k) { return !known[k]; }).map(function (k) { return [k, k]; });
      var groups = ROLE_GROUPS.map(function (g, i) {
        return [g[0], g[1].concat(i === ROLE_GROUPS.length - 1 ? extra : []).filter(function (r) { return reps[r[0]]; })];
      }).filter(function (g) { return g[1].length; });
      // 단계 묶음은 접힌 상태. 역할이 하나인 단계는 원문 바로, 여럿이면 역할별로 한 번 더 접는다
      if (groups.length) h += '<div class="dec-sec"><h4>종합 리포트</h4>' + groups.map(function (g) {
        var rep = function (k) {   // peers 는 JSON 이라 코드 블록, 나머지는 마크다운
          return (k === "market" && d.chart ? techChart(d.chart, d) : "") +     // I-1 에 차트
            '<div class="report md">' + (k === "peers" ? peersHtml(reps[k]) : md(reps[k])) + "</div>";
        };
        var body = g[1].length === 1 ? rep(g[1][0][0])
          : '<div class="role-list">' + g[1].map(function (r) {
            return '<details data-role="' + esc(r[0]) + '"><summary>' + esc(r[1]) + "</summary>" + rep(r[0]) + "</details>";
          }).join("") + "</div>";
        return '<details class="stage"><summary>' + esc(g[0]) + (g[1].length > 1 ? ' <span class="muted">' + g[1].length + "</span>" : "") +
          "</summary>" + body + "</details>";
      }).join("") + "</div>";
      h += '<p class="muted" style="font-size:11px;margin-top:14px">판단 엔진 ' + esc(d.agent || "—") + "</p>";
      $("dec-body").innerHTML = h;
      bindTechChart($("dec-body"), d.chart);
      if (!$("decision").open) $("decision").showModal();
      $("decision").scrollTop = 0;
      if (window.PF3D) { if (pf3d) PF3D.mount(d, decName(d), openRole); else PF3D.unmount(); }
      loadHistory(key);
    }).catch(function (e) { alert("판단 원문을 불러오지 못했습니다: " + e.message); });
  }
  // 3D 카드 연동(2026-11-12): 가운데 이름(보유·주문·거래 기록에서 종목명) · 항목을 누르면 종합 리포트의 그 역할을 연다
  function decName(d) {
    var c = d.code;
    var hit = [].concat(S.positions || [], S.trades || []).find(function (x) { return x && x.code === c && x.name; });
    return hit ? hit.name : c;
  }
  function openRole(cat) {
    var el = document.querySelector('#dec-body details[data-role="' + cat + '"]');
    if (!el) return;
    Array.prototype.forEach.call(document.querySelectorAll("#dec-body details[data-role]"), function (x) { x.open = x === el; });
    var st = el.closest("details.stage"); if (st) st.open = true;
  }
  $("decision").addEventListener("close", function () { if (window.PF3D) PF3D.unmount(); });
  document.addEventListener("click", function (e) {
    var b = e.target.closest("[data-key]");    // 사유 배지(매도 판단)가 행(진입 판단)보다 우선
    if (!b) return;
    // 종목명 클릭 = 트레이딩 히스토리를 펼친 채로, 히스토리 안에서 원문으로 이동해도 펼침 유지(2026-11-03)
    HIST.open = !!(e.target.closest(".stock-name, .reflect-name") || e.target.closest("#dec-hist"));
    openDecision(b.getAttribute("data-key"));
  });
  document.addEventListener("click", function (e) {
    var seg = e.target.closest("#dec-hist [data-hm]");
    if (seg) { HIST.mode = seg.getAttribute("data-hm"); renderHistory(); return; }
    var hd = e.target.closest("#dec-hist [data-hday]");
    if (hd) {
      var d = hd.getAttribute("data-hday"), key = HIST.key;
      HIST.day = HIST.day === d ? null : d;
      renderHistory();
      if (HIST.day && !HIST.dayViews[d]) {
        api("/api/swing/history?key=" + encodeURIComponent(key) + "&day=" + d).then(function (x) {
          if (HIST.key !== key) return;
          HIST.dayViews[d] = x.dayView || { d: d, bars: [], fills: [] };
          renderHistory();
        }).catch(function () { HIST.dayViews[d] = { d: d, bars: [], fills: [] }; renderHistory(); });
      }
      return;
    }
    if (e.target.closest("#dec-hist [data-key]")) return;
    var more = e.target.closest("#dec-hist .hist-row[data-more]");
    if (more) { var m = $("hist-m" + more.getAttribute("data-more")); if (m) m.hidden = !m.hidden; return; }
    if (e.target.closest("#dec-hist .hist-card")) { HIST.open = !HIST.open; renderHistory(); }
  });
  document.addEventListener("keydown", function (e) {
    if ((e.key === "Enter" || e.key === " ") && e.target.classList && e.target.classList.contains("hist-card")) {
      e.preventDefault(); HIST.open = !HIST.open; renderHistory();
    }
  });

  // ── 유니버스(2026-10-13) — 업종별 종목 수급 모멘텀, 관찰 모드(후보 미연결). /api/swing/universe?date= ──
  var UN = { doc: null, dir: "all", sec: null };
  var UN_SIGC = { "동반강세": "var(--sig-strong)", "수급유입": "var(--sig-inflow)", "수급이탈": "var(--sig-outflow)", "동반약세": "var(--sig-weak)" };
  function unC(s) { return UN_SIGC[s] || "#64748b"; }
  function fmtEok(v) { return v == null ? "—" : Math.round(v).toLocaleString("ko-KR") + "억"; }
  function sgn(v, d, unit) { return v == null ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(d == null ? 0 : d) + (unit || ""); }
  function cls(v, inv) { if (v == null || v === 0) return ""; return (inv ? v < 0 : v > 0) ? "up" : "down"; }
  function sbar(sc) {
    if (sc == null) return '<span class="sc muted">—</span>';
    return '<span class="sbar"><i class="' + (sc >= 0 ? "l" : "s") + '" style="width:' + (Math.abs(sc) / 5 * 50) + '%"></i></span> ' +
      '<span class="sc ' + (sc > 0 ? "up" : sc < 0 ? "down" : "muted") + '">' + (sc > 0 ? "+" : "") + sc + "</span>";
  }
  function unHeld(x) { return x.held || S.held[x.code] || S.heldShort[x.code]; }
  function unFlags(x) {
    var h = "";
    if (unHeld(x)) h += '<span class="flag held">● 보유</span>';
    if (x.pending) h += '<span class="flag pend">대기</span>';
    if (x.hasStockFuture) h += '<span class="flag fut">F</span>';
    if (x.shortHigh) h += '<span class="flag short-top">공매도↑</span>';
    if (x.done) h += '<span class="flag done">✓ ' + esc(String(x.done).slice(5)) + "</span>";
    return h;
  }
  function unMin() { return (UN.doc && UN.doc.knobs && UN.doc.knobs.candMin) || 2; }
  // 후보 기준(2026-10-14 T2): 문서 knobs.rankBasis = total 이면 종합 ≥ totalMin, 아니면 모멘텀 ≥ candMin
  function unByTotal() { return !!(UN.doc && UN.doc.knobs && UN.doc.knobs.rankBasis === "total"); }
  function unIsCand(x) {
    if (x.score == null) return false;
    if (unByTotal()) return x.totalScore != null && x.totalScore >= ((UN.doc.knobs.totalMin != null) ? UN.doc.knobs.totalMin : 50);
    return x.score >= unMin();
  }
  function unCandTxt(kn) {
    kn = kn || {};
    return kn.rankBasis === "total" ? "종합 ≥ " + (kn.totalMin != null ? kn.totalMin : 50) + "(유동성 미달 제외)" : "점수 ≥ +" + (kn.candMin || 2);
  }
  function unRunState(code) {
    var run = S.run || {}, all = (run.candidates || []).concat(run.shortCandidates || []);
    var c = all.filter(function (r) { return r.code === code; })[0];
    if (!c) return null;
    var who = c.source === "universe" ? "" : c.source === "catalyst" ? '<span class="flag cat">촉매</span> ' : '<span class="flag">매트릭스</span> ';
    if (c.ordered) return who + '<span class="state ordered" title="' + won(c.qty) + '주">주문 ' + wpct(c.weight) + "</span>";
    if (/판단 실패/.test(c.why || "")) return who + '<span class="state skipped">판단 실패</span>';
    return who + '<span class="state hold-ok">' + esc(c.rating || "—") + "</span>";
  }
  function unState(x, s) {
    if (!s.dir) return '<span class="state x">관찰</span>';
    if (unHeld(x)) return '<span class="state hold">보유 중</span>';
    var r = unRunState(x.code);
    if (r) return r;
    if (x.pending) return '<span class="state q">주문 대기</span>';
    if (x.done) return '<span class="state x">쿨다운</span>';
    return unIsCand(x) ? '<span class="state cand">후보</span>' : '<span class="state x">' + (unByTotal() ? "종합 미달" : "점수 미달") + "</span>";
  }
  function unAll(doc, side) {
    var bySec = {};
    (doc.sectors || []).forEach(function (s) { bySec[s.name] = s; });
    var ranked = side === "long" ? doc.rankLong : doc.rankShort;
    if (ranked) return ranked.map(function (x) { return Object.assign({ _s: bySec[x.sector] || { dir: side } }, x); });
    var out = [];                                                   // 구 문서(통합 순위 없음) 폴백
    (doc.sectors || []).forEach(function (s) {
      if (s.dir !== side) return;
      (s.top || []).forEach(function (x) { out.push(Object.assign({ sector: s.name, signal: s.signal, _s: s }, x)); });
    });
    out.sort(function (a, b) { return (b.score - a.score) || ((b.tv1w || 0) - (a.tv1w || 0)); });
    return out;
  }
  // 공매도Δ·대차Δ 색(2026-10-15): Long 행 = 감소가 적(유리), Short 행 = 증가가 적(공매도 압력 ↑ = Short 에 유리)
  function unInv(x) { return (x.side || (x._s && x._s.dir)) !== "short"; }
  function unTopRows(arr) {
    if (!arr.length) return '<div class="mx-empty">해당 방향 업종 없음</div>';
    // 2026-10-14 업종별 Top10 의 대표 열 3개 추가: 주가(3M·1M) · 20일 거래대금(억, 시총) · 종합(종합점수, 주가·수급 / 유동성 미달). 점수는 칩만(막대 제거)
    var h = '<div class="tr top"><span>#</span><span>종목 · 업종</span><span style="text-align:right">점수</span><span class="v c4">거래대금Δ</span>' +
      '<span class="v c5">외+기</span><span class="v c6">공매도Δ</span><span class="v c7">주가 3M</span><span class="v c9">20일 평균대금(억)</span><span class="v c8">종합</span></div>';
    arr.slice(0, 10).forEach(function (x, i) {
      var fo = (x.frgn1w || 0) + (x.orgn1w || 0), ts = x.totalScore;
      var tot = ts != null ? '<span class="tot" style="--w:' + Math.max(0, Math.min(100, ts)) + '%">' + ts.toFixed(0) + "</span><small>주가" + (x.pxScore == null ? "—" : x.pxScore.toFixed(0)) + "·수급" + (x.flowScore == null ? "—" : x.flowScore.toFixed(0)) + "</small>"
        : x.liqGate ? '<span class="muted" title="유동성 점수 ' + (x.liqScore == null ? "—" : x.liqScore.toFixed(1)) + ' < 30 — 종합 미산정">유동성 미달</span><small>유동성 ' + (x.liqScore == null ? "—" : x.liqScore.toFixed(0)) + "</small>" : '<span class="muted">—</span><small>데이터 부족</small>';
      h += '<div class="tr top"><span class="rk">' + (x.rankAll || i + 1) + '</span><span class="nm">' + esc(x.name) + "<small>" + esc(x.sector) + " · " + sig(x.signal) +
        (x.rank ? ' <span class="muted">업종 ' + x.rank + "위</span>" : "") + "</small></span>" +
        '<span style="text-align:right"><span class="sc ' + (x.score > 0 ? "up" : x.score < 0 ? "down" : "muted") + '">' + (x.score == null ? "—" : (x.score > 0 ? "+" : "") + x.score) + "</span></span>" +
        '<span class="v c4 ' + cls(x.tvMom) + '">' + (x.tvMom == null ? "—" : sgn(x.tvMom * 100, 0, "%")) + "<small>" + fmtEok(x.tv1w) + "</small></span>" +
        '<span class="v c5 ' + cls(fo) + '">' + sgn(fo, 0, "억") + "<small>" + sgn(x.flowBp, 0, "bp") + "</small></span>" +
        '<span class="v c6 ' + cls(x.shortMom, unInv(x)) + '">' + sgn(x.shortMom, 1, "%p") + "<small>" + (x.shortRlim1w == null ? "—" : x.shortRlim1w.toFixed(1) + "%") + "</small></span>" +
        '<span class="v c7 ' + cls(x.ret3m) + '">' + sgn(x.ret3m, 1, "%") + "<small>1M " + sgn(x.ret1m, 1, "%") + "</small></span>" +
        '<span class="v c9">' + (x.tv20d == null ? "—" : Math.round(x.tv20d).toLocaleString("ko-KR")) + "<small>시총 " + (x.cap ? Math.round(x.cap).toLocaleString("ko-KR") : "—") + "</small></span>" +
        '<span class="v c8">' + tot + "</span></div>";
    });
    return h;
  }
  // 그날 유니버스 소스 처리 결과 KPI(2026-10-14 — '산출' 타일 대체): 분석 → 주문, Long/Short, 상한 초과·쿨다운 제외
  function unRunKpi() {
    var run = S.run || {};
    var u = (run.candidates || []).concat(run.shortCandidates || []).filter(function (r) { return r.source === "universe"; });
    if (!u.length && !run.date) return ["유니버스 분석 → 주문", "—", "이 날 런 없음"];
    var ord = u.filter(function (r) { return r.ordered; });
    var L = u.filter(function (r) { return r.side !== "short"; }), Sh = u.filter(function (r) { return r.side === "short"; });
    var cap = (run.uniCapSkipped || []).length + (run.uniShortCapSkipped || []).length;
    var cool = null;
    (run.notes || []).forEach(function (n) { var m = /쿨다운 제외 (\d+)/.exec(n); if (m) cool = +m[1]; });
    var sub = "Long " + L.filter(function (r) { return r.ordered; }).length + "/" + L.length + " · Short " + Sh.filter(function (r) { return r.ordered; }).length + "/" + Sh.length +
      (cap ? " · 상한 초과 " + cap : "") + (cool != null ? " · 쿨다운 " + cool : "");
    if (!u.length) sub = "유니버스 후보 없음" + (cool != null ? " · 쿨다운 " + cool : "");
    return ["유니버스 분석 → 주문", u.length + '<small> → ' + ord.length + "</small>", sub];
  }
  // 보유 겹침 알약(2026-10-16) — Top 안의 보유 종목, Long = 빨강 · Short = 파랑. 방향은 현재 보유(S.held/heldShort) 우선, 없으면 업종 방향
  function heldPills(doc) {
    var seen = {}, out = [];
    (doc.sectors || []).forEach(function (s) {
      (s.top || []).forEach(function (x) {
        if (!x.held || seen[x.code]) return;
        seen[x.code] = 1;
        var side = S.heldShort && S.heldShort[x.code] ? "short" : S.held && S.held[x.code] ? "long" : (s.dir === "short" ? "short" : "long");
        out.push('<span class="held-pill ' + side + '" title="' + esc(s.name) + " · " + (side === "short" ? "Short" : "Long") + ' 보유">' + esc(x.name) + "</span>");
      });
    });
    return out.length ? '<div class="held-pills">' + out.join("") + "</div>" : "";
  }
  function renderUniverse(res) {
    var doc = res && res.universe;
    UN.doc = doc; UN.sec = null;
    ["cand-asof", "short-cand-asof"].forEach(function (id) {       // 신규 후보 머리 — 업종별 수급 모멘텀 기준 알약(2026-10-16)
      var el = $(id); if (!el) return;
      el.hidden = !doc;
      if (doc) el.innerHTML = '업종별 수급 모멘텀 기준 <b>' + esc(doc.date + " " + String(doc.asof || "").slice(11, 16)) + "</b>";
    });
    setCount("cnt-universe", doc ? doc.summary.top : 0);
    if (!doc) {
      ["un-chips", "un-kpis", "un-strip", "un-score-rules", "un-knobs", "un-log", "un-foot"].forEach(function (id) { $(id).innerHTML = ""; });
      $("un-top-long").innerHTML = $("un-top-short").innerHTML = '<div class="mx-empty">유니버스 미산출 — 17:05 크론 이후 표시</div>';
      $("un-table").innerHTML = '<tbody><tr class="empty"><td>이 날 유니버스 없음</td></tr></tbody>';
      $("un-log-sub").textContent = "";
      return;
    }
    var sm = doc.summary || {}, dg = doc.diag || {}, kn = doc.knobs || {}, calls = dg.calls || {};
    $("un-chips").innerHTML = [["기준", doc.date + " " + String(doc.asof || "").slice(11, 16)], ["주간 브리핑", String(doc.wbAsof || "—").slice(0, 16)],
      ["거래대금·투자자", "DB증권"], ["공매도·대차", "KIS T+1"], ["후보", "독립 소스 · " + unCandTxt(doc.knobs) + " · 하루 " + (S.config && S.config.uniNewPerDay != null ? S.config.uniNewPerDay : 5) + "/" + (S.config && S.config.uniNewShortPerDay != null ? S.config.uniNewShortPerDay : 5)]]
      .map(function (c) { return '<span class="chip">' + c[0] + " <b>" + esc(c[1]) + "</b></span>"; }).join("");
    var kp = [["업종", sm.sectors, "신호 " + sm.signaled + " · 혼조 " + sm.mixed + " · 대분류 제외 " + sm.big],
      ["1차 컷 → Top", sm.cut + "<small> → " + sm.top + "</small>", "거래대금 상위 " + kn.topkTv + " ∪ 시총 " + kn.topkCap + " · 20일 평균 거래대금 ≥ " + kn.minTvEok + "억"],
      ["Long 후보", sm.long, unCandTxt(kn) + " · 상방 업종", "long"],
      ["Short 후보", sm.short, "선물 상장 " + sm.shortFut + " · 하방 업종", "short"],
      ["보유 겹침", sm.heldOverlap, "Top 안의 보유 종목" + heldPills(doc)],
      unRunKpi()];
    $("un-kpis").innerHTML = kp.map(function (k) {
      return '<div class="kpi"><div class="kpi-lbl">' + k[0] + '</div><div class="kpi-val ' + (k[3] || "") + '">' + k[1] + '</div><div class="kpi-sub">' + k[2] + "</div></div>";
    }).join("");
    // 2026-10-14 섹터 시그널 종목 관찰과 같은 구분 — 1열 4행(동반강세·수급유입·수급이탈·동반약세), 행 안은 업종 칩(이름·막대·거래대금 Δ4주). 혼조·대분류는 스트립 제외(표에는 유지)
    function ssCard(s, i) {
      var mom = s.secTvMom, pct = mom == null ? 0 : Math.round(Math.min(1, Math.max(0, (mom + 0.4) / 0.9)) * 100);
      return '<div class="ss" data-i="' + i + '" style="--c:' + unC(s.signal) + '"><span class="n">' + esc(s.name) + (s.big ? ' <em title="대분류 — 관찰(후보 제외 · 중분류와 종목 중복)">大</em>' : "") + "</span>" +
        '<span class="bar"><i style="width:' + pct + "%;background:" + (mom > 0 ? "var(--up-red)" : "var(--down-blue)") + '"></i></span>' +
        '<b class="v ' + cls(mom) + '">' + (mom == null ? "—" : sgn(mom * 100, 0, "%")) + "</b></div>";
    }
    var secs = (doc.sectors || []).map(function (s, i) { return { s: s, i: i }; });
    var UN_QSUB = { "동반강세": "Long 산출", "수급유입": "Long 산출", "수급이탈": "Short 산출", "동반약세": "Short 산출" };
    function quad(title, sub, xs, extra) {
      return '<div class="ss-q' + (extra || "") + '"><div class="qh"><h4>' + title + "<small>" + xs.length + '업종</small></h4><div class="mx-tag">' + sub + "</div></div>" +
        (xs.length ? '<div class="cards">' + xs.map(function (o) { return ssCard(o.s, o.i); }).join("") + "</div>" : '<div class="mx-empty">해당 업종 없음</div>') + "</div>";
    }
    $("un-strip").innerHTML = SIG_ORDER.map(function (k) {
      return quad(k, UN_QSUB[k], secs.filter(function (o) { return o.s.dir != null && o.s.signal === k; }), '" style="--c:' + unC(k));
    }).join("");
    $("un-strip").querySelectorAll(".ss").forEach(function (el) {
      el.addEventListener("click", function () { var i = +el.dataset.i; UN.sec = UN.sec === i ? null : i; renderUniverseTable(); });
    });
    $("un-top-long").innerHTML = unTopRows(unAll(doc, "long"));
    $("un-top-short").innerHTML = unTopRows(unAll(doc, "short"));
    $("un-score-rules").innerHTML = [["거래대금 가속 (1W ÷ 4W 평균 − 1)", "±2"], ["외인+기관 순매수 ÷ 시총 (bp)", "±2"],
      ["공매도 비중(거래량 대비) Δ %p (Long 감소 · Short 증가)", "±1"], ["대차잔고 주간 증감", "±1"], ["1W 가격 방향 일치", "+1"], ["공매도 비중 높음 (Short 만)", "+1"]]
      .map(function (r) { return '<div class="rule lg"><span>' + r[0] + "</span><span>" + r[1] + "</span></div>"; }).join("");
    var pm = (S.config && S.config.uniPickMode) || "roundrobin";
    var pmTxt = { roundrobin: "업종 라운드로빈(업종당 1개씩 순환)", rank: "통합 순위 상위", sectorcap: "통합 순위 + 업종당 " + ((S.config && S.config.uniSectorCap) || 2) }[pm] || pm;
    $("un-knobs").innerHTML = [["선정 방식", pmTxt], ["1차 컷", "거래대금 " + kn.topkTv + " ∪ 시총 " + kn.topkCap], ["유동성 하한", "20일 평균 ≥ " + kn.minTvEok + "억"],
      ["업종별 Top", kn.topN], ["허브 보강", "예비 상위 " + kn.flowPerSector], ["방향", "상방→Long · 하방→Short · 혼조→관찰(거래대금 가속만)"],
      ["대분류(제조·금융)·혼조", "Top10 계산·표시 · 후보·순위·백분위 풀 제외(점수는 같은 방향 풀 기준 상당값)"], ["후보", unCandTxt(kn) + " · 보유·대기·매트릭스·쿨다운 제외"], ["선정 기준", kn.rankBasis === "total" ? "종합점수(업종 Top·후보·순서) — 시뮬 T2" : "모멘텀 점수"], ["단위 나눗셈", "거래대금 " + kn.tvDiv + " · 수급 " + kn.flowDiv]]
      .map(function (r) { return '<div class="rule"><span>' + r[0] + "</span><span>" + esc(String(r[1])) + "</span></div>"; }).join("");
    var L = ["<div>" + esc(doc.date) + " 산출 " + esc(String(doc.asof || "").slice(11, 19)) + " · " + (dg.secs || 0) + "s</div>",
      "<div>업종 " + sm.sectors + " 조인 · 미매칭 " + (dg.unmatched || []).length +
      ((dg.unmatched || []).length ? " (" + esc(dg.unmatched.slice(0, 6).join(", ")) + ")" : "") + "</div>",
      "<div>1차 컷 " + sm.cut + " → Top " + sm.top + " · Long 후보 " + sm.long + " · Short 후보 " + sm.short + "</div>",
      (function () { var run = S.run || {}, u = (run.candidates || []).concat(run.shortCandidates || []).filter(function (r) { return r.source === "universe"; });
        return u.length ? "<div>이 날 유니버스 소스 분석 " + u.length + " · 주문 " + u.filter(function (r) { return r.ordered; }).length +
          ((run.uniCapSkipped || []).length + (run.uniShortCapSkipped || []).length ? " · 상한 초과 " + ((run.uniCapSkipped || []).length + (run.uniShortCapSkipped || []).length) : "") + "</div>" : '<div class="dim">이 날 유니버스 소스 분석 없음</div>'; })(),
      '<div class="dim">DB증권 ' + (calls.db || 0) + "콜 · KIS 허브 " + (calls.hub || 0) + "콜</div>"];
    (dg.errors || []).slice(0, 8).forEach(function (e) { L.push('<div class="warn">⚠ ' + esc(e) + "</div>"); });
    if ((dg.errors || []).length > 8) L.push('<div class="warn">… 오류 ' + dg.errors.length + "건</div>");
    $("un-log").innerHTML = L.join("");
    $("un-log-sub").textContent = "17:05 크론 · 매트릭스와 독립 소스 · 공통 점수";
    var b = doc.basis || {};
    $("un-foot").textContent = [b.tv, b.flow, b.short, b.loan].filter(Boolean).join(" · ") + " · 리츠·ETF·우선주 제외 · 관찰 우선순위이며 매매 권유 아님";
    renderUniverseTable();
  }
  // 히트맵(수익률, 한국식 빨강=상승·파랑=하락) · 점수 막대(0~100, 파랑 / 종합은 보라) — 2026-10-14 브레인 리포트 양식
  function heat(v, g) {
    if (v == null) return '<td class="num r muted ' + (g || "") + '">—</td>';
    var a = Math.min(Math.abs(v), 50) / 50 * 0.45;
    var bg = v > 0 ? "rgba(239,68,68," + a + ")" : v < 0 ? "rgba(59,130,246," + a + ")" : "transparent";
    return '<td class="num r heat ' + cls(v) + " " + (g || "") + '" style="background:' + bg + '">' + sgn(v, 1, "%") + "</td>";
  }
  // 점수 셀 = 숫자 + 뒤쪽 채움색(0~100 비례, 이미지 양식) — 막대 없음(폭 절약, 2026-10-14)
  var FILL = { "": "rgba(96,165,250,.38)", total: "rgba(167,139,250,.45)", gate: "rgba(148,163,184,.35)" };
  function scoreBar(v, kind, g) {
    if (v == null) return '<td class="num r muted ' + (g || "") + '">—</td>';
    var w = Math.max(0, Math.min(100, v)), c = FILL[kind || ""] || FILL[""];
    return '<td class="num r sfill ' + (g || "") + '" style="background-image:linear-gradient(90deg,' + c + " " + w + "%,transparent " + w + '%)">' + v.toFixed(1) + "</td>";
  }
  function renderUniverseTable() {
    var doc = UN.doc, tbl = $("un-table");
    if (!doc) return;
    var exHeld = $("un-ex-held").checked, futOnly = $("un-fut-only").checked, sortK = $("un-sort").value;
    $("un-strip").querySelectorAll(".ss").forEach(function (e) {
      var i = +e.dataset.i, s = doc.sectors[i], on = (UN.sec == null || UN.sec === i) && (UN.dir === "all" || s.dir === UN.dir);
      e.classList.toggle("sel", UN.sec === i); e.classList.toggle("off", !on);
    });
    // 업종을 고르면 통합 상위 10 은 숨기고 그 업종 표만(2026-10-14)
    $("un-top-head").style.display = $("un-top-body").style.display = UN.sec == null ? "" : "none";
    var list = doc.sectors.map(function (s, i) { return { s: s, i: i }; })
      .filter(function (o) { return (UN.sec == null || UN.sec === o.i) && (UN.dir === "all" || o.s.dir === UN.dir); });
    // 열 = 점수 구성 단위로 묶음(2026-10-14): 기본 → 주가(1W·1M~YTD → 주가점수) → 유동성(20일 거래대금 → 유동성점수)
    // → 수급(거래대금 1W·Δ, 외인, 기관, 수급/시총, 공매도 Δ, 대차 Δ → 수급점수) → 종합. 4번째 항목 = 그룹 클래스
    var COLS = [["#"], ["종목"], ["방향"], ["점수", "r"], ["시총", "r", "억"],
      ["1W", "r", "", "g-px"], ["1M", "r", "", "g-px"], ["3M", "r", "", "g-px"], ["6M", "r", "", "g-px"], ["12M", "r", "", "g-px"], ["YTD", "r", "", "g-px"], ["주가", "r", "점수", "g-px s"],
      ["20일 평균대금", "r", "억", "g-liq"], ["유동성", "r", "점수", "g-liq s"],
      ["대금 1W", "r", "Δ4주", "g-flow"], ["외인 1W", "r", "억", "g-flow"], ["기관 1W", "r", "억", "g-flow"], ["수급/시총", "r", "bp", "g-flow"],
      ["공매도", "r", "비중 · Δ%p", "g-flow"], ["대차 Δ", "r", "억", "g-flow"], ["수급", "r", "점수", "g-flow s"],
      ["종합", "r", "점수", "g-total s"]];
    // 그룹 띠·열 이름은 이름만 화면에, 설명·단위는 툴팁(2026-10-16) — [이름, colspan, 클래스, 툴팁]
    var UN_GROUPS = [["모멘텀", 5, "", "모멘텀 점수 −5~+5 · 시총(억)"], ["주가", 7, "g-px", "1M·3M·6M·12M 수익률 백분위 평균 (1W·YTD 는 표시만)"],
      ["유동성", 2, "g-liq", "20일 평균 거래대금 백분위 · 30 미만이면 종합 제외(유동성 미달)"],
      ["수급", 7, "g-flow", "수급/시총 · −공매도 비중Δ(거래량 대비) · −대차Δ · 거래대금 가속 의 백분위 평균"], ["종합", 1, "g-total", "0.55 × 주가 + 0.45 × 수급"]];
    var NCOL = COLS.length;
    var th = function (c, tag) { return "<" + tag + ' class="' + (c[1] || "") + (c[3] ? " " + c[3] : "") + '"' + (c[2] ? ' title="' + esc(c[2]) + '"' : "") + ">" + c[0] + "</" + tag + ">"; };
    var gth = function (g, tag) { return "<" + tag + ' colspan="' + g[1] + '" class="' + (g[2] || "") + '"' + (g[3] ? ' title="' + esc(g[3]) + '"' : "") + ">" + g[0] + "</" + tag + ">"; };
    var head = '<thead><tr class="grp">' + UN_GROUPS.map(function (g) { return gth(g, "th"); }).join("") + "</tr><tr>" +
      COLS.map(function (c) { return th(c, "th"); }).join("") + "</tr></thead>";
    // 업종을 펼쳤을 때 어느 열인지 보이도록 업종 머리줄 아래에 열 제목을 반복(2026-10-14)
    var colRow = function (k, closed) {
      return '<tr class="row colhead grp' + (closed ? " hide" : "") + '" data-k="' + k + '">' + UN_GROUPS.map(function (g) { return gth(g, "td"); }).join("") + "</tr>" +
        '<tr class="row colhead' + (closed ? " hide" : "") + '" data-k="' + k + '">' + COLS.map(function (c) { return th(c, "td"); }).join("") + "</tr>";
    };
    var open = UN.sec != null ? 99 : 5, h = "";
    list.forEach(function (o, k) {
      var s = o.s, closed = k >= open;
      var rows = (s.top || []).filter(function (x) { return !(exHeld && (unHeld(x) || x.pending)) && !(futOnly && !x.hasStockFuture); });
      if (s.dir && sortK !== "score") {
        rows = rows.slice().sort(function (a, b) {
          var av = a[sortK], bv = b[sortK];
          if (sortK === "shortMom" && s.dir === "long") { av = -av; bv = -bv; }
          if (sortK === "totalScore" || sortK === "pxScore") { av = av == null ? -1 : av; bv = bv == null ? -1 : bv; }
          if (sortK === "flowBp" && s.dir === "short") { av = -av; bv = -bv; }
          return (bv == null ? -1e9 : bv) - (av == null ? -1e9 : av);
        });
      }
      var nC = (s.top || []).filter(unIsCand).length;
      h += '<tr class="sec' + (closed ? " closed" : "") + '" data-k="' + k + '" style="--c:' + unC(s.signal) + '"><td colspan="' + NCOL + '"><span class="sn">' + esc(s.name) + " " + sig(s.signal) + "</span>" +
        '<span class="st">1W <b class="' + cls(s.chgPct) + '">' + sgn(s.chgPct, 2, "%") + "</b> · 거래대금 <b>" + fmtEok(s.secTv1w != null ? s.secTv1w : s.secTvDay) + "</b> " +
        '<b class="' + cls(s.secTvMom) + '">' + (s.secTvMom == null ? "" : sgn(s.secTvMom * 100, 0, "%")) + "</b> · 외+기 <b>" + sgn((s.frgn || 0) + (s.orgn || 0), 0, "억") + "</b> · " +
        (s.dir ? "후보 <b>" + nC + "</b> / Top" + (s.top || []).length : s.big ? "대분류 — 관찰(후보 제외 · 중분류와 종목 중복)" : "혼조 — 관찰(후보 제외)") +
        (s.error ? ' · <span class="up">' + esc(s.error) + "</span>" : "") + '</span><span class="more">' + (closed ? "펼치기" : "접기") + "</span></td></tr>";
      if (rows.length) h += colRow(k, closed);
      rows.forEach(function (x) {
        h += '<tr class="row' + (closed ? " hide" : "") + '" data-k="' + k + '"><td class="num">' + x.rank + "</td><td>" + stock(x.name, x.code) + "</td><td>" +
          (x.side ? '<span class="side-tag ' + x.side + '">' + x.side.toUpperCase() + "</span>" : '<span class="muted">—</span>') + "</td>" +
          '<td class="r">' + (x.score == null ? '<span class="sc muted">—</span>' : '<span class="sc ' + (x.score > 0 ? "up" : x.score < 0 ? "down" : "muted") + '">' + (x.score > 0 ? "+" : "") + x.score + "</span>") + "</td>" +
          '<td class="num r">' + (x.cap ? Math.round(x.cap).toLocaleString("ko-KR") : "—") + "</td>" +
          // 주가
          heat(x.ret1w, "g-px") + heat(x.ret1m, "g-px") + heat(x.ret3m, "g-px") + heat(x.ret6m, "g-px") + heat(x.ret12m, "g-px") + heat(x.retYtd, "g-px") + scoreBar(x.pxScore, "", "g-px s") +
          // 유동성
          '<td class="num r g-liq">' + (x.tv20d == null ? "—" : Math.round(x.tv20d).toLocaleString("ko-KR")) + "</td>" + scoreBar(x.liqScore, x.liqGate ? "gate" : "", "g-liq s") +
          // 수급
          '<td class="num r g-flow">' + fmtEok(x.tv1w != null ? x.tv1w : x.tvDay) + '<small class="' + cls(x.tvMom) + '">' + (x.tv1w == null && x.tvDay != null ? "당일" : x.tvMom == null ? "" : sgn(x.tvMom * 100, 0, "%")) + "</small></td>" +
          '<td class="num r g-flow ' + cls(x.frgn1w) + '">' + sgn(x.frgn1w, 0) + '</td><td class="num r g-flow ' + cls(x.orgn1w) + '">' + sgn(x.orgn1w, 0) + "</td>" +
          '<td class="num r g-flow ' + cls(x.flowBp) + '">' + sgn(x.flowBp, 0, "bp") + "</td>" +
          '<td class="num r g-flow">' + (x.shortRlim1w == null ? "—" : x.shortRlim1w.toFixed(1) + "%") + '<small class="' + cls(x.shortMom, unInv(x)) + '">' + sgn(x.shortMom, 1) + "</small></td>" +
          '<td class="num r g-flow ' + cls(x.loanChg, unInv(x)) + '">' + sgn(x.loanChg, 0) + "</td>" + scoreBar(x.flowScore, "", "g-flow s") +
          // 종합
          (x.totalScore == null ? '<td class="num r muted g-total s" title="' + (x.liqGate ? "유동성 점수 " + (x.liqScore == null ? "—" : x.liqScore.toFixed(1)) + " < 30 — 종합 미산정" : "데이터 부족") + '">' + (x.liqGate ? "유동성 미달" : "—") + "</td>" : scoreBar(x.totalScore, "total", "g-total s")) +
          "</tr>";
      });
      if (!rows.length) h += '<tr class="row' + (closed ? " hide" : "") + '" data-k="' + k + '"><td colspan="' + NCOL + '" class="muted" style="text-align:center">표시할 종목 없음</td></tr>';
    });
    if (!list.length) h = '<tr class="empty"><td colspan="' + NCOL + '">조건에 맞는 업종 없음</td></tr>';
    // 열 제목은 업종 블록마다(그룹 띠 + 열 이름, main 토글과 같은 구성) — 표 맨 위 공통 머리줄은 빈 결과일 때만
    tbl.innerHTML = (list.length ? "" : head) + "<tbody>" + h + "</tbody>";
    tbl.querySelectorAll("tr.sec").forEach(function (tr) {
      tr.addEventListener("click", function () {
        var k = tr.dataset.k, c = tr.classList.toggle("closed");
        tr.querySelector(".more").textContent = c ? "펼치기" : "접기";
        tbl.querySelectorAll('tr.row[data-k="' + k + '"]').forEach(function (r) { r.classList.toggle("hide", c); });
      });
    });
  }
  $("un-dir").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () {
      $("un-dir").querySelectorAll("button").forEach(function (x) { x.classList.toggle("active", x === b); });
      UN.dir = b.dataset.v; renderUniverseTable();
    });
  });
  ["un-ex-held", "un-fut-only", "un-sort"].forEach(function (id) { $(id).addEventListener("change", renderUniverseTable); });

  // ── 기준일 로드 ──
  // ── 장중 실시간 갱신(2026-11-04) — 평일 08:55~15:40(KST) 10초마다 /api/swing/live, 바뀐 현재가는 깜빡임(메인 대시보드와 같은 방식) ──
  var LIVE_MS = 10000;
  function inSession() {
    var k = new Date(Date.now() + 9 * 3600e3), d = k.getUTCDay(), m = k.getUTCHours() * 60 + k.getUTCMinutes();
    return d >= 1 && d <= 5 && m >= 8 * 60 + 55 && m <= 15 * 60 + 40;
  }
  function liveTick() {
    if (!inSession() || document.hidden) { setTimeout(liveTick, LIVE_MS); return; }
    api("/api/swing/live").then(function (r) {
      if (!r || !r.live || !S.summary) return;
      var prev = {}, by = {};
      (S.positions || []).forEach(function (p) { prev[p.id] = p.price != null ? p.price : p.lastClose; });
      r.positions.forEach(function (x) { by[x.id] = x; });
      var have = {};
      S.positions = (S.positions || []).filter(function (p) { return by[p.id]; }).map(function (p) { have[p.id] = 1; return Object.assign({}, p, by[p.id]); })
        .concat(r.positions.filter(function (x) { return !have[x.id]; }));   // 장중 신규 체결 행(live:*)은 통째로 온다
      Object.assign(S.summary, { equity: r.equity, retPct: r.retPct, liveTs: r.liveTs, liveDate: r.liveDate, cashLive: r.cashLive });
      renderPortfolio(S.summary); renderPositions(S.positions); renderHoldingsPF(S.positions, S.summary);
      renderEquity(liveRows(S.equity, S.summary), S.summary.capital0);
      if (Date.now() - (S.benchAt || 0) > 60000) loadBench();   // 코스피 장중 점은 1분마다 갱신
      loadAttrib();
      api("/api/swing/queue").then(renderQueue).catch(function () { /* 다음 회차 */ });
      r.positions.forEach(function (x) {
        var a = prev[x.id];
        if (a == null || x.price == null || x.price === a) return;
        document.querySelectorAll('[data-pxid="' + x.id + '"]').forEach(function (el) { el.classList.add(x.price > a ? "tick-up" : "tick-down"); });
      });
    }).catch(function () { /* 실시간 갱신은 보조 — 실패하면 다음 회차 */ }).then(function () { setTimeout(liveTick, LIVE_MS); });
  }
  function loadDate(date) {
    var enc = encodeURIComponent(date);
    return Promise.all([
      api("/api/swing/runs?date=" + enc).catch(function () { return null; }),
      api("/api/swing/orders?date=" + enc),
      api("/api/swing/signals?date=" + enc).catch(function () { return null; }),
      api("/api/swing/universe?date=" + enc).catch(function () { return null; })
    ]).then(function (r) {
      renderRun(r[0], r[1]);
      renderSignals(r[2]);
      renderUniverse(r[3]);
    });
  }

  // ── 부트 ──
  Promise.all([api("/api/swing/summary"), api("/api/swing/equity"), api("/api/swing/positions"),
    api("/api/swing/runs"), api("/api/swing/trades"), api("/api/swing/config"),
    api("/api/swing/fills").catch(function () { return []; }), api("/api/swing/reflections").catch(function () { return []; })]).then(function (r) {
    S.summary = r[0]; S.equity = r[1]; S.positions = r[2]; S.trades = r[4]; S.config = r[5]; S.fills = r[6] || []; S.reflections = r[7] || [];
    S.heldShort = {};
    S.positions.forEach(function (p) { if (sideOf(p) === "short") S.heldShort[p.code] = 1; else S.held[p.code] = 1; });
    renderHeader(r[0]); pollProgress(); renderPortfolio(r[0]); loadAttrib(true);
    api("/api/swing/queue").then(renderQueue).catch(function () { renderQueue(null); });
    document.querySelectorAll(".hold-n").forEach(function (x) { x.textContent = HOLD_N(); });
    if (S.config && S.config.borrowRate != null) $("cfg-borrow").textContent = +(S.config.borrowRate * 100).toFixed(2);
    if (S.config && S.config.shortFutOnly != null) $("cfg-sfut").textContent = S.config.shortFutOnly ? "주식선물 상장 종목만" : "선물 상장 무관";
    if (S.config && S.config.shortCollateral) $("cfg-scol").textContent = S.config.shortCollateral === "cash_first"
      ? "현금 담보 먼저(그날 Long 진입 몫을 뺀 여유 현금) → 모자라면 주식 대용(보유 Long 평가액 × " + Math.round((S.config.shortSubstRate || 0) * 100) + "%, 요구 담보 = Short 평가액 × " + Math.round((S.config.shortMargin || 0) * 100) + "%)"
      : S.config.shortCollateral === "subst"
      ? "주식 대용 담보(보유 Long 평가액 × " + Math.round((S.config.shortSubstRate || 0) * 100) + "% + 현금, 요구 담보 = Short 평가액 × " + Math.round((S.config.shortMargin || 0) * 100) + "%)"
      : "진입금액 100% 현금 담보";
    if (S.config && S.config.shortMaxGross != null) $("cfg-sgross").textContent = S.config.shortMaxGross > 0 ? "평가액의 " + Math.round(S.config.shortMaxGross * 100) + "%" : "없음";
    renderEquity(liveRows(r[1], r[0]), r[0].capital0); renderPositions(r[2]); renderHoldingsPF(r[2], r[0]); renderReport();
    loadBench();                                             // 코스피 비교선 — 첫 화면을 막지 않게 따로 받아 다시 그린다
    setTimeout(liveTick, LIVE_MS);
    var dates = r[3].slice().reverse(), sel = $("run-date");
    sel.innerHTML = dates.length ? dates.map(function (d) { return "<option>" + d + "</option>"; }).join("") : "<option>—</option>";
    sel.addEventListener("change", function () { loadDate(sel.value); });
    if (dates.length) loadDate(dates[0]);
    else { renderRun(null, {}); renderSignals(null); renderUniverse(null); }
    var t;
    window.addEventListener("resize", function () { clearTimeout(t); t = setTimeout(function () { renderEquity(liveRows(S.equity, S.summary), S.summary.capital0); renderReport(); }, 150); });
  }).catch(function (e) {
    $("run-status").textContent = "API 연결 실패";
    $("run-dot").className = "status-dot warn";
    $("portfolio").innerHTML = '<div class="port-item wide"><span class="port-lbl">오류</span><span class="port-val">' + esc(e.message) + "</span></div>";
  });
})();
