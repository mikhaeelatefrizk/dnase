"""Opt-in: generate a local large unwrapped artificial FASTA, check its last base in Chromium, delete it. No sequence uploads."""
import hashlib, json, os, shutil, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

if __name__ == '__main__':
    size=int(os.environ.get('DNASE_STRESS_BYTES', 64*1024*1024))
    if not 1024 <= size <= 8*1024**3: raise ValueError('Use an input size between 1 KiB and 8 GiB')
    if shutil.disk_usage(tempfile.gettempdir()).free < size+1024**3: raise OSError('Insufficient temporary disk space')
    header=b'>scale\n'; bases=size-len(header); block=b'A'*(1024*1024); h=hashlib.sha256()
    with tempfile.TemporaryDirectory() as tmp:
        path=Path(tmp)/'scale.fa'
        print(f'Generating {size} raw bytes and independently hashing them…',flush=True)
        with open(path,'wb') as f:
            f.write(header);h.update(header);remaining=bases-1
            while remaining:
                raw=block[:min(remaining,len(block))];f.write(raw);h.update(raw);remaining-=len(raw)
            f.write(b'C');h.update(b'C')
        with sync_playwright() as p:
            browser=p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or None)
            page=browser.new_page();page.goto(os.environ.get('DNASE_URL','http://127.0.0.1:3000/'))
            expect(page.locator('#recordLength')).to_have_text('720');page.locator('#fileInput').set_input_files(str(path));start=time.monotonic();last=-1
            while page.locator('#fileLabel').text_content().startswith('atlas.fasta'):
                status=page.locator('#status').inner_text(); percent=page.locator('#progress').evaluate('(p) => p.value'); bucket=int(percent)//10
                if bucket!=last:print(status,flush=True);last=bucket
                if 'Could not open input' in status:raise RuntimeError(status)
                if time.monotonic()-start>2400:raise TimeoutError('40-minute test time budget exceeded')
                page.wait_for_timeout(900)
            seconds=time.monotonic()-start
            expect(page.locator('#recordLength')).to_have_text(f'{bases:,}');expect(page.locator('#canonicalValue')).to_have_text(f'{bases:,}');expect(page.locator('#digest')).to_have_text(h.hexdigest())
            page.locator('#startInput').fill(str(bases));page.locator('#endInput').fill(str(bases));page.locator('#applyIntervalBtn').click();expect(page.locator('#sequence .selected')).to_have_count(1);expect(page.locator('#sequence .selected')).to_have_text('C')
            with page.expect_download() as dl:page.locator('#exportReportBtn').click()
            record=json.loads(Path(dl.value.path()).read_text())['records'][0];assert record['counts']['A']==bases-1 and record['counts']['C']==1 and record['gc']['numerator']==1 and record['gc']['denominator']==bases
            print(json.dumps({'raw_bytes':size,'bases':bases,'unwrapped':True,'sha256':h.hexdigest(),'seconds_observed':round(seconds,1),'last_base_at':bases,'last_base':'C','chromium':browser.version,'counts_and_digest_verified':True}),flush=True);browser.close()
