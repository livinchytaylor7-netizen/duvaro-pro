"""DUVARO Lab：策略联赛与开赛提醒日历（calendar.ics）。

这里的策略、赛季、认证规则与 app.js 完全一致；tests/test_lab.py 会用浏览器里的结果核对。
"""
import json
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import model
from common import DATA, ROOT, load, parse_iso

TZ = ZoneInfo("Europe/Dublin")
TEST_FROM = datetime(2026, 11, 30, tzinfo=timezone.utc)
CERT_N, PROV_N = 40, 15
CAL = ROOT / "calendar.ics"
APP_URL = "https://livinchytaylor7-netizen.github.io/duvaro-pro/"

_cache = {}


def matrix(m):
    mk = m["market"]
    key = (mk["lam_h"], mk["lam_a"])
    if key not in _cache:
        _cache[key] = model.score_matrix(*key)
    return _cache[key]


def kt(m):
    return parse_iso(m["kickoff"])


def result(m):
    r = m.get("result") or {}
    return [r["h"], r["a"]] if r.get("h") is not None else None


def p_score(m, t):
    return float(matrix(m)[t[0], t[1]]) if t and t[0] < model.N and t[1] < model.N else 0.0


def fav_p(m):
    p = m["market"]["probs"]
    return max(p["h"], p["a"])


def is_close(m):
    return fav_p(m) < 0.45


def is_conc(m):
    mk = m["market"]
    return mk["top_p"] >= 0.13 or bool(mk.get("total") and mk["total"]["line"] <= 2.5)


def top_except(m, skip):
    g = matrix(m)
    best, bp = None, -1.0
    for i in range(7):
        for j in range(7):
            if [i, j] != list(skip) and g[i, j] > bp:
                bp, best = g[i, j], [i, j]
    return best


def no11(m):
    t = m["market"]["top"]
    return top_except(m, [1, 1]) if list(t) == [1, 1] else list(t)


def best_draw(m):
    g = matrix(m)
    b = 0
    for i in range(1, 5):
        if g[i, i] > g[b, b]:
            b = i
    return [b, b]


def move_line(m):
    o, mk = m.get("open"), m["market"]
    if not o or o.get("lam_h") is None:
        return None
    if abs(mk["lam_h"] - o["lam_h"]) + abs(mk["lam_a"] - o["lam_a"]) < 0.05:
        return None
    g, g0 = matrix(m), model.score_matrix(o["lam_h"], o["lam_a"])
    cells = sorted(((g[i, j], i, j) for i in range(7) for j in range(7)), key=lambda c: -c[0])
    best, bd = None, -1.0
    for p, i, j in cells[:3]:
        d = p - g0[i, j]
        if d > bd:
            bd, best = d, [i, j]
    return best


class Lab:
    def __init__(self, matches, picks, strategies):
        self.matches = [m for m in matches.values() if m.get("market")]
        self.picks = picks or {}
        self.custom = [s for s in (strategies or {}).get("list", []) if s.get("active", True)]

    # ---- 线 ----
    def pick_of(self, m):
        p = self.picks.get(m["id"])
        if not p or p.get("skip") or p.get("h") is None:
            return None
        if p.get("locked_at") and parse_iso(p["locked_at"]) > kt(m):
            return None
        return [p["h"], p["a"]]

    def split_line(self, m):
        return self.pick_of(m) if is_close(m) else list(m["market"]["top"])

    def strats(self):
        out = [
            {"id": "split", "name": "分工线", "pick": self.split_line, "from": None},
            {"id": "move", "name": "变动线", "pick": move_line, "from": None},
            {"id": "conc", "name": "集中盘线", "pick": lambda m: list(m["market"]["top"]) if is_conc(m) else None, "from": None},
            {"id": "mine", "name": "我的线", "pick": self.pick_of, "from": None},
            {"id": "market", "name": "盘口线", "pick": lambda m: list(m["market"]["top"]), "from": None},
        ]
        for s in self.custom:
            out.append({"id": s["id"], "name": s["name"], "pick": self.custom_pick(s), "from": parse_iso(s["created_at"])})
        return out

    def custom_pick(self, spec):
        def cond_val(m, k):
            mk = m["market"]
            if k == "fav":
                return fav_p(m)
            if k == "total":
                return mk["total"]["line"] if mk.get("total") else None
            if k == "topp":
                return mk["top_p"]
            if k == "draw":
                return mk["probs"]["d"]
            if k == "side":
                return "h" if mk["probs"]["h"] >= mk["probs"]["a"] else "a"

        def ok(m, c):
            x = cond_val(m, c["k"])
            if x is None:
                return False
            op, v = c["op"], c["v"]
            return x < v if op == "<" else x >= v if op == ">=" else x <= v if op == "<=" else x == v

        def pick(m):
            if spec.get("league", "all") != "all" and m["league"] != spec["league"]:
                return None
            if not all(ok(m, c) for c in spec.get("conds", [])):
                return None
            k = spec["pick"]
            if k == "top":
                return list(m["market"]["top"])
            if k == "second":
                return top_except(m, m["market"]["top"])
            if k == "mine":
                return self.pick_of(m)
            if k == "draw":
                return best_draw(m)
            if k == "rise":
                return move_line(m)
            if k == "no11":
                return no11(m)
            return None
        return pick

    # ---- 赛季与身份 ----
    @staticmethod
    def season_of(t):
        if t < TEST_FROM:
            return None
        if t < datetime(2026, 12, 1, tzinfo=timezone.utc):
            return "2026-12"
        return t.astimezone(TZ).strftime("%Y-%m")

    @staticmethod
    def prev_season(k):
        y, mo = map(int, k.split("-"))
        mo -= 1
        if not mo:
            mo, y = 12, y - 1
        return f"{y}-{mo:02d}"

    def standings(self, season):
        lst = sorted((m for m in self.matches if result(m) and self.season_of(kt(m)) == season), key=kt)
        rows = []
        for st in self.strats():
            hits = n = 0
            exp = 0.0
            for m in lst:
                if st["from"] and kt(m) < st["from"]:
                    continue
                t = st["pick"](m)
                if not t:
                    continue
                n += 1
                exp += p_score(m, t)
                hits += list(t) == result(m)
            rows.append({"id": st["id"], "name": st["name"], "n": n, "hits": hits, "exp": exp, "pts": hits - exp})
        return sorted(rows, key=lambda r: (-r["pts"], -r["n"]))

    def _season_exists(self, k):
        return self.season_of(datetime.strptime(k + "-15T12:00", "%Y-%m-%dT%H:%M").replace(tzinfo=timezone.utc)) is not None

    def status(self, season):
        out = {st["id"]: "obs" for st in self.strats()}
        prev = self.prev_season(season)
        if self._season_exists(prev):
            P = self.standings(prev)
            for i, r in enumerate(P):
                if i < 2 and r["n"] >= CERT_N:
                    out[r["id"]] = "cert"
            pp = self.prev_season(prev)
            P2 = self.standings(pp) if self._season_exists(pp) else None
            if P2 and P and P2[-1]["id"] == P[-1]["id"]:
                out[P[-1]["id"]] = "out"
            for i, r in enumerate(self.standings(season)):
                if i < 2 and out[r["id"]] == "obs" and r["n"] >= CERT_N and not any(x["id"] == r["id"] and x["n"] for x in P):
                    out[r["id"]] = "prov"
        else:
            for i, r in enumerate(self.standings(season)):
                if i < 2 and r["n"] >= PROV_N:
                    out[r["id"]] = "prov"
        return out

    def cert_strats(self, now):
        season = self.season_of(now) or "2026-12"
        stat = self.status(season)
        c = [st for st in self.strats() if stat.get(st["id"]) in ("cert", "prov")]
        if c:
            return c, False
        return [st for st in self.strats() if st["id"] in ("split", "move", "conc")], True

    def selections(self, now, before=timedelta(hours=36), after=timedelta(0)):
        """与今日单相同的选法。返回 [(match, [(strategy, score 或 None 表示由你选)])]。"""
        C, _ = self.cert_strats(now)
        out = []
        for m in sorted(self.matches, key=kt):
            if result(m) or not (now - after < kt(m) < now + before):
                continue
            locked = m["id"] in self.picks
            sel = []
            for st in C:
                if st["id"] == "split" and is_close(m) and not self.pick_of(m):
                    if not locked:
                        sel.append((st, None))
                    continue
                t = st["pick"](m)
                if t:
                    sel.append((st, t))
            if sel:
                out.append((m, sel))
        return out


def _esc(s):
    return s.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def _fold(line):
    b = line.encode("utf-8")
    if len(b) <= 74:
        return line
    parts, cur = [], b""
    for ch in line:
        e = ch.encode("utf-8")
        if len(cur) + len(e) > 73:
            parts.append(cur.decode("utf-8"))
            cur = b""
        cur += e
    parts.append(cur.decode("utf-8"))
    return "\r\n ".join(parts)


def calendar(lab, now):
    stamp = now.strftime("%Y%m%dT%H%M%SZ")
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//DUVARO Lab//CN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
             "X-WR-CALNAME:DUVARO 今日单", "X-WR-TIMEZONE:Europe/Dublin", "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
             "X-PUBLISHED-TTL:PT1H"]
    for m, sel in lab.selections(now, before=timedelta(hours=48), after=timedelta(hours=24)):
        locked = m["id"] in lab.picks
        names = "、".join(st["name"] for st, _ in sel)
        desc = []
        for st, t in sel:
            if t is None:
                desc.append(f"{st['name']}：接近比赛，由你选比分")
            elif locked:
                desc.append(f"{st['name']}：{t[0]}-{t[1]}")
            else:
                desc.append(f"{st['name']}：已选中")
        if not locked:
            desc.append("先在 app 里锁定或跳过你的比分，再看策略比分")
        desc.append(APP_URL)
        start = kt(m)
        lines += [
            "BEGIN:VEVENT",
            f"UID:{m['id']}@duvaro-lab",
            f"DTSTAMP:{stamp}",
            f"DTSTART:{start.strftime('%Y%m%dT%H%M%SZ')}",
            f"DTEND:{(start + timedelta(hours=2)).strftime('%Y%m%dT%H%M%SZ')}",
            _fold("SUMMARY:" + _esc(f"{m['home']} v {m['away']} · {names}")),
            _fold("DESCRIPTION:" + _esc("\n".join(desc))),
            f"URL:{APP_URL}",
            "BEGIN:VALARM", "ACTION:DISPLAY", _fold("DESCRIPTION:" + _esc(f"2 小时后开赛：{m['home']} v {m['away']}")),
            "TRIGGER:-PT2H", "END:VALARM",
            "END:VEVENT",
        ]
    lines.append("END:VCALENDAR")
    return "\r\n".join(lines) + "\r\n"


def run(db, now):
    picks = load(DATA / "picks.json", {})
    strategies = load(DATA / "strategies.json", {"list": []})
    lab = Lab(db["matches"], picks, strategies)
    text = calendar(lab, now)
    CAL.write_text(text, encoding="utf-8")
    return text.count("BEGIN:VEVENT")
