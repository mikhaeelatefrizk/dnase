#!/usr/bin/env python3
"""Generate the synthetic test data used by tests/engines (standard library only, deterministic).

    python3 tests/engines/make-fixtures.py [OUTDIR]      default OUTDIR: tests/engines/fixtures

Everything derives from one seeded random generator, so the same files come out on every machine.
The data are realistic in shape but invented:

  ref.fa        four contigs (chr1 5000 bp, chr2 3000 bp, chrM 1200 bp, chrUn 400 bp) with three
                protein-coding genes (one on the minus strand, two with an intron), a 300 bp segmental
                duplication (chr1:4001-4300 = chr2:2201-2500), a homopolymer, a dinucleotide repeat,
                a soft-masked stretch and EcoRI/BamHI sites.
  calls.vcf     VCF 4.2, one diploid sample: SNPs, insertions, deletions, a multi-allelic site, two
                indels written right-shifted (so bcftools norm has work to do), low-quality records.
  reads_1.fq,   2x100 bp read pairs simulated from both haplotypes of that sample (6x per
  reads_2.fq    haplotype), 0.5% substitution errors, plus duplicates, unmapped and half-mapped pairs.
  aln.sam       the true alignment of those pairs against ref.fa (CIGAR with the sample's indels,
                NM/MD/RG tags, MAPQ 0 inside the duplication), in read-name order like aligner output.
  ont.fq        long reads with substitutions and small indels, for minimap2 -x map-ont.
  genes.gff3    GFF3 genes, mRNAs, exons and CDS (with phases), and one non-coding RNA.
  cds.fa        the spliced coding sequences of the three genes.
  proteins.fa   six related protein sequences (for multiple alignment).
  regions.bed   BED6, unsorted, overlapping intervals.  targets.bed: sorted BED4 capture targets.
  genome.txt    contig lengths for bedtools.          broken.bam: not a BAM file (for quickcheck).
"""
import os
import random
import sys

SEED = 20261221
WIDTH = 60
CONTIGS = [('chr1', 5000), ('chr2', 3000), ('chrM', 1200), ('chrUn', 400)]
COMP = str.maketrans('ACGTacgtN', 'TGCAtgcaN')
CODONS = [a + b + c for a in 'ACGT' for b in 'ACGT' for c in 'ACGT']
STOPS = {'TAA', 'TAG', 'TGA'}
SENSE = [c for c in CODONS if c not in STOPS]
AMINO = 'ACDEFGHIKLMNPQRSTVWY'


def revcomp(seq):
    return seq.translate(COMP)[::-1]


def random_dna(rng, n, gc=0.45):
    weights = [(1 - gc) / 2, gc / 2, gc / 2, (1 - gc) / 2]
    return ''.join(rng.choices('ACGT', weights=weights, k=n))


def put(seq, pos1, text):
    """Write text into the list seq at 1-based position pos1."""
    seq[pos1 - 1:pos1 - 1 + len(text)] = list(text)


def build_reference(rng):
    ref = {name: list(random_dna(rng, length)) for name, length in CONTIGS}
    # Segmental duplication: chr2:2201-2500 is an exact copy of chr1:4001-4300.
    ref['chr2'][2200:2500] = ref['chr1'][4000:4300]
    # Homopolymer (deletion site) and dinucleotide repeat (insertion site).
    put(ref['chr1'], 2001, 'C' + 'A' * 7 + 'G')
    put(ref['chr2'], 1601, 'T' + 'AC' * 5 + 'G')
    # Restriction sites.
    for contig, pos, site in [('chr1', 300, 'GAATTC'), ('chr1', 2600, 'GAATTC'), ('chr2', 2000, 'GGATCC'),
                              ('chrM', 500, 'GAATTC'), ('chr1', 4800, 'GGATCC')]:
        put(ref[contig], pos, site)
    return ref


def orf(rng, codons):
    body = ''.join(rng.choice(SENSE) for _ in range(codons - 2))
    return 'ATG' + body + rng.choice(sorted(STOPS))


def add_gene(rng, ref, contig, strand, exons, cds_start, cds_codons):
    """exons: [(start, end)] 1-based on the plus strand, in transcript order for '+', reverse for '-'.
    Writes splice sites and a coding sequence; returns the CDS pieces as (start, end) and the CDS."""
    cds = orf(rng, cds_codons)
    # Lay the CDS over the exons in transcript order, beginning at cds_start (transcript coordinate).
    pieces, remaining, offset = [], cds, 0
    tx = exons if strand == '+' else exons  # already in transcript order
    for start, end in tx:
        length = end - start + 1
        lo, hi = max(offset, cds_start), min(offset + length, cds_start + len(cds))
        if lo < hi and remaining:
            take = hi - lo
            part, remaining = remaining[:take], remaining[take:]
            if strand == '+':
                g0 = start + (lo - offset)
                put(ref[contig], g0, part)
                pieces.append((g0, g0 + take - 1))
            else:
                g1 = end - (lo - offset)
                put(ref[contig], g1 - take + 1, revcomp(part))
                pieces.append((g1 - take + 1, g1))
        offset += length
    assert not remaining, 'CDS longer than the exons'
    # Canonical GT...AG introns between consecutive exons (on the transcript strand).
    for (s1, e1), (s2, e2) in zip(tx, tx[1:]):
        if strand == '+':
            put(ref[contig], e1 + 1, 'GT')
            put(ref[contig], s2 - 2, 'AG')
        else:
            put(ref[contig], s1 - 2, 'AC')   # GT on the minus strand
            put(ref[contig], e2 + 1, 'CT')   # AG on the minus strand
    return pieces, cds


def soft_mask(ref):
    for i in range(1800, 1860):
        ref['chr2'][i] = ref['chr2'][i].lower()


# Variants: (contig, pos, ref, alts, genotype, representation) with pos/ref/alts left-aligned as
# applied to the haplotypes. 'shift' gives a right-shifted (pos, ref, alt) written to the VCF instead.
def plan_variants(rng, ref):
    def base(contig, pos):
        return ''.join(ref[contig][pos - 1:pos]).upper()

    def other(b):
        return rng.choice([x for x in 'ACGT' if x != b])

    snps = [('chr1', 150, '0/1'), ('chr1', 420, '1/1'), ('chr1', 866, '0/1'), ('chr1', 1250, '1/1'),
            ('chr1', 2500, '0/1'), ('chr1', 3300, '0/1'), ('chr1', 4600, '1/1'), ('chr2', 300, '0/1'),
            ('chr2', 850, '1/1'), ('chr2', 2700, '0/1'), ('chrM', 200, '1/1'), ('chrM', 900, '0/1')]
    variants = []
    for contig, pos, gt in snps:
        b = base(contig, pos)
        variants.append({'contig': contig, 'pos': pos, 'ref': b, 'alts': [other(b)], 'gt': gt})
    b = base('chr1', 3800)
    alt1 = other(b)
    alt2 = rng.choice([x for x in 'ACGT' if x not in (b, alt1)])
    variants.append({'contig': 'chr1', 'pos': 3800, 'ref': b, 'alts': [alt1, alt2], 'gt': '1/2'})
    # Deletion of one A from the 7-A homopolymer at chr1:2002-2008; written right-shifted.
    variants.append({'contig': 'chr1', 'pos': 2001, 'ref': 'CA', 'alts': ['C'], 'gt': '1/1',
                     'shift': (2007, 'AA', 'A')})
    seg = ''.join(ref['chr1'][2749:2755]).upper()
    variants.append({'contig': 'chr1', 'pos': 2750, 'ref': seg, 'alts': [seg[0]], 'gt': '0/1'})
    b = base('chr1', 3150)
    variants.append({'contig': 'chr1', 'pos': 3150, 'ref': b, 'alts': [b + 'T'], 'gt': '1/1'})
    # Insertion of AC into the (AC)5 repeat at chr2:1602-1611; written right-shifted.
    variants.append({'contig': 'chr2', 'pos': 1601, 'ref': 'T', 'alts': ['TAC'], 'gt': '0/1',
                     'shift': (1611, 'C', 'CAC')})
    b = base('chr2', 2850)
    variants.append({'contig': 'chr2', 'pos': 2850, 'ref': b, 'alts': [b + 'GGA'], 'gt': '0/1'})
    seg = ''.join(ref['chrM'][599:603]).upper()
    variants.append({'contig': 'chrM', 'pos': 600, 'ref': seg, 'alts': [seg[0]], 'gt': '1/1'})
    order = {name: i for i, (name, _) in enumerate(CONTIGS)}
    variants.sort(key=lambda v: (order[v['contig']], v['pos']))
    for v in variants:
        assert ''.join(ref[v['contig']][v['pos'] - 1:v['pos'] - 1 + len(v['ref'])]).upper() == v['ref']
        v['qual'] = rng.randint(12, 99)
        v['dp'] = rng.randint(6, 40)
        v['gq'] = rng.randint(10, 99)
    # A few fixed values make the filters in cases.json select something.
    by = {(v['contig'], v['pos']): v for v in variants}
    by[('chr2', 2700)]['qual'] = 15
    by[('chr1', 2500)]['dp'] = 7
    by[('chrM', 900)]['qual'] = 18
    return variants


def haplotypes(ref, variants):
    """For each contig and haplotype: the sequence and, per base, its 0-based reference position
    (-1 for inserted bases)."""
    out = {}
    for contig, _ in CONTIGS:
        seq = ref[contig]
        hap_vars = [v for v in variants if v['contig'] == contig]
        for h in (0, 1):
            bases, where, i = [], [], 0
            todo = {v['pos'] - 1: v for v in hap_vars}
            while i < len(seq):
                v = todo.get(i)
                allele = int(v['gt'].split('/')[h]) if v else 0
                if v and allele:
                    alt = v['alts'][allele - 1]
                    r = v['ref']
                    if len(alt) == len(r):
                        for k in range(len(r)):
                            bases.append(alt[k]); where.append(i + k)
                    else:
                        bases.append(alt[0]); where.append(i)
                        for extra in alt[1:]:
                            bases.append(extra); where.append(-1)
                    i += len(r)
                else:
                    bases.append(seq[i]); where.append(i)
                    i += 1
            out[(contig, h)] = (''.join(bases), where)
    return out


def phred(rng, n, errors):
    return ''.join(chr(33 + (rng.randint(8, 18) if k in errors else rng.randint(30, 40))) for k in range(n))


def mutate(rng, seq, rate):
    errors, out = set(), list(seq)
    for k in range(len(out)):
        if rng.random() < rate:
            out[k] = rng.choice([b for b in 'ACGT' if b != out[k].upper()])
            errors.add(k)
    return ''.join(out), errors


def align(ref_seq, read, where):
    """CIGAR, 1-based POS, NM and MD for read (reference orientation) whose bases come from the
    reference positions in where (-1 = inserted)."""
    ops, prev = [], None
    for w in where:
        if w < 0:
            ops.append('I')
        else:
            if prev is not None and w > prev + 1:
                ops.extend('D' * (w - prev - 1))
            ops.append('M')
            prev = w
    # Insertions at either end become soft clips.
    lead = next(k for k, op in enumerate(ops) if op != 'I')
    trail = next(k for k, op in enumerate(reversed(ops)) if op != 'I')
    ops = ['S'] * lead + ops[lead:len(ops) - trail] + ['S'] * trail
    cigar, k = [], 0
    while k < len(ops):
        j = k
        while j < len(ops) and ops[j] == ops[k]:
            j += 1
        cigar.append(f'{j - k}{ops[k]}')
        k = j
    pos = next(w for w in where if w >= 0) + 1
    # NM counts mismatches, inserted and deleted bases; MD spells out the reference at mismatches
    # and deletions (SAM specification, section 1.5).
    nm, md, run, r, q, in_del = 0, '', 0, pos - 1, 0, False
    for op in ops:
        if op == 'S':
            q += 1
        elif op == 'I':
            nm += 1
            q += 1
        elif op == 'D':
            if not in_del:
                md += f'{run}^'
                run, in_del = 0, True
            md += ref_seq[r].upper()
            nm += 1
            r += 1
        else:
            in_del = False
            if read[q].upper() == ref_seq[r].upper():
                run += 1
            else:
                md += f'{run}{ref_seq[r].upper()}'
                run = 0
                nm += 1
            q += 1
            r += 1
    md += str(run)
    span = sum(1 for op in ops if op in 'MD')
    return ''.join(cigar), pos, nm, md, span


def simulate_pairs(rng, ref, haps, duplicates):
    readlen, pairs = 100, []
    for contig, length in CONTIGS:
        if contig == 'chrUn':
            continue
        for h in (0, 1):
            seq, where = haps[(contig, h)]
            n = round(len(seq) * 6 / (2 * readlen))
            for _ in range(n):
                frag = max(220, min(400, int(rng.gauss(300, 30))))
                start = rng.randint(0, len(seq) - frag)
                pairs.append({'contig': contig, 'h': h, 'start': start, 'frag': frag, 'reverse': rng.random() < 0.5})
    rng.shuffle(pairs)
    records, fastq1, fastq2 = [], [], []
    dup_sources = set(rng.sample(range(len(pairs)), duplicates))
    total = len(pairs) + duplicates + 10
    names = [f'r{k + 1:05d}' for k in range(total)]
    name_iter = iter(names)
    for index, pair in enumerate(pairs):
        copies = 2 if index in dup_sources else 1
        seq, where = haps[(pair['contig'], pair['h'])]
        s, e = pair['start'], pair['start'] + pair['frag']
        left = (seq[s:s + readlen], where[s:s + readlen])
        right = (seq[e - readlen:e], where[e - readlen:e])
        left_read, left_err = mutate(rng, left[0], 0.005)
        right_read, right_err = mutate(rng, right[0], 0.005)
        left_q = phred(rng, readlen, left_err)
        right_q = phred(rng, readlen, right_err)
        for copy in range(copies):
            name = next(name_iter)
            records.append(pair_records(name, pair, ref, left_read, left_q, left[1], right_read, right_q,
                                        right[1], duplicate=copy == 1))
            r1, r2 = records[-1][2], records[-1][3]
            fastq1.append(r1); fastq2.append(r2)
    # Read pairs that do not come from the genome, and pairs with one such mate.
    for k in range(10):
        name = next(name_iter)
        a = random_dna(rng, readlen); qa = phred(rng, readlen, set())
        b = random_dna(rng, readlen); qb = phred(rng, readlen, set())
        if k < 6:
            records.append(unmapped_pair(name, a, qa, b, qb))
        else:
            contig = ['chr1', 'chr2', 'chrM', 'chr1'][k - 6]
            seq, where = haps[(contig, 0)]
            start = rng.randint(0, len(seq) - readlen)
            read, err = mutate(rng, seq[start:start + readlen], 0.005)
            records.append(half_mapped(name, contig, ref, read, phred(rng, readlen, err), where[start:start + readlen],
                                       b, qb, reverse=k % 2 == 1))
        fastq1.append(records[-1][2]); fastq2.append(records[-1][3])
    records.sort(key=lambda rec: rec[0])
    order = {r[0]: i for i, r in enumerate(records)}
    fastq1.sort(key=lambda r: order[r[0]])
    fastq2.sort(key=lambda r: order[r[0]])
    return records, fastq1, fastq2


def sam_line(fields):
    return '\t'.join(str(f) for f in fields)


def pair_records(name, pair, ref, left_read, left_q, left_where, right_read, right_q, right_where, duplicate):
    contig = pair['contig']
    ref_seq = ref[contig]
    lc, lp, lnm, lmd, lspan = align(ref_seq, left_read, left_where)
    rc, rp, rnm, rmd, rspan = align(ref_seq, right_read, right_where)
    tlen = (rp + rspan - 1) - lp + 1
    mapq = lambda pos, span: 0 if dup_region(contig, pos, span) else 60
    dup = 1024 if duplicate else 0
    # The left mate is forward on the reference, the right mate reverse.
    left_flag, right_flag = (1 | 2 | 32 | dup), (1 | 2 | 16 | dup)
    if not pair['reverse']:
        left_flag |= 64; right_flag |= 128
        r1 = (name, left_read, left_q); r2 = (name, revcomp(right_read), right_q[::-1])
    else:
        left_flag |= 128; right_flag |= 64
        r1 = (name, revcomp(right_read), right_q[::-1]); r2 = (name, left_read, left_q)
    left = sam_line([name, left_flag, contig, lp, mapq(lp, lspan), lc, '=', rp, tlen, left_read, left_q,
                     f'NM:i:{lnm}', f'MD:Z:{lmd}', 'RG:Z:sample1'])
    right = sam_line([name, right_flag, contig, rp, mapq(rp, rspan), rc, '=', lp, -tlen, right_read, right_q,
                      f'NM:i:{rnm}', f'MD:Z:{rmd}', 'RG:Z:sample1'])
    lines = [left, right] if left_flag & 64 else [right, left]
    return (name, lines, r1, r2)


def unmapped_pair(name, a, qa, b, qb):
    lines = [sam_line([name, 77, '*', 0, 0, '*', '*', 0, 0, a, qa, 'RG:Z:sample1']),
             sam_line([name, 141, '*', 0, 0, '*', '*', 0, 0, b, qb, 'RG:Z:sample1'])]
    return (name, lines, (name, a, qa), (name, b, qb))


def half_mapped(name, contig, ref, read, q, where, other, other_q, reverse):
    cigar, pos, nm, md, span = align(ref[contig], read, where)
    flag1 = 1 | 8 | 64 | (16 if reverse else 0)
    flag2 = 1 | 4 | 128 | (32 if reverse else 0)
    mapq = 0 if dup_region(contig, pos, span) else 60
    lines = [sam_line([name, flag1, contig, pos, mapq, cigar, '=', pos, 0, read, q, f'NM:i:{nm}', f'MD:Z:{md}', 'RG:Z:sample1']),
             sam_line([name, flag2, contig, pos, 0, '*', '=', pos, 0, other, other_q, 'RG:Z:sample1'])]
    r1 = (name, revcomp(read), q[::-1]) if reverse else (name, read, q)
    return (name, lines, r1, (name, other, other_q))


def dup_region(contig, pos, span):
    end = pos + span - 1
    return (contig == 'chr1' and pos >= 4001 and end <= 4300) or (contig == 'chr2' and pos >= 2201 and end <= 2500)


def ont_reads(rng, haps):
    reads = []
    for k in range(14):
        contig = ['chr1', 'chr1', 'chr2', 'chrM'][k % 4]
        h = k % 2
        seq, where = haps[(contig, h)]
        length = rng.randint(900, min(2400, len(seq) - 50))
        start = rng.randint(0, len(seq) - length)
        piece = seq[start:start + length]
        strand = '-' if rng.random() < 0.5 else '+'
        if strand == '-':
            piece = revcomp(piece)
        out = []
        for b in piece:
            x = rng.random()
            if x < 0.03:
                out.append(rng.choice([c for c in 'ACGT' if c != b.upper()]))
            elif x < 0.05:
                out.append(b); out.append(rng.choice('ACGT'))
            elif x < 0.07:
                continue
            else:
                out.append(b)
        read = ''.join(out).upper()
        qual = ''.join(chr(33 + rng.randint(4, 20)) for _ in read)
        r0 = next(w for w in where[start:] if w >= 0) + 1
        r1 = next(w for w in reversed(where[:start + length]) if w >= 0) + 1
        reads.append((f'ont{k + 1:03d} origin={contig}:{r0}-{r1} strand={strand} haplotype={h + 1}', read, qual))
    return reads


def proteins(rng):
    base = 'M' + ''.join(rng.choice(AMINO) for _ in range(179))
    out = [('prot1 ancestor', base)]
    for k in range(2, 7):
        p = list(base)
        for i in range(1, len(p)):
            if rng.random() < 0.12:
                p[i] = rng.choice(AMINO)
        cut = rng.randint(20, 160)
        if k % 2:
            del p[cut:cut + rng.randint(1, 6)]
        else:
            p[cut:cut] = [rng.choice(AMINO) for _ in range(rng.randint(1, 5))]
        out.append((f'prot{k} homolog', ''.join(p)))
    return out


def fasta(records, width=WIDTH):
    lines = []
    for name, seq in records:
        lines.append('>' + name)
        lines.extend(seq[i:i + width] for i in range(0, len(seq), width))
    return '\n'.join(lines) + '\n'


def main():
    outdir = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures')
    os.makedirs(outdir, exist_ok=True)
    rng = random.Random(SEED)
    ref = build_reference(rng)
    genes = []
    pieces, cds = add_gene(rng, ref, 'chr1', '+', [(801, 950), (1151, 1400)], 20, 100)
    genes.append(('gene1', 'ALPHA1', 'chr1', '+', [(801, 950), (1151, 1400)], pieces, cds))
    pieces, cds = add_gene(rng, ref, 'chr2', '-', [(1101, 1300), (801, 900), (501, 620)], 30, 120)
    genes.append(('gene2', 'BETA2', 'chr2', '-', [(1101, 1300), (801, 900), (501, 620)], pieces, cds))
    pieces, cds = add_gene(rng, ref, 'chr1', '+', [(3001, 3600)], 21, 170)
    genes.append(('gene3', 'GAMMA3', 'chr1', '+', [(3001, 3600)], pieces, cds))
    soft_mask(ref)
    variants = plan_variants(rng, ref)
    haps = haplotypes({k: ''.join(v) for k, v in ref.items()}, variants)
    ref_text = {k: ''.join(v) for k, v in ref.items()}
    # Every CDS piece read back from the reference must give the planned coding sequence.
    for gid, name, contig, strand, exons, pieces, cds in genes:
        spliced = ''.join(ref_text[contig][s - 1:e] for s, e in sorted(pieces))
        assert (spliced if strand == '+' else revcomp(spliced)).upper() == cds, gid

    def write(name, text, mode='w'):
        with open(os.path.join(outdir, name), mode, encoding='utf-8', newline='\n') as handle:
            handle.write(text)

    write('ref.fa', fasta([(name, ref_text[name]) for name, _ in CONTIGS]))
    write('genome.txt', ''.join(f'{name}\t{length}\n' for name, length in CONTIGS))

    # VCF
    header = ['##fileformat=VCFv4.2', '##FILTER=<ID=PASS,Description="All filters passed">',
              '##FILTER=<ID=LowQual,Description="QUAL below 20">',
              '##INFO=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
              '##INFO=<ID=AF,Number=A,Type=Float,Description="Allele frequency in the sample">',
              '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
              '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
              '##FORMAT=<ID=GQ,Number=1,Type=Integer,Description="Genotype quality">']
    header += [f'##contig=<ID={name},length={length}>' for name, length in CONTIGS]
    header += ['##reference=ref.fa', '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tsample1']
    rows, rsid = [], 0
    for v in variants:
        pos, r, alts = v['pos'], v['ref'], v['alts']
        if 'shift' in v:
            pos, r, alt = v['shift']
            alts = [alt]
        alleles = v['gt'].split('/')
        af = ','.join('1.00' if alleles.count(str(i + 1)) == 2 else '0.50' for i in range(len(alts)))
        rsid += 1
        ident = f'rsDNASE{rsid}' if rsid % 3 == 0 else '.'
        filt = 'PASS' if v['qual'] >= 20 else 'LowQual'
        rows.append(f"{v['contig']}\t{pos}\t{ident}\t{r}\t{','.join(alts)}\t{v['qual']}\t{filt}\tDP={v['dp']};AF={af}\tGT:DP:GQ\t{v['gt']}:{v['dp']}:{v['gq']}")
    write('calls.vcf', '\n'.join(header + rows) + '\n')

    records, fq1, fq2 = simulate_pairs(rng, ref_text, haps, duplicates=4)
    sam = ['@HD\tVN:1.6\tSO:unsorted\tGO:query']
    sam += [f'@SQ\tSN:{name}\tLN:{length}' for name, length in CONTIGS]
    sam += ['@RG\tID:sample1\tSM:sample1\tLB:lib1\tPL:ILLUMINA',
            '@PG\tID:make-fixtures\tPN:make-fixtures.py\tVN:1\tCL:python3 tests/engines/make-fixtures.py']
    for _, lines, _, _ in records:
        sam.extend(lines)
    write('aln.sam', '\n'.join(sam) + '\n')
    write('reads_1.fq', ''.join(f'@{n} 1:N:0:1\n{s}\n+\n{q}\n' for n, s, q in fq1))
    write('reads_2.fq', ''.join(f'@{n} 2:N:0:1\n{s}\n+\n{q}\n' for n, s, q in fq2))
    write('ont.fq', ''.join(f'@{n}\n{s}\n+\n{q}\n' for n, s, q in ont_reads(rng, haps)))

    # GFF3, with CDS phases counted from the 5' end of the coding sequence.
    gff = ['##gff-version 3'] + [f'##sequence-region {name} 1 {length}' for name, length in CONTIGS]
    for gid, name, contig, strand, exons, pieces, cds in genes:
        lo, hi = min(s for s, _ in exons), max(e for _, e in exons)
        tx = gid.replace('gene', 'tx')
        gff.append(f'{contig}\tdnase\tgene\t{lo}\t{hi}\t.\t{strand}\t.\tID={gid};Name={name};biotype=protein_coding')
        gff.append(f'{contig}\tdnase\tmRNA\t{lo}\t{hi}\t.\t{strand}\t.\tID={tx};Parent={gid};Name={name}-201')
        for k, (s, e) in enumerate(sorted(exons)):
            gff.append(f'{contig}\tdnase\texon\t{s}\t{e}\t.\t{strand}\t.\tID={tx}.exon{k + 1};Parent={tx}')
        done = 0
        for s, e in (pieces if strand == '+' else pieces):
            phase = (3 - done % 3) % 3
            gff.append(f'{contig}\tdnase\tCDS\t{s}\t{e}\t.\t{strand}\t{phase}\tID={tx}.cds;Parent={tx}')
            done += e - s + 1
    gff.append('chrM\tdnase\tncRNA_gene\t101\t400\t.\t+\t.\tID=gene4;Name=DELTA4;biotype=lncRNA')
    gff.append('chrM\tdnase\tlnc_RNA\t101\t400\t.\t+\t.\tID=tx4;Parent=gene4;Name=DELTA4-201')
    gff.append('chrM\tdnase\texon\t101\t400\t.\t+\t.\tID=tx4.exon1;Parent=tx4')
    write('genes.gff3', '\n'.join(gff) + '\n')
    write('cds.fa', fasta([(f'{gid}.cds {name}', cds) for gid, name, _, _, _, _, cds in genes]))
    write('proteins.fa', fasta(proteins(rng)))

    regions = []
    for k in range(14):
        contig, length = CONTIGS[k % 3]
        start = rng.randint(0, length - 400)
        end = start + rng.randint(40, 380)
        regions.append(f'{contig}\t{start}\t{end}\tregion{k + 1:02d}\t{rng.randint(0, 1000)}\t{rng.choice("+-")}')
    regions.append('chr1\t790\t1410\tgene1_locus\t900\t+')
    regions.append('chr1\t850\t1000\tgene1_inner\t500\t+')
    rng.shuffle(regions)
    write('regions.bed', '\n'.join(regions) + '\n')
    targets = [('chr1', 100, 460), ('chr1', 800, 1420), ('chr1', 1990, 2120), ('chr1', 3100, 3350),
               ('chr2', 250, 900), ('chr2', 1580, 1650), ('chr2', 2650, 2900), ('chrM', 150, 950)]
    write('targets.bed', ''.join(f'{c}\t{s}\t{e}\ttarget{k + 1}\n' for k, (c, s, e) in enumerate(targets)))
    write('broken.bam', 'This is not a BAM file.\n')


if __name__ == '__main__':
    main()
