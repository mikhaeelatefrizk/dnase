"""Independent calculation oracle for the small, trusted shipped fixture only, not a production FASTA parser."""
from collections import Counter
from hashlib import sha256
from pathlib import Path
from math import isclose
import json

base = Path(__file__).resolve().parents[1] / 'docs' / 'examples'
expected = json.loads((base / 'atlas.expected.json').read_text())
raw = (base / 'atlas.fasta').read_bytes()
assert sha256(raw).hexdigest() == expected['sha256']
records = {}
for line in raw.decode('ascii').splitlines():
    if line.startswith('>'):
        rid = line[1:].split()[0]
        assert rid not in records
        records[rid] = ''
    else:
        records[rid] += line.upper()
assert list(records) == [r['id'] for r in expected['records']]
for ref in expected['records']:
    seq = records[ref['id']]
    freq = Counter(seq)
    canonical = sum(freq[b] for b in 'ACGT')
    assert len(seq) == ref['length'] and canonical == ref['canonical']
    assert len(seq) - canonical == ref['ambiguous']
    assert {b:freq[b] for b in 'ACGTRYSWKMBDHVN'} == ref['counts']
    if canonical:
        assert isclose(ref['gcPercent'], 100 * (freq['G'] + freq['C']) / canonical)
    else:
        assert ref['gcPercent'] is None
assert records['atlas-01'][170:174] == 'NNRY'
print(f'Independent fixture check passed: {len(records)} records and raw SHA-256 {expected["sha256"]}')
