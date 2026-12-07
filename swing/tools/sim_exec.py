"""Live Trader 진입 체결 재현 시험(2026-12-07, 사용자 요청 — RWKV-TS 검토 전 1·2단계). 운용 로직 변경 없음.

1단계 — 개선 여지 측정(실제 기록)
  · 못 산 기회비용: 진입 주문의 미체결 수량을 그날 VWAP 에 샀다고 보고 D 종가·D+1·D+3·D+5 종가까지 방향 보정 손익.
    미체결 사유(리밋 이탈·순노출·VWAP 조건·현금·기타)별로 나눈다.
  · 타이밍 상한(오라클): 저장 틱이 있는 체결 주문에서 진입 구간을 TRANCHES 칸으로 나눠 칸마다 진입가 상한 안 최선가에
    같은 수량을 샀다면 일중 VWAP 대비 몇 bp 였는지 — 지금 체결(실측)과의 차이가 '타이밍으로 더 얻을 수 있는 최대치'.
2단계 — 지표 규칙 재현(15초 틱, 2026-11-03~)
  실행기 진입 규칙을 단순화해 틱 위에서 다시 돌린다: ① 시가 첫 분할 OPEN_PCT(진입가 상한·손절 안쪽일 때)
  ③ 기준가 대비 FORCE_MOVE 불리 → 남은 수량 전량 ② ENTRY_START~END, MIN_OBS 뒤, VWAP 분할끼리 MIN_GAP_MIN 간격,
  Long 은 가격 ≤ min(상한, VWAP)·Short 은 ≥ max(상한, VWAP) 일 때 다음 분할. 순노출·현금 한도는 재현하지 않는다(양쪽 동일 조건).
  변형 = ② VWAP 분할에 지표 조건을 하나 더 건다(시가·전량 규칙은 그대로):
    knife  역방향 5분 모멘텀 ≤ −0.5% 이고 상대 거래량(최근 5분 / 오늘 평균 5분) ≥ 2 → 이번 분할 건너뜀
    rsi    1분봉 RSI(14) ≤ 40(Long)·≥ 60(Short) 일 때만
    deep   VWAP 대비 0.5σ 이상 유리할 때만
    bb     볼린저 %B(20) ≤ 0.2(Long)·≥ 0.8(Short) 일 때만
    combo  knife + deep
  지표가 아직 계산 안 되는 장 초반엔 조건을 통과시킨다. 평가 = 같은 기준가로 체결가 vs 일중 VWAP(bp)·체결률·
  손익(D 종가 평가 / D+5 종가 평가, 못 산 수량 = 0). 남은 수량의 다음 날 이월(비중 채우기)은 재현하지 않는다.

사용(Railway): GET /admin/exec?token=…[&from=2026-11-03&to=] → 백그라운드, 결과 /api/swing/sim?key=sim/exec/<from>_<to>,
  진행 /api/swing/sim?key=sim/exec/progress
"""
import datetime
import statistics
import threading
import time

from swing.intraday.feed import Tick
from swing.vwap import config as C
from swing.vwap.state import VwapState

VARIANTS = ("base", "knife", "rsi", "deep", "bb", "combo")
HORIZONS = (0, 1, 3, 5)                                   # 0 = 체결일 종가


# ─────────────────────────── 지표 ───────────────────────────
def rsi(closes, n=14):
    if len(closes) < n + 1:
        return None
    d = [closes[i] - closes[i - 1] for i in range(len(closes) - n, len(closes))]
    up = sum(x for x in d if x > 0) / n
    dn = -sum(x for x in d if x < 0) / n
    if dn == 0:
        return 100.0 if up > 0 else 50.0
    return 100 - 100 / (1 + up / dn)


def pct_b(closes, n=20):
    if len(closes) < n:
        return None
    w = closes[-n:]
    m = sum(w) / n
    s = statistics.pstdev(w)
    return None if s == 0 else (closes[-1] - (m - 2 * s)) / (4 * s)


class _BarCache:
    """마감 1분봉에서 나오는 값은 봉이 새로 마감될 때만 다시 계산(틱마다 전체 봉 순회 방지)."""

    def __init__(self):
        self.n, self.tail, self.vsum, self.v5 = -1, [], 0.0, 0.0

    def sync(self, bars):
        if len(bars) != self.n:
            self.n = len(bars)
            self.tail = [b["c"] for b in bars[-20:]]
            self.vsum = sum(b["v"] for b in bars)
            self.v5 = sum(b["v"] for b in bars[-5:])
        return self


def features(st, px, cache=None):
    """VwapState(마감 1분봉 + 현재가) → {z, rsi, mom5, mom15, relvol, pb}."""
    c = (cache or _BarCache()).sync(st.bars)
    closes = c.tail + [px]
    n = c.n + 1                                            # 현재가 포함 길이
    first = st.bars
    f = {"z": (px - st.vwap) / st.sigma if st.vwap and st.sigma else None, "rsi": rsi(closes), "pb": pct_b(closes),
         "mom5": px / closes[-6] - 1 if len(closes) >= 6 and closes[-6] else None,
         "mom15": px / first[-15]["c"] - 1 if n >= 16 and first[-15]["c"] else None, "relvol": None}
    if c.n >= 10 and c.vsum:
        f["relvol"] = c.v5 / (c.vsum / c.n * 5)
    return f


def gate(variant, f, long_):
    """VWAP 분할 추가 조건 — True 면 체결 허용."""
    if variant == "base":
        return True
    d = 1 if long_ else -1

    def knife():
        return not (f["mom5"] is not None and f["relvol"] is not None and d * f["mom5"] <= -0.005 and f["relvol"] >= 2)

    def deep():
        return f["z"] is None or d * f["z"] <= -0.5
    if variant == "knife":
        return knife()
    if variant == "deep":
        return deep()
    if variant == "combo":
        return knife() and deep()
    if variant == "rsi":
        return f["rsi"] is None or (f["rsi"] <= 40 if long_ else f["rsi"] >= 60)
    if variant == "bb":
        return f["pb"] is None or (f["pb"] <= 0.2 if long_ else f["pb"] >= 0.8)
    return True


# ─────────────────────────── 틱 스트림(지표 미리 계산) ───────────────────────────
def stream(ticks):
    """틱 → [(Tick, vwap, n_obs, features)] 시간순. 지표는 변형끼리 공유."""
    st = VwapState("x")
    cache = _BarCache()
    out = []
    for d in sorted(ticks or [], key=lambda x: x["ts"]):
        t = Tick.from_dict(dict(d, code="x"))
        if not t.price or t.volume is None:
            continue
        st.update(t)
        out.append((t, st.vwap, st.n_obs, features(st, t.price, cache) if st.vwap else None))
    return out


def _mins(a, b):
    return (datetime.datetime.fromisoformat(b) - datetime.datetime.fromisoformat(a)).total_seconds() / 60


def plan(qty):
    q0 = int(qty * C.OPEN_PCT)
    rest = qty - q0
    n = max(1, min(C.TRANCHES, rest))
    return [q0] + [rest // n + (1 if i < rest % n else 0) for i in range(n)]


def simulate(strm, order, variant, date):
    """단순화한 실행기 진입 규칙 → fills [(ts, qty, price, mode)]."""
    long_ = order["side"] != "short"
    cap, stop, qty = order.get("cap"), order.get("stop"), int(order.get("planned") or 0)
    if not strm or qty <= 0:
        return []
    p = plan(qty)
    fills, nxt, ref = [], 0, None
    t0, t1 = C.at(date, "ENTRY_START"), C.at(date, "ENTRY_END")

    def in_cap(px):
        return cap is None or (px <= cap if long_ else px >= cap)

    def inside(px):
        return stop is None or (px > stop if long_ else px < stop)
    last_vw = None
    for t, vwap, n_obs, f in strm:
        remain = qty - sum(x[1] for x in fills)
        if remain <= 0:
            break
        if nxt == 0:
            if t.open is None or not t.volume:
                continue
            ref, nxt = t.open, 1
            if inside(t.open) and in_cap(t.open) and p[0] > 0:
                fills.append((t.ts, p[0], t.open, "open"))
            elif len(p) > 1:
                p[1] += p[0]
            continue
        px = t.price
        away = 1 if long_ else -1
        if ref and away * (px / ref - 1) >= C.FORCE_MOVE and inside(px) and in_cap(px):
            fills.append((t.ts, remain, px, "force"))
            break
        hm = t.ts[11:16]
        if not (t0 <= hm < t1) or n_obs < C.MIN_OBS or vwap is None or nxt >= len(p):
            continue
        if last_vw and _mins(last_vw, t.ts) < C.MIN_GAP_MIN:
            continue
        ok = (px <= vwap if long_ else px >= vwap) and in_cap(px)
        if not ok or (f and not gate(variant, f, long_)):
            continue
        q = min(p[nxt], remain)
        nxt += 1
        if q > 0:
            fills.append((t.ts, q, px, "vwap"))
            last_vw = t.ts
    return fills


# ─────────────────────────── 1단계: 기회비용·오라클 ───────────────────────────
def why_kind(o):
    w = o.get("why") or ""
    if o.get("netWait") or "순노출" in w:
        return "순노출"
    if "상한" in w or "리밋" in w:
        return "리밋 이탈"
    if "현금" in w:
        return "현금"
    if not o.get("fills"):
        return "VWAP 조건 미충족"
    return "기타(부분 체결)"


def oracle_bp(strm, order, date):
    """진입 구간을 TRANCHES 칸으로 나눠 칸마다 진입가 상한 안 최선가 평균 → 일중 VWAP 대비 bp(+ = 유리). 계산 불가 None."""
    long_ = order["side"] != "short"
    cap = order.get("cap")
    t0, t1 = C.at(date, "ENTRY_START"), C.at(date, "ENTRY_END")
    xs = [t for t, *_ in strm if t0 <= t.ts[11:16] < t1 and (cap is None or (t.price <= cap if long_ else t.price >= cap))]
    if not xs or not strm[-1][1]:
        return None
    dv = strm[-1][1]
    n = C.TRANCHES
    a, b = datetime.datetime.fromisoformat(xs[0].ts), datetime.datetime.fromisoformat(xs[-1].ts)
    span = max((b - a).total_seconds(), 1)
    slots = {}
    for t in xs:
        k = min(n - 1, int((datetime.datetime.fromisoformat(t.ts) - a).total_seconds() / span * n))
        cur = slots.get(k)
        slots[k] = t.price if cur is None else (min(cur, t.price) if long_ else max(cur, t.price))
    avg = sum(slots.values()) / len(slots)
    return (dv / avg - 1) * 1e4 if long_ else (avg / dv - 1) * 1e4


def _bp(fills, dvwap, long_):
    q = sum(f[1] for f in fills)
    if not q or not dvwap:
        return None
    avg = sum(f[1] * f[2] for f in fills) / q
    return (dvwap / avg - 1) * 1e4 if long_ else (avg / dvwap - 1) * 1e4


def _wmean(pairs):
    pairs = [(v, w) for v, w in pairs if v is not None and w]
    s = sum(w for _, w in pairs)
    return round(sum(v * w for v, w in pairs) / s, 1) if s else None


# ─────────────────────────── 실행 ───────────────────────────
def run(store, d_from, d_to, *, closes_fn=None, progress=None, log=print):
    """closes_fn(codes, start, end) → {code: {date: 종가}} (기본 yfinance). → 결과 dict."""
    prog = progress or (lambda m: None)
    days = sorted(k.split("/")[1] for k in store.keys("intraday/") if k.count("/") == 1)
    days = [d for d in days if d_from <= d <= d_to]
    docs = {d: store.get(f"intraday/{d}") or {} for d in days}
    orders = [(d, oid, o) for d, doc in docs.items() for oid, o in (doc.get("orders") or {}).items()
              if o.get("code") and o.get("planned")]
    codes = sorted({o["code"] for _, _, o in orders})
    if closes_fn is None:
        from swing.tools import sim_overnight as SO
        comp = SO._companies()

        def closes_fn(cs, s, e):
            tk = {c: SO._kr_ticker(c, comp) for c in cs}
            raw = SO._yf_frames(sorted(tk.values()), s, e, log=log)
            return {c: {d: cl for d, _o, cl in raw.get(t, [])} for c, t in tk.items()}
    end = (datetime.date.fromisoformat(d_to) + datetime.timedelta(days=12)).isoformat()
    prog(f"일봉 종가 {len(codes)}종")
    closes = closes_fn(codes, d_from, end) if codes else {}

    def fwd(code, day, h):
        ds = sorted(x for x in (closes.get(code) or {}) if x >= day)
        if h >= len(ds) or (ds and ds[0] != day):
            return None
        return closes[code][ds[h]]

    # 1단계 — 기회비용
    miss = {}
    rows1 = []
    for d, oid, o in orders:
        long_ = o.get("side") != "short"
        sg = 1 if long_ else -1
        filled = sum(f.get("qty") or 0 for f in o.get("fills") or [])
        u = int(o["planned"]) - filled
        dv = ((docs[d].get("vwap") or {}).get(o["code"]) or {}).get("vwap")
        if u <= 0 or not dv:
            continue
        k = why_kind(o)
        r = {"date": d, "code": o["code"], "name": o.get("name"), "side": o.get("side"), "unfilled": u,
             "notional": round(u * dv), "kind": k}
        for h in HORIZONS:
            c = fwd(o["code"], d, h)
            r[f"pnl{h}"] = round(sg * (c - dv) * u) if c else None
        rows1.append(r)
        m = miss.setdefault(k, {"orders": 0, "notional": 0, **{f"pnl{h}": 0 for h in HORIZONS}, **{f"n{h}": 0 for h in HORIZONS}})
        m["orders"] += 1
        m["notional"] += r["notional"]
        for h in HORIZONS:
            if r[f"pnl{h}"] is not None:
                m[f"pnl{h}"] += r[f"pnl{h}"]
                m[f"n{h}"] += 1

    # 2단계 — 틱 재현
    res = {v: {"orders": 0, "filledQty": 0, "plannedQty": 0, "bp": [], "pnl0": 0, "pnl5": 0, "n5": 0} for v in VARIANTS}
    actual = {"bp": [], "oracle": []}
    n_tick = 0
    per = []
    for i, (d, oid, o) in enumerate(orders):
        ticks = store.get(f"intraday/{d}/ticks/{o['code']}") or []
        if len(ticks) < 50:
            continue
        n_tick += 1
        if n_tick % 25 == 0:
            prog(f"틱 재현 {n_tick} (주문 {i + 1}/{len(orders)})")
        strm = stream(ticks)
        if not strm or not strm[-1][1]:
            continue
        long_ = o.get("side") != "short"
        sg = 1 if long_ else -1
        dv = strm[-1][1]
        close0 = strm[-1][0].price
        c5 = fwd(o["code"], d, 5)
        af = [(f["ts"], f["qty"], f["price"], f.get("mode")) for f in o.get("fills") or [] if f.get("qty")]
        ab = _bp(af, dv, long_)
        if ab is not None:
            actual["bp"].append((ab, sum(f[1] * f[2] for f in af)))
            ob = oracle_bp(strm, o, d)
            actual["oracle"].append((ob, sum(f[1] * f[2] for f in af)))
        row = {"date": d, "code": o["code"], "name": o.get("name"), "side": o.get("side"), "planned": o["planned"]}
        for v in VARIANTS:
            fl = simulate(strm, o, v, d)
            q = sum(f[1] for f in fl)
            x = res[v]
            x["orders"] += 1
            x["plannedQty"] += int(o["planned"])
            x["filledQty"] += q
            b = _bp(fl, dv, long_)
            if b is not None:
                x["bp"].append((b, sum(f[1] * f[2] for f in fl)))
            p0 = sum(sg * (close0 - f[2]) * f[1] for f in fl)
            x["pnl0"] += p0
            if c5:
                x["pnl5"] += sum(sg * (c5 - f[2]) * f[1] for f in fl)
                x["n5"] += 1
            row[v] = {"fill": round(q / int(o["planned"]), 3), "bp": round(b, 1) if b is not None else None, "pnl0": round(p0)}
        per.append(row)

    base = res["base"]
    variants = {}
    for v in VARIANTS:
        x = res[v]
        variants[v] = {"orders": x["orders"], "fillRate": round(x["filledQty"] / x["plannedQty"], 3) if x["plannedQty"] else None,
                       "bpVsVwap": _wmean(x["bp"]), "pnlClose": round(x["pnl0"]), "pnlD5": round(x["pnl5"]),
                       "dPnlClose": round(x["pnl0"] - base["pnl0"]), "dPnlD5": round(x["pnl5"] - base["pnl5"])}
    return {"from": d_from, "to": d_to, "days": len(days), "orders": len(orders), "tickOrders": n_tick,
            "stage1": {"missed": miss, "rows": sorted(rows1, key=lambda r: -(r["notional"]))[:60],
                       "actualBp": _wmean(actual["bp"]), "oracleBp": _wmean(actual["oracle"]),
                       "nOracle": sum(1 for v, _ in actual["oracle"] if v is not None)},
            "stage2": {"variants": variants, "orders": per[:400]},
            "notes": ["bp + = 일중 VWAP 보다 유리, 금액 가중", "기회비용 = 미체결 수량을 그날 VWAP 에 샀다고 보고 D·D+1·D+3·D+5 종가 평가",
                      "재현은 순노출·현금 한도·다음 날 이월 미반영, 시가·5% 전량 규칙은 모든 변형 공통",
                      "pnlClose = 체결일 종가 평가, pnlD5 = 5영업일 뒤 종가 평가(못 산 수량 0)"]}


def start_background(store, d_from, d_to):
    key = f"sim/exec/{d_from}_{d_to}"

    def prog(msg):
        store.put("sim/exec/progress", {"key": key, "msg": msg, "at": datetime.datetime.now().isoformat(timespec="seconds")})

    def go():
        t0 = time.time()
        try:
            prog("시작")
            res = run(store, d_from, d_to, progress=prog)
            res["secs"] = round(time.time() - t0, 1)
            store.put(key, res)
            prog(f"완료 {res['secs']}s · 주문 {res['orders']} · 틱 재현 {res['tickOrders']}")
        except Exception as e:
            import traceback
            prog(f"실패 {type(e).__name__}: {str(e)[:160]} | {traceback.format_exc()[-300:]}")
    threading.Thread(target=go, daemon=True).start()
    return key
