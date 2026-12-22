"""Independent reference values from Biopython for the DNAse sequence tools."""
import json, random, gzip, io, re
from Bio.Seq import Seq
from Bio.Data import CodonTable
from Bio import SeqIO
random.seed(20261219)
out = {"tables": {}, "cases": [], "motifs": [], "files": {}}
bases = "TCAG"
for code in (1,2,3,4,5,6,9,10,11,12,13,14):
    t = CodonTable.unambiguous_dna_by_id[code]
    s = "".join(t.forward_table.get(a+b+c, "*") for a in bases for b in bases for c in bases)
    out["tables"][str(code)] = {"name": t.names[0], "aa": s}
def rnd(n, alphabet="ACGT"): return "".join(random.choice(alphabet) for _ in range(n))
for i in range(60):
    n = random.choice([0,1,2,3,7,30,299,1000,4001])
    s = rnd(n) if i % 3 else rnd(n, "ACGTNRYKMSWBDHV")
    case = {"seq": s, "rc": str(Seq(s).reverse_complement()), "rna": str(Seq(s).transcribe()), "tr": {}}
    for code in (1,2,4,11):
        for frame in range(3):
            sub = s[frame:]; sub = sub[:len(sub)//3*3]
            case["tr"][f"{code}:{frame}"] = str(Seq(sub).translate(table=code)) if sub else ""
    out["cases"].append(case)
# ORFs on both strands, ATG..stop, standard table: brute force with regex on each frame
def orfs(s, minaa):
    found = []
    n = len(s)
    for strand, text in (("+", s), ("-", str(Seq(s).reverse_complement()))):
        for frame in range(3):
            prot = str(Seq(text[frame:frame+(n-frame)//3*3]).translate(table=1))
            pos = 0
            for piece in prot.split("*")[:-1]:
                m = piece.find("M")
                # literal ATG only: table 1 gives M only for ATG
                if m >= 0 and len(piece) - m >= minaa:
                    a = frame + (pos + m) * 3; b = frame + (pos + len(piece)) * 3 + 3
                    st, en = (a + 1, b) if strand == "+" else (n - b + 1, n - a)
                    found.append([strand, frame + 1, st, en, len(piece) - m, piece[m:]])
                pos += len(piece) + 1
    found.sort(key=lambda r: (-r[4], r[2], r[0]))
    return found
for n in (300, 3000, 20000):
    s = rnd(n)
    out.setdefault("orfs", []).append({"seq": s, "min": 10, "orfs": orfs(s, 10)})
base = {"A":"A","C":"C","G":"G","T":"T","R":"AG","Y":"CT","S":"CG","W":"AT","K":"GT","M":"AC","B":"CGT","D":"AGT","H":"ACT","V":"ACG","N":"ACGT"}
# A sequence letter matches a motif letter when all of its possibilities are allowed by the motif letter.
iupac = {m: "".join(c for c in base if set(base[c]) <= set(base[m])) for m in base}
def count(s, motif):
    rx = "".join("[" + iupac[c] + "]" for c in motif)
    rc = str(Seq(motif).reverse_complement()); rxr = "".join("[" + iupac[c] + "]" for c in rc)
    f = [m.start() + 1 for m in re.finditer("(?=" + rx + ")", s)]
    r = [] if rx == rxr else [m.start() + 1 for m in re.finditer("(?=" + rxr + ")", s)]
    return f, r
big = rnd(50000)
for motif in ("GAATTC","GANTC","GATC","AAGCTT","GGCCNNNNNGGCC","ACG","TTAATTAA","RY","CCWGG"):
    f, r = count(big, motif)
    out["motifs"].append({"motif": motif, "forward": f, "reverse": r})
out["motifSeq"] = big
# files
fa = io.StringIO(); recs = []
for i in range(137):
    n = random.choice([0, 1, 59, 60, 61, 500, 12345]); s = rnd(n, "ACGTacgtN"); recs.append(s)
    fa.write(f">seq{i} description {i}\r\n" if i % 2 else f">seq{i}\n")
    w = random.choice([60, 70, 1000000])
    for j in range(0, len(s), w): fa.write(s[j:j+w] + ("\r\n" if i % 2 else "\n"))
open("sample.fasta", "w", newline="").write(fa.getvalue())
lens = sorted((len(s) for s in recs), reverse=True); total = sum(lens); run = 0
for idx, L in enumerate(lens):
    run += L
    if run >= total / 2: n50, l50 = L, idx + 1; break
allseq = "".join(recs).upper()
def kmers(seqs, k):
    c = {}
    for s in seqs:
        s = s.upper()
        for i in range(len(s) - k + 1):
            w = s[i:i+k]
            if set(w) <= set("ACGT"): c[w] = c.get(w, 0) + 1
    return c
mf, mr = 0, 0
for s in recs:
    f, r = count(s.upper(), "GANTC"); mf += len(f); mr += len(r)
out["files"]["fasta"] = {"records": len(recs), "bases": total, "a": allseq.count("A"), "c": allseq.count("C"), "g": allseq.count("G"),
    "t": allseq.count("T"), "other": allseq.count("N"), "min": lens[-1], "max": lens[0], "n50": n50, "l50": l50,
    "empty": sum(1 for s in recs if not s), "lowercase": sum(1 for ch in "".join(recs) if ch.islower()),
    "kmers3": kmers(recs, 3), "ganTc": mf + mr, "last": f"seq{len(recs)-1} description {len(recs)-1}"}
fq = io.StringIO(); qs = []; fqrecs = []
for i in range(211):
    n = random.choice([1, 36, 75, 151]); s = rnd(n, "ACGTN"); q = [random.randint(0, 41) for _ in range(n)]
    if i == 5: q[0] = 31  # '@' at the start of a quality line
    if i == 6: q[0] = 10  # '+' at the start of a quality line
    qs.append(q); fqrecs.append(s)
    fq.write(f"@read{i}/1\n{s}\n+\n{''.join(chr(x + 33) for x in q)}\n")
open("sample.fastq", "w", newline="").write(fq.getvalue())
gzip.open("sample.fastq.gz", "wb").write(fq.getvalue().encode())
with open("sample.multi.fastq.gz", "wb") as h:  # two gzip members, as bgzip writes
    data = fq.getvalue().encode(); cut = data.index(b"@read100/1")
    h.write(gzip.compress(data[:cut])); h.write(gzip.compress(data[cut:]))
flat = [x for q in qs for x in q]
hist = [0] * 61
for q in qs: hist[int(sum(q) / len(q) + 0.5)] += 1
out["files"]["fastq"] = {"records": len(fqrecs), "bases": len(flat), "q20": sum(x >= 20 for x in flat), "q30": sum(x >= 30 for x in flat),
    "qsum": sum(flat), "minq": min(flat), "maxq": max(flat), "hist": hist,
    "fasta": "".join(f">read{i}/1\n{s}\n" for i, s in enumerate(fqrecs))}
assert [str(r.seq) for r in SeqIO.parse("sample.fastq", "fastq")] == fqrecs
assert [str(r.seq) for r in SeqIO.parse("sample.fasta", "fasta")] == recs

# ---- release 12, round 2: everything below was added after the values above, so those are unchanged.
from Bio.SeqUtils import MeltingTemp as mt, molecular_weight, GC_skew, gc_fraction
from Bio.SeqUtils.ProtParam import ProteinAnalysis
from collections import Counter
# Oligos: molecular weight and nearest-neighbour Tm with Biopython defaults (DNA_NN3, 25 nM + 25 nM, 50 mM Na, saltcorr 5).
out["oligos"] = []
pal = ["GAATTCGAATTC", "ACGTACGT", "GGATCCGGATCC", "AATTAATTAATT", "CCCGGGCCCGGG"]
for i in range(80):
    s = pal[i] if i < len(pal) else rnd(random.randint(8, 60))
    selfcomp = str(Seq(s).reverse_complement()) == s
    out["oligos"].append({"seq": s, "mw": molecular_weight(s, "DNA"), "tm": mt.Tm_NN(s, selfcomp=selfcomp), "selfcomp": selfcomp})
out["weights"] = [{"seq": s, "dna": molecular_weight(s, "DNA"), "rna": molecular_weight(s.replace("T", "U"), "RNA")} for s in (rnd(n) for n in (1, 2, 17, 300, 5000))]
# Sliding-window GC and GC skew.
wseq = rnd(3217, "ACGTN"); out["windowSeq"] = wseq; out["windows"] = []
for window, step in ((100, 100), (250, 250), (64, 16), (5000, 5000), (1, 1)):
    n = len(wseq); starts = [i for i in range(0, n - window + 1, step)] if n >= window else []
    # A last, shorter window is added only when its start is inside the sequence (see reference-windows.py for step > window).
    if not starts: starts.append(0)
    elif starts[-1] + window < n and starts[-1] + step < n: starts.append(starts[-1] + step)
    rows = []
    for a in starts:
        w = wseq[a:a + window]; g = w.count("G"); c = w.count("C"); acgt = sum(w.count(x) for x in "ACGT")
        rows.append([a + 1, a + len(w), gc_fraction(w, "remove") if acgt else None, (g - c) / (g + c) if g + c else None])
    entry = {"window": window, "step": step, "rows": rows}
    if window == step: entry["biopythonSkew"] = GC_skew(wseq, window)
    out["windows"].append(entry)
# Dinucleotides, CpG observed/expected and motif positions in sample.fasta, record by record.
di = Counter(); listed = {}
for motif in ("GANTC", "ACG", "GGCCNNNNNGGCC"):
    hits = []
    for idx, s in enumerate(recs):
        f, r = count(s.upper(), motif)
        hits += sorted([[idx + 1, f"seq{idx}", p, p + len(motif) - 1, "+" if r or str(Seq(motif).reverse_complement()) != motif else "both"] for p in f] +
                       [[idx + 1, f"seq{idx}", p, p + len(motif) - 1, "-"] for p in r], key=lambda h: (h[2], h[4] == "-"))
    listed[motif] = {"total": len(hits), "first": hits[:2000]}
for s in recs:
    u = s.upper()
    for i in range(len(u) - 1):
        if u[i] in "ACGT" and u[i + 1] in "ACGT": di[u[i:i + 2]] += 1
nc, ng = allseq.count("C"), allseq.count("G"); nacgt = sum(allseq.count(x) for x in "ACGT")
out["files"]["fasta"]["dinucleotides"] = dict(di)
out["files"]["fasta"]["cpg"] = di["CG"] * nacgt / (nc * ng)
out["files"]["fasta"]["motifs"] = listed
# Protein FASTA.
aa = "AAAAAAAARRRRRNNNNDDDDDCCQQQQEEEEEEGGGGGGGHHIIIIILLLLLLLLLKKKKKKMMFFFFPPPPPSSSSSSTTTTTWYYYVVVVVVV"
pf = io.StringIO(); precs = []
for i in range(73):
    n = random.choice([0, 1, 12, 80, 333, 2100]); s = rnd(n, aa)
    if i % 5 == 0 and n: s = s[:-1] + "*"
    if i % 7 == 0 and n > 5: s = s[:3] + "XU" + s[5:]
    if i % 4 == 0: s = s.lower()
    precs.append(s); pf.write(f">prot{i} test protein\n")
    for j in range(0, len(s), 60): pf.write(s[j:j + 60] + "\n")
open("sample.protein.fasta", "w", newline="").write(pf.getvalue())
assert [str(r.seq) for r in SeqIO.parse("sample.protein.fasta", "fasta")] == precs
pall = "".join(precs).upper(); pc = Counter(pall)
std = ProteinAnalysis(pall.replace("*", "")).count_amino_acids()
assert all(pc[k] == v for k, v in std.items())
pl = sorted((len(s) for s in precs), reverse=True); prun = 0
for idx, L in enumerate(pl):
    prun += L
    if prun >= sum(pl) / 2: pn50, pl50 = L, idx + 1; break
out["files"]["protein"] = {"records": len(precs), "letters": len(pall), "counts": dict(pc), "min": pl[-1], "max": pl[0], "n50": pn50, "l50": pl50,
    "empty": sum(1 for s in precs if not s), "lowercase": sum(1 for ch in "".join(precs) if ch.islower())}
# A FASTA file that needs repair: byte-order mark, mixed line endings, blank lines, trailing white space, spaces inside sequences.
mrecs = []; messy = b"\xef\xbb\xbf\r\n \n"
for i in range(91):
    n = random.choice([0, 1, 59, 60, 61, 700]); s = rnd(n, "ACGTacgtNn"); ident = f"rec{i}|{'alpha' if i % 3 else 'beta'}.{i % 10}"; desc = f"sample {i}" if i % 2 else ""
    mrecs.append((ident, desc, s))
    eol = [b"\n", b"\r\n", b"\r"][i % 3]
    messy += (">" + ident + (" " + desc if desc else "")).encode() + [b"", b" ", b"\t ", b"  \t"][i % 4] + eol
    w = random.choice([10, 60, 71])
    for j in range(0, len(s), w):
        line = s[j:j + w]
        if i % 5 == 0 and len(line) > 4: line = line[:2] + " " + line[2:]
        messy += line.encode() + [b"", b" ", b"   "][(i + j) % 3] + eol
        if i % 6 == 0: messy += eol
    if i % 9 == 0: messy += b"  " + eol
open("sample.messy.fasta", "wb").write(messy)
# Biopython does not accept the leading blank lines, so they are dropped for this check only.
parsed = list(SeqIO.parse(io.StringIO(messy[3:].decode().replace("\r\n", "\n").replace("\r", "\n").lstrip()), "fasta"))
assert [(r.id, str(r.seq)) for r in parsed] == [(a, c) for a, b, c in mrecs]
def fasta(records, width, upper=False):
    o = []
    for ident, desc, s in records:
        o.append(">" + ident + (" " + desc if desc else ""))
        if upper: s = s.upper()
        o += [s[j:j + width] for j in range(0, len(s), width)] if width else ([s] if s else [])
    return "".join(x + "\n" for x in o)
wanted = [mrecs[i][0] for i in (0, 7, 8, 50, 90)] + ["missing_one", "rec1"]
out["rewrite"] = {
    "records": len(mrecs), "letters": sum(len(s) for a, b, s in mrecs),
    "plain60": fasta(mrecs, 60), "plain0": fasta(mrecs, 0), "upper7": fasta(mrecs, 7, True),
    "ids": wanted, "byId": fasta([r for r in mrecs if r[0] in wanted], 60), "idsFound": 5,
    "contains": "beta.", "byContains": fasta([r for r in mrecs if "beta." in r[0]], 60),
    "min": 59, "max": 61, "byLength": fasta([r for r in mrecs if 59 <= len(r[2]) <= 61], 60),
    "byAll": fasta([r for r in mrecs if "alpha" in r[0] and len(r[2]) >= 60], 80, True), "allContains": "alpha", "allMin": 60,
}
json.dump(out, open("reference.json", "w"))
print("reference written", len(out["cases"]), "cases")
