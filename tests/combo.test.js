import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, open, receive, settle } from './helpers.js';
import { purchaseOf, saleUnits, addSale } from '../ledger/sales.js';
import { refundPlan, receiptPlans, offerState } from '../ledger/offers.js';
import { exportCloseout } from '../service/reconciliation.js';

const plan = (desk, sale, unitId) => {
  const receipt = desk.sale(sale);
  return receipt.units.find(row => row.id === unitId).plan;
};

function refund(desk, unit, request, tag, reference, options = {}) {
  const claim = open(desk, request, { sale:'T-212', unit, reason:'attachment', ...options });
  const checked = receive(desk, claim, tag);
  return settle(desk, checked, reference);
}

test('组合小票分摊原价、实付与立减，未参加件位不受影响', t => {
  const { desk } = setup(t);
  const receipt = purchaseOf(desk.ledger.read(data => data), 'T-212');
  const units = saleUnits(receipt);
  assert.deepEqual(units.map(row => [row.id, row.paid, row.gross, row.discount, row.offer]), [
    ['L1:1', 8500, 10000, 1500, 'O-1'],
    ['L2:1', 8500, 10000, 1500, 'O-1'],
    ['L3:1', 8000, 8000, 0, null],
  ]);
  assert.equal(receipt.offers[0].discount, 3000);
  assert.equal(desk.sale('T-212').total, 25000);
  assert.deepEqual(plan(desk, 'T-212', 'L3:1'),
    { offer:null, status:'plain', refund:8000, restored:0, keptDiscount:0, paidShare:8000, grossShare:8000 });
});

test('退掉破坏组合的一件：实际退款扣减保留件优惠，优惠恢复单独记录', t => {
  const { desk } = setup(t);
  const before = plan(desk, 'T-212', 'L1:1');
  assert.equal(before.status, 'breaks');
  assert.equal(before.refund, 7000);
  assert.equal(before.restored, 1500);
  const first = refund(desk, 'L1:1', 'OPEN-1', 'TAG-1', 'PAY-C1');
  assert.equal(first.settlement.value, 7000);
  assert.equal(first.settlement.restored, 1500);
  assert.equal(first.settlement.offerStatus, 'breaks');
  // 原实付 25000：退 7000 后，保留商品按原价计 10000 + 8000 = 18000，账平。
  const offer = desk.sale('T-212').offers[0];
  assert.equal(offer.broken, true);
  assert.equal(offer.active, false);
  // 第二件此时按原价退，不再产生优惠调整。
  const secondPlan = plan(desk, 'T-212', 'L2:1');
  assert.equal(secondPlan.status, 'broken');
  assert.equal(secondPlan.refund, 10000);
  const second = refund(desk, 'L2:1', 'OPEN-2', 'TAG-2', 'PAY-C2');
  assert.equal(second.settlement.value, 10000);
  assert.equal(second.settlement.restored, 0);
  // 两次退款合计恰好等于原实付中组合两件的实付 17000，不多不少。
  const recon = desk.closeout(null, null);
  assert.equal(recon.totals.refunded, 17000);
  assert.equal(recon.totals.restored, 1500);
  const byClaim = Object.fromEntries(recon.payments.map(row => [row.claim, [row.value, row.restored]]));
  assert.deepEqual(byClaim[first.claim.id], [7000, 1500]);
  assert.deepEqual(byClaim[second.claim.id], [10000, 0]);
});

test('再退保留件时以第一笔实际退款为准，两次合计不超也不短于原实付', t => {
  const { desk } = setup(t);
  refund(desk, 'L2:1', 'OPEN-1', 'TAG-1', 'PAY-C1');
  const first = desk.lookupPayment('PAY-C1');
  assert.equal(first.value, 7000);
  refund(desk, 'L1:1', 'OPEN-2', 'TAG-2', 'PAY-C2');
  const payments = desk.payments('T-212');
  const moneyBack = payments.reduce((sum, row) => sum + row.value, 0);
  assert.equal(moneyBack, 17000);
  assert.equal(moneyBack, 8500 + 8500);
  // 未参加优惠的第三件随后退货，仍按自己的实付 8000 全额退。
  const third = refund(desk, 'L3:1', 'OPEN-3', 'TAG-3', 'PAY-C3');
  assert.equal(third.settlement.value, 8000);
  assert.equal(third.settlement.offer, null);
  assert.equal(desk.closeout(null, null).totals.refunded, 25000);
});

test('退掉无关（未参加优惠）商品不改变组合，组合两件仍按实付退', t => {
  const { desk } = setup(t);
  const unrelated = refund(desk, 'L3:1', 'OPEN-1', 'TAG-1', 'PAY-U1');
  assert.equal(unrelated.settlement.value, 8000);
  assert.equal(unrelated.settlement.restored, 0);
  const offer = desk.sale('T-212').offers[0];
  assert.equal(offer.active, true);
  assert.equal(offer.broken, false);
  assert.equal(plan(desk, 'T-212', 'L1:1').status, 'breaks');
  // 先退无关件后再退组合件，破坏组合的结果与直接退组合件完全一致。
  const combo = refund(desk, 'L1:1', 'OPEN-2', 'TAG-2', 'PAY-U2');
  assert.equal(combo.settlement.value, 7000);
  assert.equal(combo.settlement.restored, 1500);
  const last = refund(desk, 'L2:1', 'OPEN-3', 'TAG-3', 'PAY-U3');
  assert.equal(last.settlement.value, 10000);
  const recon = desk.closeout(null, null);
  assert.equal(recon.totals.refunded, 25000);
  assert.equal(recon.totals.restored, 1500);
});

test('门槛为 2 的三件组合：退一件仍成立，退第二件时破坏并恢复保留优惠', t => {
  const { desk } = setup(t);
  desk.saleEntry({ actor:'QIN', request:'SALE-3', id:'T-300', store:'梧桐路店', sold:'2026-12-08',
    lines:[
      { id:'L1', variant:'YS-73', quantity:1, paid:8000, gross:9000 },
      { id:'L2', variant:'YS-80', quantity:1, paid:8000, gross:9000 },
      { id:'L3', variant:'YS-B80', quantity:1, paid:8000, gross:9000 },
    ],
    offers:[{ id:'O-9', title:'三件区域两件组合', threshold:2, discount:3000, lines:['L1','L2','L3'] }] });
  const run = (unit, request, tag, reference) => {
    const claim = open(desk, request, { sale:'T-300', unit, reason:'attachment' });
    return settle(desk, receive(desk, claim, tag), reference);
  };
  assert.equal(plan(desk, 'T-300', 'L1:1').status, 'active');
  const first = run('L1:1', 'OPEN-A', 'TAG-A', 'PAY-A');
  assert.equal(first.settlement.value, 8000);
  assert.equal(first.settlement.restored, 0);
  const receipt = desk.sale('T-300');
  assert.equal(receipt.offers[0].active, true);
  assert.equal(receipt.offers[0].keptCount, 2);
  // 再退一件，仅剩 1 件，低于门槛 2，破坏组合；保留件分摊立减 1000 恢复。
  const second = run('L2:1', 'OPEN-B', 'TAG-B', 'PAY-B');
  assert.equal(second.settlement.value, 7000);
  assert.equal(second.settlement.restored, 1000);
  const third = run('L3:1', 'OPEN-C', 'TAG-C', 'PAY-C');
  assert.equal(third.settlement.value, 9000);
  assert.equal(third.settlement.restored, 0);
  const recon = desk.closeout(null, null);
  const rows = recon.payments.filter(row => row.sale === 'T-300');
  assert.equal(rows.reduce((sum, row) => sum + row.value, 0), 24000);
  assert.equal(rows.reduce((sum, row) => sum + row.restored, 0), 1000);
});

test('组合登记校验立减守恒、行归属与门槛', t => {
  const { desk } = setup(t);
  const base = { id:'T-400', store:'梧桐路店', sold:'2026-12-08',
    lines:[
      { id:'L1', variant:'YS-73', quantity:1, paid:8500, gross:10000 },
      { id:'L2', variant:'QQ-80', quantity:1, paid:8500, gross:10000 },
    ] };
  const entry = offer => desk.saleEntry({ actor:'QIN', request:'BAD-1', ...base,
    offers: offer ? [offer] : undefined });
  assert.throws(() => entry({ id:'O-1', title:'错额组合', threshold:2, discount:2999, lines:['L1','L2'] }),
    { code:'offer-discount' });
  assert.throws(() => entry({ id:'O-1', title:'缺行组合', threshold:2, discount:3000, lines:['L1','L9'] }),
    { code:'offer-line-missing' });
  assert.throws(() => entry({ id:'O-1', title:'超高门槛', threshold:3, discount:3000, lines:['L1','L2'] }),
    { code:'invalid-number' });
  const noGross = { ...base, id:'T-401', lines:[
    { id:'L1', variant:'YS-73', quantity:1, paid:8500 },
    { id:'L2', variant:'QQ-80', quantity:1, paid:8500, gross:10000 }] };
  assert.throws(() => desk.saleEntry({ actor:'QIN', request:'BAD-2', ...noGross,
    offers:[{ id:'O-1', title:'无原价行', threshold:2, discount:1500, lines:['L1','L2'] }] }),
    { code:'offer-line-price' });
});

test('对账清单把恢复优惠与款项分列，且恢复优惠不累计进退款', t => {
  const { desk } = setup(t);
  refund(desk, 'L1:1', 'OPEN-1', 'TAG-1', 'PAY-C1');
  const report = desk.closeout('2026-12-09', '2026-12-09');
  const line = exportCloseout(report).trimEnd().split('\n').find(row => row.includes('PAY-C1'));
  const cells = line.split('\t');
  assert.equal(cells[7], '7000');
  assert.equal(cells[8], '1500');
  assert.equal(report.totals.refunded, 7000);
  assert.equal(report.totals.restored, 1500);
});

test('售后视图给出退款预览，且总览累计恢复优惠独立于累计退款', t => {
  const { desk } = setup(t);
  const claim = open(desk, 'OPEN-1', { sale:'T-212', unit:'L1:1', reason:'attachment' });
  const view = desk.case(claim.id);
  assert.equal(view.refundPreview.refund, 7000);
  assert.equal(view.refundPreview.restored, 1500);
  assert.equal(view.gross, 10000);
  settle(desk, receive(desk, claim, 'TAG-1'), 'PAY-C1');
  const queue = desk.receipts();
  assert.equal(queue.refunded, 7000);
  assert.equal(queue.restored, 1500);
  const plans = receiptPlans(desk.ledger.read(data => data), purchaseOf(desk.ledger.read(data => data), 'T-212'));
  assert.equal(plans.find(row => row.unit === 'L1:1').settled, true);
  const state = offerState(desk.ledger.read(data => data),
    purchaseOf(desk.ledger.read(data => data), 'T-212'),
    purchaseOf(desk.ledger.read(data => data), 'T-212').offers[0]);
  assert.equal(state.broken, true);
});
