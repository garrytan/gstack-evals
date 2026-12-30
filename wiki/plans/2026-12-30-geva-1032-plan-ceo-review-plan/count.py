"""The count. Input: one row per session, {"case","kind","version","right"}. Exact one-sided sign test over cases.
python3 count.py rows.json"""
import json, sys
from math import comb

def sign_test(wins, losses):
    """chance of at least this many wins if every case that differs were a coin flip"""
    n = wins + losses
    return sum(comb(n, k) for k in range(wins, n + 1)) / 2 ** n if n else 1.0

def compare(rows, first, second, kind):
    by = {(r["case"], r["version"]): r["right"] for r in rows if r["kind"] == kind}
    cases = sorted({c for c, _ in by if (c, first) in by and (c, second) in by})
    wins = sum(by[c, first] and not by[c, second] for c in cases)
    losses = sum(by[c, second] and not by[c, first] for c in cases)
    return dict(cases=len(cases), first=sum(by[c, first] for c in cases), second=sum(by[c, second] for c in cases),
                wins=wins, losses=losses, p=sign_test(wins, losses))

def verdict(rows):
    main = compare(rows, "page", "plain", "reverted")
    healthy = compare(rows, "page", "plain", "healthy")
    held_up = healthy["second"] - healthy["first"] >= 2
    win = main["p"] < 0.05 and not held_up
    return dict(main=main, healthy=healthy, page_against_sentence=compare(rows, "page", "sentence", "reverted"),
                holds_up_healthy_plans=held_up, verdict="the page is better than plain" if win else "can't tell")

if __name__ == "__main__":
    assert round(sign_test(9, 1), 4) == 0.0107 and sign_test(5, 0) == 0.03125 and sign_test(0, 0) == 1.0
    if len(sys.argv) > 1:
        print(json.dumps(verdict(json.load(open(sys.argv[1]))), indent=1))
