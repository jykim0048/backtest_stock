"""밤사이 미국장 → 다음 날 국내 진입 백테스트(2026-12-07, 사용자 요청 — 0·1단계 사전 검증). 운용 로직 변경 없음.

배경: 종목 판단은 D일 17:05 정산, 체결은 D+1 09:00 부터라 그 사이 미국장(23:30~06:00 KST)이 판단에 들어가지 않는다.
개장 전에 밤사이 미국장을 보고 주문을 조정(시가분 생략·10시 이후·절반·하루 보류)하면 나아지는지 과거 데이터로 본다.

A  신호 검증(일봉, 기본 2년) — peers/dynamic 의 국내 종목 × 미국 peer(접미사 없는 티커)·업종 ETF·시장(QQQ·SPY·SOXX·EWY).
   국내 거래일 t 의 밤사이 신호 = 직전 국내 거래일 p 이후(p ≤ u < t) 끝난 미국 세션들의 누적 수익률(직전 = p 이전 마지막 세션 종가).
   결과 = gap(시가/전일 종가) · oc(종가/시가 — 갭 이후 장중) · hold5(4영업일 뒤 종가/시가). 구간별 평균·중앙값·상승 비율·상관·기울기.
B  우리 주문(intraday/<날짜> orders, 2026-10-19~) — 방향 보정 신호 s = 방향(Long +1·Short −1) × 신호. s < 0 = 역풍.
   주문 손익 = 방향 × (청산가 − 체결 평균) × 수량. 청산가 = 그 포지션 거래(trades)의 수량 가중 청산가, 아직 보유면 lastClose.
   규칙(역풍 s ≤ −임계값인 주문에만): skip(진입 안 함) · half(수량 절반) · no_open(시가 첫 분할을 그날 나머지 체결 평균으로) ·
   after10(10:00 전 체결분을 10:00 이후 체결 평균으로 — 이후 체결이 없으면 틱 VWAP, 틱도 없으면 미체결). 순노출·현금 경쟁 등
   포트폴리오 상호작용은 재현하지 않는다(주문 단위 손익 차이). '하루 보류'는 다음 날 판단이 없어 skip 으로 근사.

사용(Railway): GET /admin/overnight?token=…[&from=2026-10-19&to=&years=2] → 백그라운드,
  결과 /api/swing/sim?key=sim/overnight/<from>_<to>, 진행 /api/swing/sim?key=sim/overnight/progress
"""
import datetime
import math
import statistics
import threading
import time

from swing import config

MARKET = ("QQQ", "SPY", "SOXX", "EWY")
SECTOR_ETF = {"전기·전자": "SOXX", "화학": "XLB", "운송장비·부품": "CARZ", "음식료·담배": "XLP", "기계·장비": "XLI",
              "운송·창고": "IYT", "IT 서비스": "IGV", "제약": "XBI", "의료·정밀기기": "IHI", "금속": "XME", "유통": "XRT",
              "오락·문화": "XLC", "증권": "IAI", "보험": "KIE", "금융": "XLF", "은행": "KBE", "통신": "IYZ", "전기·가스": "XLU",
              "건설": "PKB", "종이·목재": "WOOD", "비금속": "XLB", "섬유·의류": "XLY", "부동산": "XLRE", "일반서비스": "XLI"}
BUCKETS = (-math.inf, -3.0, -1.5, -0.5, 0.5, 1.5, 3.0, math.inf)     # % 경계 — (lo, hi]
THRESHOLDS = (1.0, 2.0, 3.0)                                        # B 역풍 임계값(%)
SIGNALS_A = ("peer", "sector", "QQQ", "SOXX", "EWY")
SIGNALS_B = ("peer", "EWY", "SOXX")
OUTCOMES = ("gap", "oc", "hold5")


# ─────────────────────────── 밤사이 신호 ───────────────────────────
def overnight_ret(closes, us_dates, prev_k, k_day):
    """closes = {미국 날짜: 종가}, us_dates = 정렬된 미국 거래일. 국내 거래일 k_day(직전 국내 거래일 prev_k)의
    밤사이 수익률(%) — prev_k ≤ u < k_day 인 미국 세션 마지막 종가 / prev_k 이전 마지막 세션 종가. 새 세션이 없으면(미국 휴장) None."""
    new = [u for u in us_dates if prev_k <= u < k_day]
    old = [u for u in us_dates if u < prev_k]
    if not new or not old:
        return None
    a, b = closes.get(old[-1]), closes.get(new[-1])
    if not a or not b:
        return None
    return (b / a - 1) * 100


def us_peers(entry):
    """peers/dynamic 항목 → 미국 상장 peer 티커(접미사 없는 심볼)."""
    return [p["ticker"] for p in (entry or {}).get("peers") or []
            if p.get("ticker") and "." not in p["ticker"] and not p["ticker"].startswith("^")]


class Signals:
    """미국 종가표 → (국내 날짜쌍)별 신호. us = {티커: {날짜: 종가}}."""

    def __init__(self, us):
        self.us = us
        self.dates = {t: sorted(v) for t, v in us.items()}
        self._cache = {}

    def ret(self, ticker, prev_k, k_day):
        key = (ticker, prev_k, k_day)
        if key not in self._cache:
            c = self.us.get(ticker)
            self._cache[key] = overnight_ret(c, self.dates[ticker], prev_k, k_day) if c else None
        return self._cache[key]

    def mean(self, tickers, prev_k, k_day):
        xs = [r for r in (self.ret(t, prev_k, k_day) for t in tickers) if r is not None]
        return sum(xs) / len(xs) if xs else None

    def bundle(self, peers, sector, prev_k, k_day):
        out = {"peer": self.mean(peers, prev_k, k_day),
               "sector": self.ret(SECTOR_ETF[sector], prev_k, k_day) if sector in SECTOR_ETF else None}
        for m in MARKET:
            out[m] = self.ret(m, prev_k, k_day)
        return out


# ─────────────────────────── 집계 ───────────────────────────
def _bucket_label(lo, hi):
    if lo == -math.inf:
        return f"≤{hi:g}"
    if hi == math.inf:
        return f">{lo:g}"
    return f"{lo:g}~{hi:g}"


def stats(pairs):
    """pairs = [(x, y)] (%) → {n, corr, slope, buckets[{range, n, xMean, yMean, yMedian, upPct}]}."""
    pairs = [(x, y) for x, y in pairs if x is not None and y is not None]
    out = {"n": len(pairs), "corr": None, "slope": None, "buckets": []}
    if len(pairs) >= 3:
        xs, ys = [p[0] for p in pairs], [p[1] for p in pairs]
        mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
        sxx = sum((x - mx) ** 2 for x in xs)
        syy = sum((y - my) ** 2 for y in ys)
        sxy = sum((x - mx) * (y - my) for x, y in pairs)
        if sxx > 0 and syy > 0:
            out["corr"] = round(sxy / math.sqrt(sxx * syy), 3)
            out["slope"] = round(sxy / sxx, 3)
    for lo, hi in zip(BUCKETS, BUCKETS[1:]):
        b = [(x, y) for x, y in pairs if lo < x <= hi]
        if not b:
            continue
        ys = [y for _, y in b]
        out["buckets"].append({"range": _bucket_label(lo, hi), "n": len(b),
                               "xMean": round(sum(x for x, _ in b) / len(b), 2),
                               "yMean": round(sum(ys) / len(ys), 3), "yMedian": round(statistics.median(ys), 3),
                               "upPct": round(100 * sum(1 for y in ys if y > 0) / len(ys), 1)})
    return out


# ─────────────────────────── A. 신호 검증(일봉) ───────────────────────────
def kr_rows(kr, peers_map, sectors, sig):
    """kr = {code: [(date, o, c)] 정렬}, peers_map = {code: [미국 티커]}, sectors = {code: 업종}
    → [{code, date, gap, oc, hold5, peer, sector, QQQ…}] (%)."""
    rows = []
    for code, bars in kr.items():
        peers = peers_map.get(code) or []
        for i in range(1, len(bars)):
            (pd_, _po, pc), (d, o, c) = bars[i - 1], bars[i]
            if not (pc and o and c):
                continue
            r = {"code": code, "date": d, "gap": (o / pc - 1) * 100, "oc": (c / o - 1) * 100,
                 "hold5": (bars[i + 4][2] / o - 1) * 100 if i + 4 < len(bars) and bars[i + 4][2] else None}
            r.update(sig.bundle(peers, sectors.get(code), pd_, d))
            rows.append(r)
    return rows


def part_a(rows):
    out = {}
    for s in SIGNALS_A:
        out[s] = {y: stats([(r.get(s), r.get(y)) for r in rows]) for y in OUTCOMES}
    # 갭 이후 장중(oc)이 신호와 같은 방향으로 더 가는지 — 갭 크기를 뺀 잔차 대신 '갭 방향과 신호 방향이 같은 날'만 따로
    same = [r for r in rows if r.get("peer") is not None and r["peer"] * r["gap"] > 0]
    out["peerSameDirGap"] = {"oc": stats([(r["peer"], r["oc"]) for r in same])}
    return out


# ─────────────────────────── B. 우리 주문 ───────────────────────────
def _sign(side):
    return -1 if side == "short" else 1


def exit_price(trades, positions, code, side, day):
    """주문일 day 에 산 몫의 청산가 — 같은 종목·방향 거래 중 entryDate ≤ day ≤ exitDate 의 수량 가중 청산가,
    없으면 보유 중 포지션 lastClose(미실현). → (가격, realized) 또는 (None, None)."""
    ts = [t for t in trades if t.get("code") == code and (t.get("side") or "long") == side
          and (t.get("entryDate") or "") <= day <= (t.get("exitDate") or "")]
    q = sum(t.get("qty") or 0 for t in ts)
    if q:
        return sum((t.get("qty") or 0) * (t.get("exitPrice") or 0) for t in ts) / q, True
    for p in positions:
        if p.get("code") == code and (p.get("side") or "long") == side and p.get("lastClose"):
            return float(p["lastClose"]), False
    return None, None


def tick_vwap(ticks, start_hm="10:00", end_hm="15:19"):
    """누적 value/volume 틱 → start~end 구간 VWAP. 계산 불가면 None."""
    xs = sorted((t for t in ticks or [] if t.get("value") and t.get("volume")), key=lambda t: t["ts"])
    a = [t for t in xs if t["ts"][11:16] < start_hm]
    b = [t for t in xs if t["ts"][11:16] <= end_hm]
    if not b:
        return None
    v0, q0 = (a[-1]["value"], a[-1]["volume"]) if a else (0, 0)
    dv, dq = b[-1]["value"] - v0, b[-1]["volume"] - q0
    return dv / dq if dq > 0 else None


def order_pnl(fills, exit_px, sign):
    return sum(sign * (exit_px - f["price"]) * f["qty"] for f in fills)


def rule_fills(rule, fills, ticks=None):
    """규칙 적용 뒤 체결 목록. fills = [{ts, qty, price, mode}]."""
    if rule == "skip":
        return []
    if rule == "half":
        return [dict(f, qty=f["qty"] * 0.5) for f in fills]
    if rule == "no_open":
        rest = [f for f in fills if f.get("mode") != "open"]
        q = sum(f["qty"] for f in rest)
        if not q:
            return []
        avg = sum(f["qty"] * f["price"] for f in rest) / q
        moved = sum(f["qty"] for f in fills if f.get("mode") == "open")
        return rest + ([{"ts": "", "qty": moved, "price": avg, "mode": "moved"}] if moved else [])
    if rule == "after10":
        late = [f for f in fills if f["ts"][11:16] >= "10:00"]
        early = sum(f["qty"] for f in fills if f["ts"][11:16] < "10:00")
        if not early:
            return fills
        q = sum(f["qty"] for f in late)
        avg = sum(f["qty"] * f["price"] for f in late) / q if q else tick_vwap(ticks)
        return late + ([{"ts": "", "qty": early, "price": avg, "mode": "moved"}] if avg else [])
    return fills


RULES = ("skip", "half", "no_open", "after10")


def order_rows(days_docs, trades, positions, peers_map, sectors, sig, kr_day, prev_day, ticks_fn=None):
    """→ 주문별 [{date, code, side, filled, base, s_peer, s_EWY, s_SOXX, gapDir, ocDir, realized, pnl{rule}}]."""
    out = []
    for day, doc in sorted(days_docs.items()):
        p = prev_day(day)
        if not p:
            continue
        for oid, o in ((doc or {}).get("orders") or {}).items():
            code, side = o.get("code"), o.get("side") or "long"
            fills = [f for f in o.get("fills") or [] if f.get("qty") and f.get("price")]
            sg = _sign(side)
            b = sig.bundle(peers_map.get(code) or [], o.get("sector") or sectors.get(code), p, day)
            r = {"date": day, "id": oid, "code": code, "name": o.get("name"), "side": side,
                 "filled": sum(f["qty"] for f in fills), "planned": o.get("planned")}
            for s in SIGNALS_B:
                r["s_" + s] = sg * b[s] if b.get(s) is not None else None
            bar = kr_day(code, day)                       # (전일 종가, 시가, 종가)
            if bar and all(bar):
                r["gapDir"] = sg * (bar[1] / bar[0] - 1) * 100
                r["ocDir"] = sg * (bar[2] / bar[1] - 1) * 100
            if fills:
                px, realized = exit_price(trades, positions, code, side, day)
                if px:
                    r["realized"] = realized
                    r["notional"] = sum(f["qty"] * f["price"] for f in fills)
                    ticks = None
                    if ticks_fn and any(f["ts"][11:16] < "10:00" for f in fills):
                        ticks = ticks_fn(day, code)
                    r["pnl"] = {"base": order_pnl(fills, px, sg)}
                    for rule in RULES:
                        r["pnl"][rule] = order_pnl(rule_fills(rule, fills, ticks), px, sg)
            out.append(r)
    return out


def part_b(rows, capital):
    filled = [r for r in rows if r.get("pnl")]
    out = {"orders": len(rows), "withPnl": len(filled), "capital": capital,
           "basePnl": round(sum(r["pnl"]["base"] for r in filled)), "signals": {}}
    for s in SIGNALS_B:
        k = "s_" + s
        sd = {"orderRetPct": stats([(r.get(k), 100 * r["pnl"]["base"] / r["notional"]) for r in filled if r.get("notional")]),
              "ocDir": stats([(r.get(k), r.get("ocDir")) for r in rows]),
              "gapDir": stats([(r.get(k), r.get("gapDir")) for r in rows]),
              "rules": []}
        for th in THRESHOLDS:
            hit = [r for r in filled if r.get(k) is not None and r[k] <= -th]
            row = {"threshold": th, "orders": len(hit), "basePnl": round(sum(r["pnl"]["base"] for r in hit))}
            for rule in RULES:
                d = sum(r["pnl"][rule] - r["pnl"]["base"] for r in hit)
                row[rule] = {"deltaKrw": round(d), "deltaBp": round(1e4 * d / capital, 1) if capital else None}
            row["examples"] = [{"date": r["date"], "code": r["code"], "name": r["name"], "side": r["side"],
                                "s": round(r[k], 2), "basePnl": round(r["pnl"]["base"])}
                               for r in sorted(hit, key=lambda r: r[k])[:8]]
            sd["rules"].append(row)
        out["signals"][s] = sd
    return out


# ─────────────────────────── 시세 수집(yfinance — Railway) ───────────────────────────
def _yf_frames(tickers, start, end, log=print, chunk=40):
    """yfinance 일괄 → {티커: [(날짜, 시가, 종가)]}. 실패 티커는 빠진다."""
    import yfinance as yf
    out = {}
    tickers = sorted(set(tickers))
    for i in range(0, len(tickers), chunk):
        part = tickers[i:i + chunk]
        try:
            df = yf.download(part, start=start, end=end, progress=False, auto_adjust=False,
                             group_by="ticker", threads=True)
        except Exception as e:
            log(f"[overnight] yfinance {part[0]}… 실패: {str(e)[:80]}")
            continue
        for t in part:
            try:
                cols = getattr(df.columns, "levels", None)
                sub = df[t] if cols is not None and t in df.columns.get_level_values(0) else df
                rows = []
                for idx, r in sub.iterrows():
                    o, c = r.get("Open"), r.get("Close")
                    if o == o and c == c and o and c:       # NaN 제외
                        rows.append((idx.date().isoformat(), float(o), float(c)))
                if rows:
                    out[t] = rows
            except Exception:
                continue
        time.sleep(1)
    return out


def _kr_ticker(code, comp):
    e = comp.get(code) or {}
    return e.get("ticker") or f"{code}.KS"


def _companies():
    import json
    import os
    p = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                     "public", "assets", "krx_companies.json")
    try:
        with open(p, encoding="utf-8") as f:
            return {str(e.get("code")).zfill(6): e for e in json.load(f)}
    except Exception:
        return {}


def run(store, d_from, d_to, years=2, *, fetch=None, progress=None, log=print):
    """fetch(tickers, start, end) → {티커: [(날짜, 시가, 종가)]} (기본 yfinance). → 결과 dict."""
    fetch = fetch or (lambda t, s, e: _yf_frames(t, s, e, log=log))
    prog = progress or (lambda m: None)
    L = store.get("ledger") or {}
    peers_raw = store.get("peers/dynamic") or {}
    peers_map = {c: us_peers(v) for c, v in peers_raw.items()}
    days = sorted(k.split("/")[1] for k in store.keys("intraday/") if k.count("/") == 1)
    days = [d for d in days if d_from <= d <= d_to]
    docs = {d: store.get(f"intraday/{d}") or {} for d in days}
    sectors = {}
    for x in (L.get("trades") or []) + (L.get("positions") or []) + (L.get("orders") or []):
        if x.get("code") and x.get("sector"):
            sectors.setdefault(x["code"], x["sector"])
    for doc in docs.values():
        for o in (doc.get("orders") or {}).values():
            if o.get("code") and o.get("sector"):
                sectors.setdefault(o["code"], o["sector"])
    order_codes = {o.get("code") for doc in docs.values() for o in (doc.get("orders") or {}).values() if o.get("code")}

    end = (datetime.date.fromisoformat(d_to) + datetime.timedelta(days=10)).isoformat()
    start_a = (datetime.date.fromisoformat(d_to) - datetime.timedelta(days=int(365 * years))).isoformat()
    comp = _companies()
    us_t = set(MARKET) | set(SECTOR_ETF.values()) | {t for v in peers_map.values() for t in v}
    prog(f"미국 시세 {len(us_t)}종 수집")
    us_raw = fetch(sorted(us_t), start_a, end)
    us = {t: {d: c for d, _o, c in rows} for t, rows in us_raw.items()}
    sig = Signals(us)
    kr_codes = sorted(set(peers_map) | order_codes)
    tick_of = {c: _kr_ticker(c, comp) for c in kr_codes}
    prog(f"국내 일봉 {len(kr_codes)}종 수집")
    kr_raw = fetch(sorted(tick_of.values()), start_a, end)
    kr = {c: kr_raw[t] for c, t in tick_of.items() if t in kr_raw}

    prog("A 신호 검증")
    rows_a = kr_rows({c: v for c, v in kr.items() if c in peers_map}, peers_map, sectors, sig)
    res_a = part_a(rows_a)

    idx = {c: {d: i for i, (d, _o, _c) in enumerate(v)} for c, v in kr.items()}

    def kr_day(code, day):
        i = idx.get(code, {}).get(day)
        if not i:
            return None
        return kr[code][i - 1][2], kr[code][i][1], kr[code][i][2]

    from swing import tradedays

    def prev_day(day):
        d = datetime.date.fromisoformat(day) - datetime.timedelta(days=1)
        for _ in range(15):
            if tradedays.is_trading_day(d.isoformat()):
                return d.isoformat()
            d -= datetime.timedelta(days=1)
        return None

    prog(f"B 주문 {sum(len(d.get('orders') or {}) for d in docs.values())}건")
    rows_b = order_rows(docs, L.get("trades") or [], L.get("positions") or [], peers_map, sectors, sig,
                        kr_day, prev_day, ticks_fn=lambda d, c: store.get(f"intraday/{d}/ticks/{c}") or [])
    res_b = part_b(rows_b, float(L.get("capital0") or 0))
    cov = {"usTickers": len(us), "usRequested": len(us_t), "krStocks": len(kr), "krRequested": len(kr_codes),
           "peerStocks": sum(1 for v in peers_map.values() if v), "rowsA": len(rows_a), "aFrom": start_a,
           "days": len(days), "missingUs": sorted(us_t - set(us))[:40]}
    return {"from": d_from, "to": d_to, "years": years, "coverage": cov, "A": res_a, "B": res_b,
            "ordersB": [{k: (round(v, 2) if isinstance(v, float) else v) for k, v in r.items() if k != "pnl"}
                        | ({"pnl": {k: round(v) for k, v in r["pnl"].items()}} if r.get("pnl") else {})
                        for r in rows_b],
            "notes": ["B 는 주문 단위 손익 차이(순노출·현금 경쟁 미재현), 하루 보류 = skip 근사",
                      "청산가 = 그 포지션 거래 수량 가중 청산가, 보유 중이면 lastClose(미실현)",
                      "신호 % · s<0 = 역풍(방향 보정)"]}


def start_background(store, d_from, d_to, years=2):
    key = f"sim/overnight/{d_from}_{d_to}"

    def prog(msg):
        store.put("sim/overnight/progress", {"key": key, "msg": msg, "at": datetime.datetime.now().isoformat(timespec="seconds")})

    def go():
        t0 = time.time()
        try:
            prog("시작")
            res = run(store, d_from, d_to, years, progress=prog)
            res["secs"] = round(time.time() - t0, 1)
            store.put(key, res)
            prog(f"완료 {res['secs']}s · A {res['coverage']['rowsA']}행 · B 주문 {res['B']['orders']}건")
        except Exception as e:
            import traceback
            prog(f"실패 {type(e).__name__}: {str(e)[:160]} | {traceback.format_exc()[-300:]}")
    threading.Thread(target=go, daemon=True).start()
    return key
