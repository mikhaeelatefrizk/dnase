#!/usr/bin/env bash
# Run every case in cases.json with the native command-line tools, laid out exactly as
# hosted/engine-runner.js lays them out in the browser, so that outputs can be compared byte for byte:
#   - inputs are copied to /in/<name> and made read-only (the folder too);
#   - the working directory is /out, which starts with links <name> -> /in/<name> and nothing else;
#   - standard input is empty (/dev/null), standard output and error go to files;
#   - the program is started by its bare name (argv[0] = samtools, not a path).
# Every regular file left in /out (links are skipped) is kept as an output.
#
# Usage: tests/engines/run-native.sh RESULTS
# Writes RESULTS/native/<case>/{exit_code,stdout,stderr,files/} and RESULTS/native/versions.txt.
# Needs bash, python3 (only to read cases.json), the tools on PATH, and directories /in and /out
# owned by the current user (CI: sudo install -d -o "$USER" /in /out). It deletes what is inside
# /in and /out before every case, so it refuses to start unless both are empty or were left by an
# earlier run of this script (marked with a .dnase-engines file).
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
results=${1:?usage: run-native.sh RESULTS}
mkdir -p "$results/native"
results=$(cd "$results" && pwd)
IN=/in
OUT=/out
export LC_ALL=C.UTF-8 TZ=UTC

for dir in "$IN" "$OUT"; do
  if [[ ! -d $dir || ! -O $dir ]]; then
    echo "run-native: $dir must be a directory owned by $(id -un)" >&2
    exit 2
  fi
  chmod u+w "$dir"
  if [[ -n $(find "$dir" -mindepth 1 -maxdepth 1 -print -quit) && ! -e "$dir/.dnase-engines" ]]; then
    echo "run-native: $dir is not empty; refusing to delete its contents" >&2
    exit 2
  fi
done

clean() {
  chmod -R u+w "$IN" "$OUT"
  find "$IN" "$OUT" -mindepth 1 -delete
}

# One record per case, fields separated by NUL:
#   id, program, number of args, args..., number of inputs, (source path, name)...
plan() {
  python3 - "$here/cases.json" "$here/fixtures" "$results/native" <<'PY'
import json, os, sys
cases = json.load(open(sys.argv[1], encoding='utf-8'))['cases']
fixtures, native = sys.argv[2], sys.argv[3]
out = sys.stdout.buffer
for case in cases:
    fields = [case['id'], case['program'], str(len(case['args']))] + case['args']
    inputs = case.get('inputs', [])
    fields.append(str(len(inputs)))
    for item in inputs:
        if isinstance(item, str):
            fields += [os.path.join(fixtures, item), item]
        elif item.get('stdout'):
            fields += [os.path.join(native, item['from'], 'stdout'), item['name']]
        else:
            fields += [os.path.join(native, item['from'], 'files', item['file']), item.get('name', item['file'])]
    for field in fields:
        out.write(field.encode('utf-8') + b'\0')
PY
}

count=0
while IFS= read -r -d '' id; do
  IFS= read -r -d '' program
  IFS= read -r -d '' nargs
  args=()
  for ((i = 0; i < nargs; i++)); do IFS= read -r -d '' arg; args+=("$arg"); done
  IFS= read -r -d '' ninputs
  clean
  for ((i = 0; i < ninputs; i++)); do
    IFS= read -r -d '' source
    IFS= read -r -d '' name
    if [[ ! -f $source ]]; then
      echo "run-native: $id: missing input $source" >&2
      exit 3
    fi
    cp "$source" "$IN/$name"
    chmod a-w "$IN/$name"
    ln -s "$IN/$name" "$OUT/$name"
  done
  chmod a-w "$IN"
  dest="$results/native/$id"
  rm -rf "$dest"
  mkdir -p "$dest/files"
  set +e
  (cd "$OUT" && exec "$program" "${args[@]}") < /dev/null > "$dest/stdout" 2> "$dest/stderr"
  code=$?
  set -e
  echo "$code" > "$dest/exit_code"
  (cd "$OUT" && find . -type f -print0) | while IFS= read -r -d '' file; do
    mkdir -p "$dest/files/$(dirname "$file")"
    cp "$OUT/$file" "$dest/files/$file"
  done
  count=$((count + 1))
  printf 'native    %-38s exit=%s\n' "$id" "$code"
done < <(plan)
clean
: > "$IN/.dnase-engines"
: > "$OUT/.dnase-engines"

{
  for tool in samtools bcftools bgzip tabix htsfile; do printf '%s: %s\n' "$tool" "$("$tool" --version | head -n 1)"; done
  printf 'bedtools: %s\n' "$(bedtools --version)"
  printf 'minimap2: %s\n' "$(minimap2 --version)"
  printf 'seqkit: %s\n' "$(seqkit version)"
  printf 'gffread: %s\n' "$(gffread --version 2>&1)"
} > "$results/native/versions.txt"
cat "$results/native/versions.txt"
echo "run-native: $count cases ran"
