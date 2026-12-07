"""Live Trader 진입 체결 재현 시험(tools/sim_exec) — 오프라인(합성 틱)."""
import datetime
import tempfile
import unittest

from swing import store
from swing.tools import sim_exec as S

DAY = "2026-12-08"


def ticks(prices, start="09:00:15", vol0=1000, step_vol=100):
    """15초 간격 합성 틱 — 누적 거래량·거래대금, 시가 = 첫 가격."""
    t = datetime.datetime.fromisoformat(f"{DAY}T{start}+09:00")
    out, vol, val = [], 0, 0.0
    for i, p in enumerate(prices):
        dv = vol0 if i == 0 else step_vol
        vol += dv
        val += dv * p
        out.append({"ts": t.isoformat(), "price": p, "volume": vol, "value": val, "open": prices[0],
                    "high": max(prices[:i + 1]), "low": min(prices[:i + 1])})
        t += datetime.timedelta(seconds=15)
    return out


def wave(n=1400, base=10000.0, amp=60.0):
    """천천히 출렁이는 가격(약 6시간) — VWAP 위아래를 오간다."""
    import math
    return [round(base + amp * math.sin(i / 40.0)) for i in range(n)]


class TestIndicators(unittest.TestCase):
    def test_rsi_pctb(self):
        self.assertIsNone(S.rsi([1] * 10))
        self.assertEqual(S.rsi(list(range(1, 20))), 100.0)
        self.assertAlmostEqual(S.pct_b([10] * 19 + [10]) or 0, 0)          # 표준편차 0 → None → 0
        self.assertGreater(S.pct_b(list(range(20))), 0.8)

    def test_gate(self):
        f = {"z": -0.2, "rsi": 35, "pb": 0.1, "mom5": -0.01, "mom15": None, "relvol": 3.0}
        self.assertTrue(S.gate("base", f, True))
        self.assertFalse(S.gate("knife", f, True))                          # 급락 + 거래량 급증 → 건너뜀
        self.assertTrue(S.gate("knife", f, False))                          # Short 에겐 순방향
        self.assertFalse(S.gate("deep", f, True))                           # 0.2σ 만 유리 → 부족
        self.assertTrue(S.gate("rsi", f, True))
        self.assertTrue(S.gate("bb", f, True))
        self.assertFalse(S.gate("rsi", f, False))


class TestSimulate(unittest.TestCase):
    order = {"side": "long", "planned": 610, "cap": 10100.0, "stop": 9000.0}

    def test_plan(self):
        p = S.plan(610)
        self.assertEqual((p[0], sum(p), len(p)), (61, 610, 61))

    def test_base_fills_open_and_vwap_tranches(self):
        st = S.stream(ticks(wave()))
        fl = S.simulate(st, self.order, "base", DAY)
        self.assertEqual(fl[0][3], "open")
        self.assertEqual(fl[0][1], 61)
        vw = [f for f in fl if f[3] == "vwap"]
        self.assertGreater(len(vw), 10)
        gaps = [(datetime.datetime.fromisoformat(b[0]) - datetime.datetime.fromisoformat(a[0])).total_seconds() / 60
                for a, b in zip(vw, vw[1:])]
        self.assertGreaterEqual(min(gaps), 5)                                 # VWAP 분할 간격 5분
        self.assertTrue(all(f[2] <= 10100 for f in fl))

    def test_open_above_cap_skipped_and_force(self):
        px = [10200] + [10150] * 30 + [10700] * 10                           # 시가 상한 너머 → 생략, +5% → 전량(상한 안 아님 → 체결 안 함)
        fl = S.simulate(S.stream(ticks(px)), self.order, "base", DAY)
        self.assertEqual(fl, [])
        o = dict(self.order, cap=11000.0)
        fl = S.simulate(S.stream(ticks([10000] + [10000] * 10 + [10600] * 5)), o, "base", DAY)
        self.assertEqual(fl[-1][3], "force")
        self.assertEqual(sum(f[1] for f in fl), 610)

    def test_gate_reduces_fills(self):
        st = S.stream(ticks(wave()))
        base = sum(f[1] for f in S.simulate(st, self.order, "base", DAY))
        deep = sum(f[1] for f in S.simulate(st, self.order, "deep", DAY))
        self.assertLessEqual(deep, base)

    def test_short_mirror(self):
        o = {"side": "short", "planned": 610, "cap": 9900.0, "stop": 11000.0}
        fl = S.simulate(S.stream(ticks(wave())), o, "base", DAY)
        self.assertTrue(fl and all(f[2] >= 9900 for f in fl))

    def test_oracle_better_than_vwap(self):
        st = S.stream(ticks(wave()))
        self.assertGreater(S.oracle_bp(st, self.order, DAY), 0)


class TestRun(unittest.TestCase):
    def test_end_to_end(self):
        st = store.FileStore(tempfile.mkdtemp())
        tk = ticks(wave())
        st.put(f"intraday/{DAY}/ticks/000010", tk)
        st.put(f"intraday/{DAY}", {
            "vwap": {"000010": {"vwap": tk[-1]["value"] / tk[-1]["volume"]}, "000020": {"vwap": 5000.0}},
            "orders": {"o1": {"code": "000010", "name": "가", "side": "long", "planned": 610, "cap": 10100.0, "stop": 9000.0,
                              "fills": [{"ts": f"{DAY}T09:00:15+09:00", "qty": 61, "price": 10000.0, "mode": "open"}]},
                       "o2": {"code": "000020", "name": "나", "side": "short", "planned": 100, "cap": 5100.0, "stop": 5500.0,
                              "fills": [], "why": "시가가 진입가 상한 너머 — 시가 체결 생략"}}})

        def closes(codes, s, e):
            return {"000010": {DAY: 10050.0, "2026-12-09": 10100.0, "2026-12-10": 10100.0, "2026-12-11": 10100.0,
                               "2026-12-14": 10100.0, "2026-12-15": 10200.0},
                    "000020": {DAY: 4900.0, "2026-12-09": 4800.0, "2026-12-10": 4800.0, "2026-12-11": 4700.0,
                               "2026-12-14": 4700.0, "2026-12-15": 4600.0}}
        res = S.run(st, DAY, DAY, closes_fn=closes, log=lambda *_: None)
        m = res["stage1"]["missed"]
        self.assertEqual(m["리밋 이탈"]["orders"], 1)
        self.assertEqual(m["리밋 이탈"]["pnl5"], 100 * (5000 - 4600))           # Short 미체결 100주 — 놓친 이익
        self.assertEqual(m["기타(부분 체결)"]["orders"], 1)
        self.assertEqual(res["tickOrders"], 1)
        v = res["stage2"]["variants"]
        self.assertEqual(set(v), set(S.VARIANTS))
        self.assertEqual(v["base"]["dPnlClose"], 0)
        self.assertIsNotNone(res["stage1"]["oracleBp"])


if __name__ == "__main__":
    unittest.main()
