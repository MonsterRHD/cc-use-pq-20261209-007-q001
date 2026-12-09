import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { start } from '../app.js';
import { monitor, startBrowser, viewport, network } from './profiling.js';
import { compile } from './compile.js';

// 用真实 Chromium 比较两条部分退货路径：
// A. 先退掉破坏组合的一件，再退保留件；
// B. 先退掉未参加优惠的无关商品，再退组合两件。
// 两路径在同一小票上的实际款项、恢复优惠与对账必须一致且可核对。

async function firstRefund(page, ready, unit, tag, reference, note) {
  await page.getByRole('combobox',{ name:'单件' }).selectOption(unit);
  await page.getByRole('textbox',{ name:'申请说明' }).fill(note);
  await page.getByRole('button',{ name:'登记售后' }).click();
  await ready('case');
  await page.getByRole('textbox',{ name:'保管签' }).fill(tag);
  await page.getByRole('textbox',{ name:'验收说明' }).fill('附件问题验收');
  await page.getByRole('button',{ name:'登记验收' }).click();
  await page.getByText('已验待结',{ exact:true }).waitFor();
  await page.getByRole('textbox',{ name:'结算号' }).fill(reference);
  await page.getByRole('textbox',{ name:'结算说明' }).fill('按组合调整后实际退款');
  await page.getByRole('button',{ name:'确认结算' }).click();
  await page.getByRole('link',{ name:reference,exact:true }).waitFor();
  await ready('case');
}

async function refundFlow(page, ready, unit, tag, reference, note) {
  await page.getByRole('link',{ name:'返回柜台',exact:true }).first().click();
  await ready('queue');
  await page.getByRole('link',{ name:'T-212',exact:true }).click();
  await ready('sale');
  await firstRefund(page, ready, unit, tag, reference, note);
}

async function scenario(browser, directory, name, order) {
  const database = join(directory, name + '.json');
  const assets = join(directory,'assets');
  const { origin, server } = await start({ port:0,database,assets,
    clock:() => new Date('2026-12-09T04:00:00Z') });
  const probe = await monitor(browser);
  const { page, ready, stats } = probe;
  const marks = {};
  try {
    await page.goto(origin+'/');
    await ready('queue');
    marks.queue = await stats();
    await page.getByRole('link',{ name:'T-212',exact:true }).click();
    await ready('sale');
    marks.sale = await stats();
    for (const [index, step] of order.entries()) {
      if (index > 0) await refundFlow(page, ready, step.unit, step.tag, step.ref, step.note);
      else await firstRefund(page, ready, step.unit, step.tag, step.ref, step.note);
    }
    await page.getByRole('link',{ name:'对账',exact:true }).click();
    await ready('closeout');
    marks.closeout = await stats();
    const result = await page.evaluate(async () => {
      const get = async path => (await fetch(path)).json();
      const [receipt, recon, queue] = await Promise.all([
        get('/api/sale/T-212'), get('/api/closeout'), get('/api/queue'),
      ]);
      const payments = await get('/api/payments?sale=T-212');
      return { receipt, recon, queue, payments };
    });
    return { marks, result };
  } finally {
    await probe.context.close();
    await new Promise(done => server.close(done));
  }
}

const budget = 15 * 1024;
const directory = await mkdtemp(join(tmpdir(),'junior-combo-'));
let browser;
try {
  const assets = join(directory,'assets');
  await compile(assets);
  browser = await startBrowser();
  const breakCombo = [
    { unit:'L1:1', tag:'TAG-A1', ref:'PAY-A1', note:'附件问题，先退组合第一件' },
    { unit:'L2:1', tag:'TAG-A2', ref:'PAY-A2', note:'再退保留的组合件' },
    { unit:'L3:1', tag:'TAG-A3', ref:'PAY-A3', note:'退未参加优惠的第三件' },
  ];
  const unrelatedFirst = [
    { unit:'L3:1', tag:'TAG-B1', ref:'PAY-B1', note:'先退未参加优惠的无关件' },
    { unit:'L1:1', tag:'TAG-B2', ref:'PAY-B2', note:'再退破坏组合的一件' },
    { unit:'L2:1', tag:'TAG-B3', ref:'PAY-B3', note:'最后退保留的组合件' },
  ];
  const pathA = await scenario(browser, directory, 'break', breakCombo);
  const pathB = await scenario(browser, directory, 'unrelated', unrelatedFirst);

  const summarize = run => {
    const byUnit = Object.fromEntries(run.result.payments.map(row =>
      [row.unit, { value:row.value, restored:row.restored, status:row.offerStatus, offer:row.offer }]));
    return {
      refunded: run.result.recon.totals.refunded,
      restored: run.result.recon.totals.restored,
      byUnit,
      payments: run.result.payments.map(row => row.value),
    };
  };
  const a = summarize(pathA);
  const b = summarize(pathB);

  // 款项守恒：三笔实际退款合计等于原小票整单实付 25000，不多不少。
  assert.equal(a.refunded, 25000);
  assert.equal(b.refunded, 25000);
  // 恢复优惠只发生在组合被破坏的那一笔，金额 1500，且不计入退款款项。
  assert.equal(a.restored, 1500);
  assert.equal(b.restored, 1500);
  // 破坏组合的一件：实付 8500，扣减保留件分摊立减 1500，实退 7000。
  assert.deepEqual(a.byUnit['L1:1'], { value:7000, restored:1500, status:'breaks', offer:'O-1' });
  // 第二笔按原价 10000 退，此时不再产生优惠调整。
  assert.deepEqual(a.byUnit['L2:1'], { value:10000, restored:0, status:'broken', offer:'O-1' });
  // 无关件无论先后都按自己实付 8000 全额退，不携带任何组合调整。
  assert.equal(a.byUnit['L3:1'].value, 8000);
  assert.equal(a.byUnit['L3:1'].offer, null);
  assert.equal(b.byUnit['L3:1'].value, 8000);
  assert.equal(b.byUnit['L3:1'].restored, 0);
  // 路径 B 中破坏组合的一笔与路径 A 口径完全一致。
  assert.deepEqual(b.byUnit['L1:1'], { value:7000, restored:1500, status:'breaks', offer:'O-1' });
  assert.deepEqual(b.byUnit['L2:1'], { value:10000, restored:0, status:'broken', offer:'O-1' });
  // 两条路径逐件位的款项与优惠调整完全等价，只是顺序不同。
  assert.deepEqual(b.byUnit, a.byUnit);
  // 总览口径与对账一致，恢复优惠独立于累计退款。
  assert.equal(pathA.result.queue.refunded, 25000);
  assert.equal(pathA.result.queue.restored, 1500);
  assert.equal(pathA.result.receipt.offers[0].broken, true);
  // 冷缓存默认入口：查到普通小票且可选件位时，累计脚本传输不超过 15 KiB。
  for (const run of [pathA, pathB]) {
    assert.ok(run.marks.queue.bytes <= budget, '入口传输 ' + run.marks.queue.bytes);
    assert.ok(run.marks.sale.bytes <= budget, '小票页传输 ' + run.marks.sale.bytes);
    assert.ok(Object.values(run.marks).every(phase => !phase.overflow && phase.bytes > 0));
  }
  const canonical = summary => JSON.stringify(Object.fromEntries(
    Object.entries(summary.byUnit).sort(([x],[y]) => x.localeCompare(y))));
  console.log(JSON.stringify({
    browser: browser.version(), viewport, network,
    budget, bytes:{ breakQueue:pathA.marks.queue.bytes, breakSale:pathA.marks.sale.bytes,
      unrelatedQueue:pathB.marks.queue.bytes, unrelatedSale:pathB.marks.sale.bytes,
      closeout:pathA.marks.closeout.bytes },
    pathA: a, pathB: b, equivalent: canonical(a) === canonical(b),
  }, null, 2));
} finally {
  if (browser) await browser.close();
  await rm(directory, { recursive:true, force:true });
}
