"""Run from the checkout under test: python tests/excel_perf.py CDN_DIR base|lazy|retry RUNS."""
import asyncio
import gzip
import sys
from io import BytesIO
from openpyxl import Workbook, load_workbook
from pathlib import Path
from statistics import median
from urllib.parse import urlsplit
from playwright.async_api import async_playwright

# Save the five CDN scripts using their URL basenames (hostname for Tailwind).
names = ('vue.global.js', 'supabase-js@2', 'cdn.tailwindcss.com',
         'echarts.min.js', 'xlsx.full.min.js')
cdn = {name: (Path(sys.argv[1]) / name).read_bytes() for name in names}
fixture = BytesIO()
wb = Workbook()
wb.active.append(['日期','工單','機種','SPI','AOI'])
wb.active.append(['2026-01-02','TEST01','M1',98,97])
wb.save(fixture)
mode = sys.argv[2]
assets = {str(p): p.read_bytes() for pattern in ('index.html','js/*.js','css/*.css')
          for p in Path('.').glob(pattern)}
sizes = {k: len(gzip.compress(v, 6)) for k,v in (assets | cdn).items()}


async def run(browser):
    page = await browser.new_page(service_workers='block')
    page.set_default_timeout(6000)
    errors, requests, scripts = [], [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    writes = []
    link = asyncio.Lock()

    async def respond(route):
        url = urlsplit(route.request.url)
        path = url.path.lstrip('/')
        if path.endswith('/dashboard_login'):
            await asyncio.sleep(.1)
            return await route.fulfill(json={'ok':True,'token':'test','user':{'id':1,'username':'test'}})
        if path.endswith('/work_orders') and 'ilike' in url.query:
            return await route.fulfill(json=[dict(id=1,wo_number='TEST01',models=dict(name='M1'))])
        if path.endswith('/daily_fpy') and route.request.method == 'POST':
            writes.append(route.request.post_data_json)
            return await route.fulfill(json=[])
        if path.endswith('/daily_production') and 'inner' in url.query and 'input_quantity' in url.query and 'model_id' in url.query:
            return await route.fulfill(json=[dict(production_date='2026-01-02',input_quantity=100,work_orders=dict(wo_number='TEST01',models=dict(name='M1')),defect_logs=[dict(quantity=3,defect_types=dict(name='NG'),defect_locations=dict(code='A1'))])])
        if route.request.resource_type in ('xhr','fetch'):
            return await route.fulfill(json=[])
        if route.request.resource_type not in ('document','script','stylesheet'):
            return await route.abort()
        key = path if url.hostname == 'local.test' else Path(path).name or url.hostname
        body = assets.get(key, cdn.get(key,b''))
        kind = dict(document='text/html; charset=utf-8', script='application/javascript',
                    stylesheet='text/css')[route.request.resource_type]
        if not body and route.request.resource_type == 'script':
            errors.append(key)
        if key in names[-2:]:
            scripts.append(key)
            if mode == 'retry' and key == names[-1] and scripts.count(key)==1:
                return await route.abort()
        requests.append(sizes.get(key,0))
        await asyncio.sleep(.04)
        async with link:  # shared 5 Mbit/s, gzip size estimate
            await asyncio.sleep(sizes.get(key, 0) / 625000)
        await route.fulfill(body=body,content_type=kind)

    await page.route('**/*', respond)
    await page.goto('https://local.test/index.html', wait_until='commit')
    await page.locator('#login-root button:enabled').wait_for()
    ready = await page.evaluate('performance.now()')
    initial = len(requests), sum(requests)
    await page.locator('[autocomplete=username]').fill('test')
    await page.locator('[type=password]').fill('test')
    await page.evaluate("document.querySelector('form').addEventListener('submit',()=>window.start=performance.now(),true)")
    await page.locator('#login-root button').click()
    await page.locator('#app[data-v-app]').wait_for()
    await page.locator('main .animate-spin').first.wait_for(state='hidden')
    full, elapsed = await page.evaluate('[performance.now(),performance.now()-start]')
    assert scripts.count(names[-1]) == int(mode == 'base'),scripts
    await page.locator('aside').get_by_text('工單管理').click()
    await page.get_by_role('button',name='檔案上傳',exact=True).click()
    button = page.get_by_role('button',name='下載 Excel')
    await button.wait_for()
    assert scripts.count(names[-1]) == int(mode == 'base')
    if mode == 'retry':
        await button.click()
        await page.get_by_text('Excel 套件載入失敗',exact=False).first.wait_for()
    await button.evaluate("el=>el.addEventListener('click',()=>window.t=performance.now(),true)")
    async with page.expect_download() as download:
        await button.click()
    path = await (await download.value).path()
    excel = await page.evaluate('performance.now()-t')
    book = load_workbook(path.open('rb'))
    assert list(book['Raw Data'].values)[1:] == [('2026-01-02','TEST01','M1',100,'NG','A1',3)]
    await page.locator('aside').get_by_text('直通率管理').click()
    await page.locator('input[type=file][accept=".csv,.xlsx,.xls"]').set_input_files(dict(name='test.xlsx',mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer=fixture.getvalue()))
    await page.get_by_text('匯入完成：成功 1 筆',exact=False).first.wait_for()
    assert writes == [dict(wo_id=1,production_date='2026-01-02',spi_rate=98,aoi_rate=97,line='SMT')],writes
    assert scripts.count(names[-1]) == 1 + (mode == 'retry')
    assert not errors,errors
    await page.close()
    return round(ready), *initial, round(elapsed), round(full), round(excel), len(requests), sum(requests)


async def main():
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path='/usr/bin/chromium')
        rows = []
        for _ in range(int(sys.argv[3])):
            rows.append(await run(browser))
            print(rows[-1], flush=True)
        print('median (login ms, requests, gzip B, submit ms, full ms, Excel ms, total requests, gzip B)',list(map(median,zip(*rows))))
        await browser.close()


asyncio.run(main())
