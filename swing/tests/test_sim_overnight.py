"""밤사이 미국장 백테스트(tools/sim_overnight) — 오프라인(가짜 시세 주입)."""
import tempfile
import unittest

from swing import store
from swing.tools import sim_overnight as S


def F(ts, qty, price, mode="vwap"):
    return {"ts": f"2026-12-07T{ts}:00+09:00", "qty": qty, "price": price, "mode": mode}


class TestOvernightRet(unittest.TestCase):
    US = ["2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07"]
    C = {"2026-12-02": 100.0, "2026-12-03": 100.0, "2026-12-04": 110.0, "2026-12-07": 99.0}

    def test_monday_uses_friday_session(self):
        # 국내 12/7(월, 직전 12/4 금) → 12/4 미국 세션(금 밤) 종가 / 12/3 종가
        self.assertAlmostEqual(S.overnight_ret(self.C, self.US, "2026-12-04", "2026-12-07"), 10.0)

    def test_same_day_us_session_excluded(self):
        # 국내 12/8 → 12/7 미국 세션만(12/8 미국 세션은 국내 장 뒤)
        self.assertAlmostEqual(S.overnight_ret(self.C, self.US, "2026-12-07", "2026-12-08"), -10.0)

    def test_us_holiday_is_none(self):
        us = ["2026-11-25", "2026-11-27"]                       # 11/26 추수감사절 휴장
        self.assertIsNone(S.overnight_ret({"2026-11-25": 1, "2026-11-27": 1}, us, "2026-11-26", "2026-11-27"))

    def test_korean_holiday_compounds(self):
        # 국내 직전 거래일 12/2 → 12/4: 12/2·12/3 미국 세션 누적(12/1 종가 대비)
        us = ["2026-12-01", "2026-12-02", "2026-12-03"]
        c = {"2026-12-01": 100.0, "2026-12-02": 105.0, "2026-12-03": 110.0}
        self.assertAlmostEqual(S.overnight_ret(c, us, "2026-12-02", "2026-12-04"), 10.0)

    def test_us_peers(self):
        e = {"peers": [{"ticker": "MU"}, {"ticker": "6479.T"}, {"ticker": "^SOX"}, {"ticker": "NVDA"}]}
        self.assertEqual(S.us_peers(e), ["MU", "NVDA"])


class TestStats(unittest.TestCase):
    def test_buckets_and_corr(self):
        pairs = [(-4, -2), (-2, -1), (0, 0), (2, 1), (4, 2), (None, 1)]
        r = S.stats(pairs)
        self.assertEqual(r["n"], 5)
        self.assertEqual(r["corr"], 1.0)
        self.assertEqual(r["slope"], 0.5)
        self.assertEqual([b["range"] for b in r["buckets"]], ["≤-3", "-3~-1.5", "-0.5~0.5", "1.5~3", ">3"])
        self.assertEqual(r["buckets"][0]["upPct"], 0.0)


class TestRules(unittest.TestCase):
    fills = [F("09:00", 10, 100.0, "open"), F("09:30", 10, 104.0), F("10:30", 10, 98.0)]

    def test_skip_half(self):
        self.assertEqual(S.rule_fills("skip", self.fills), [])
        self.assertEqual(sum(f["qty"] for f in S.rule_fills("half", self.fills)), 15)

    def test_no_open_moves_to_rest_avg(self):
        r = S.rule_fills("no_open", self.fills)
        self.assertEqual(sum(f["qty"] for f in r), 30)
        self.assertAlmostEqual(r[-1]["price"], 101.0)             # (104+98)/2

    def test_after10_uses_late_fills_then_ticks(self):
        r = S.rule_fills("after10", self.fills)
        self.assertEqual([(f["qty"], f["price"]) for f in r], [(10, 98.0), (20, 98.0)])
        early = self.fills[:2]
        ticks = [{"ts": "2026-12-07T09:59:45+09:00", "price": 100, "value": 1000, "volume": 10},
                 {"ts": "2026-12-07T15:10:00+09:00", "price": 97, "value": 1970, "volume": 20}]
        r = S.rule_fills("after10", early, ticks)
        self.assertEqual([(f["qty"], f["price"]) for f in r], [(20, 97.0)])   # (1970−1000)/(20−10)
        self.assertEqual(S.rule_fills("after10", early, []), [])            # 틱도 없으면 미체결

    def test_exit_price(self):
        trades = [{"code": "A", "side": "long", "entryDate": "2026-12-07", "exitDate": "2026-12-09", "qty": 10, "exitPrice": 110},
                  {"code": "A", "side": "long", "entryDate": "2026-12-07", "exitDate": "2026-12-10", "qty": 30, "exitPrice": 90},
                  {"code": "A", "side": "short", "entryDate": "2026-12-07", "exitDate": "2026-12-10", "qty": 30, "exitPrice": 1}]
        self.assertEqual(S.exit_price(trades, [], "A", "long", "2026-12-07"), (95.0, True))
        self.assertEqual(S.exit_price([], [{"code": "A", "side": "long", "lastClose": 120}], "A", "long", "2026-12-07"), (120.0, False))
        self.assertEqual(S.exit_price([], [], "A", "long", "2026-12-07"), (None, None))


class TestRun(unittest.TestCase):
    def test_end_to_end(self):
        st = store.FileStore(tempfile.mkdtemp())
        st.put("peers/dynamic", {"000010": {"peers": [{"ticker": "MU"}, {"ticker": "6479.T"}]}})
        st.put("ledger", {"capital0": 1_000_000, "positions": [],
                          "trades": [{"code": "000010", "side": "long", "entryDate": "2026-12-08", "exitDate": "2026-12-09",
                                      "qty": 20, "exitPrice": 95.0, "sector": "전기·전자"}]})
        st.put("intraday/2026-12-08", {"orders": {"o1": {"code": "000010", "name": "가", "side": "long", "planned": 20,
                                                         "fills": [{"ts": "2026-12-08T09:00:15+09:00", "qty": 10, "price": 100.0, "mode": "open"},
                                                                   {"ts": "2026-12-08T10:30:00+09:00", "qty": 10, "price": 96.0, "mode": "vwap"}]}}})
        us_days = ["2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08"]

        def fetch(tickers, start, end):
            out = {}
            for t in tickers:
                if t.endswith(".KS"):
                    out[t] = [("2026-12-04", 100, 100), ("2026-12-07", 101, 102), ("2026-12-08", 98, 96), ("2026-12-09", 96, 95)]
                elif t == "MU":
                    out[t] = [(d, 1, c) for d, c in zip(us_days, (100, 100, 95, 95))]   # 12/7 세션 −5% → 국내 12/8 역풍
                elif t in ("QQQ", "EWY", "SOXX", "SPY"):
                    out[t] = [(d, 1, 100) for d in us_days]
            return out
        res = S.run(st, "2026-12-01", "2026-12-08", years=0.05, fetch=fetch, log=lambda *_: None)
        o = res["ordersB"][0]
        self.assertAlmostEqual(o["s_peer"], -5.0)
        self.assertEqual(o["pnl"]["base"], round(10 * (95 - 100) + 10 * (95 - 96)))   # −60
        self.assertEqual(o["pnl"]["skip"], 0)
        rule3 = next(r for r in res["B"]["signals"]["peer"]["rules"] if r["threshold"] == 3.0)
        self.assertEqual(rule3["orders"], 1)
        self.assertEqual(rule3["skip"]["deltaKrw"], 60)
        self.assertEqual(rule3["after10"]["deltaKrw"], round(-20 * 1 - (-60)))     # 20주 × 96 → −20
        self.assertGreater(res["coverage"]["rowsA"], 0)
        self.assertIn("gap", res["A"]["peer"])


if __name__ == "__main__":
    unittest.main()
