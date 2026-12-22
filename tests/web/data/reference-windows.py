"""Independent GC-window reference for the DNAse sequence tools. Standard library only.

Windows are walked one by one, the plain way: start at letter 0, take up to
`window` letters, and move on by `step` while the window just taken did not
reach the end of the sequence. No window starts past the end. This does not
share any arithmetic with gcWindows() in core/seqtools.js, which counts the
windows with a closed formula and reads sums from prefix tables.

Run:  python reference-windows.py   (writes reference-windows.json)
"""
import json, random

rng = random.Random(2026122001)

def windows(seq, window, step):
    n = len(seq); rows = []; a = 0
    while a < n:
        w = seq[a:a + window]
        g = w.count("G"); c = w.count("C"); acgt = g + c + w.count("A") + w.count("T") + w.count("U")
        rows.append([a + 1, a + len(w), g, c, acgt, (g + c) / acgt if acgt else None, (g - c) / (g + c) if g + c else None])
        if a + window >= n: break
        a += step
    return rows

def uncovered(n, rows):
    seen = [False] * n
    for start, end, *_ in rows:
        for i in range(start - 1, end): seen[i] = True
    return seen.count(False)

cases = []
def add(seq, window, step):
    rows = windows(seq, window, step)
    cases.append({"seq": seq, "window": window, "step": step, "rows": rows, "uncovered": uncovered(len(seq), rows)})

# The reviewer's cases, then every small combination, then random ones.
add("ACGT" * 17, 26, 130)
add("ACGTACGTAC", 4, 10)
add("ACGTACGTAC", 4, 6)
for n in range(1, 13):
    seq = "".join(rng.choice("ACGTN") for _ in range(n))
    for window in range(1, 15):
        for step in range(1, 15):
            add(seq, window, step)
for i in range(1500):
    n = rng.choice([1, 2, 3, 5, 10, 68, 100, 257, 1000]) if i % 3 else rng.randint(1, 400)
    alphabet = rng.choice(["ACGT", "ACGTN", "ACGU", "ACGTRYSWKMBDHVN", "NNNNA", "GC", "AT"])
    seq = "".join(rng.choice(alphabet) for _ in range(n))
    window = rng.choice([1, 2, n, n + 1, max(1, n - 1), rng.randint(1, 2 * n + 2)])
    step = rng.choice([1, window, window + 1, max(1, window - 1), n, n + 1, rng.randint(1, 3 * n + 3), rng.randint(window, 5 * window + 5)])
    add(seq, window, step)

json.dump({"cases": cases}, open("reference-windows.json", "w"))
print("reference-windows written", len(cases), "cases,", sum(1 for c in cases if c["step"] > c["window"]), "with step larger than window")
