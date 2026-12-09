import { dirname } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { code, requireFact } from './input.js';
import { saleUnits } from './sales.js';
import { activeHold } from './shelf.js';
import { refundPlan } from './offers.js';

export function empty() {
  return { schema: 1, serial: 0, next: 1, variants: {}, sales: {}, claims: {},
    custody: {}, counts: [], receipts: {} };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort()
    .map(key => [key, canonical(value[key])]));
}

export function validate(data, now) {
  const check = (valid, label) => requireFact(valid, 'ledger', '档案不一致 · ' + label, 500);
  check(data?.schema === 1 && Number.isSafeInteger(data.serial) && data.serial >= 0, '档案版本');
  check(Number.isSafeInteger(data.next) && data.next > 0, '售后流水');
  check(data.variants && data.sales && data.claims && data.custody && data.receipts && Array.isArray(data.counts), '栏目');
  const units = new Map(Object.values(data.sales).map(sale => [sale.id, saleUnits(sale)]));
  const used = new Set();
  const settlements = new Set();
  const holds = new Map();
  const priorRefunds = new Map();
  for (const sale of Object.values(data.sales)) {
    const offerIds = new Set();
    for (const offer of sale.offers ?? []) {
      check(!offerIds.has(offer.id), '组合优惠编号 ' + offer.id);
      offerIds.add(offer.id);
      const members = units.get(sale.id).filter(unit => offer.lines.includes(unit.line));
      check(members.length >= offer.threshold && offer.threshold >= 2, '组合门槛 ' + offer.id);
      const discount = members.reduce((sum, unit) => sum + unit.discount, 0);
      check(discount === offer.discount && offer.discount > 0, '组合立减守恒 ' + offer.id);
    }
    for (const unit of units.get(sale.id)) {
      check(unit.gross >= unit.paid && unit.paid > 0 && unit.gross - unit.paid === unit.discount,
        '件位金额 ' + sale.id + '/' + unit.id);
      check(unit.offer === null || offerIds.has(unit.offer), '组合归属 ' + sale.id + '/' + unit.id);
    }
  }
  for (const [key, claim] of Object.entries(data.claims)) {
    const original = units.get(claim.sale)?.find(unit => unit.id === claim.unit);
    check(original?.variant === claim.variant && original?.paid === claim.paid, '小票权益 ' + key);
    check(key === claim.id && /^A[1-9]\d*$/.test(key) && Number(key.slice(1)) < data.next
      && claim.version === claim.events.length, '售后事件 ' + key);
    check(['review','received','completed','rejected','cancelled'].includes(claim.status), '售后状态 ' + key);
    if (['review','received','completed'].includes(claim.status)) {
      const unitKey = claim.sale + '/' + claim.unit;
      check(!used.has(unitKey), '重复权益 ' + unitKey);
      used.add(unitKey);
    }
    if (claim.custody) {
      const item = data.custody[claim.custody];
      check(item?.claim === key && item.variant === claim.variant && item.unit === claim.unit, '实物归属 ' + key);
    }
    if (['received','completed'].includes(claim.status)) {
      check(data.custody[claim.custody]?.result === 'verified', '查验 ' + key);
    }
    if (claim.status === 'completed') {
      const file = claim.settlement;
      check(file && file.sale === claim.sale && file.unit === claim.unit
        && file.paid === claim.paid && file.tag === claim.custody, '结算事实 ' + key);
      check(file.kind === claim.remedy, '结算方式 ' + key);
      if (claim.remedy === 'refund') {
        const receipt = data.sales[claim.sale];
        const unit = saleUnits(receipt).find(row => row.id === claim.unit);
        // 按结算流水顺序重放：计算本笔方案时只计入此前已结算的退款。
        const snapshot = priorRefunds.get(claim.sale) ?? [];
        const stub = { claims: Object.fromEntries(snapshot.map(unitId =>
          [unitId, { sale: claim.sale, unit: unitId, status:'completed', settlement:{ kind:'refund' } }])) };
        const replay = refundPlan(stub, receipt, unit);
        check(file.value === replay.refund && (file.restored ?? 0) === replay.restored
          && file.offer === replay.offer && file.offerStatus === replay.status,
          '组合退款金额 ' + key);
        if (!priorRefunds.has(claim.sale)) priorRefunds.set(claim.sale, []);
        priorRefunds.get(claim.sale).push(claim.unit);
      } else {
        check(file.value === 0 && (file.restored ?? 0) === 0 && file.offer === null, '换货结算金额 ' + key);
      }
      check(!settlements.has(file.reference), '结算凭证重复');
      settlements.add(file.reference);
    } else check(!claim.settlement, '未结算 ' + key);
    if (claim.remedy === 'exchange') {
      check(data.variants[claim.replacement] && Number.isFinite(Date.parse(claim.until)), '换货预留 ' + key);
      if (activeHold(claim, now)) holds.set(claim.replacement, (holds.get(claim.replacement) ?? 0) + 1);
    }
  }
  for (const [id, variant] of Object.entries(data.variants)) {
    check(variant.id === id && Number.isSafeInteger(variant.stock) && variant.stock >= (holds.get(id) ?? 0), '货架库存 ' + id);
  }
  for (const [tag, item] of Object.entries(data.custody)) {
    check(tag === item.tag && data.claims[item.claim]?.custody === tag, '保管签 ' + tag);
    check(item.changes.length <= 1 && (item.changes.at(-1)?.state ?? 'at-counter') === item.state,
      '实物交接 ' + tag);
  }
  const revisions = new Set();
  for (const receipt of Object.values(data.receipts)) {
    check(Number.isSafeInteger(receipt.serial) && receipt.serial > 0 && receipt.serial <= data.serial,
      '办理回执');
    check(!revisions.has(receipt.serial) && typeof receipt.signature === 'string' && receipt.result,
      '重复或缺少办理回执 ' + receipt.serial);
    revisions.add(receipt.serial);
  }
  check(revisions.size===data.serial,'办理流水缺失');
  const stockEvents = [];
  for (const move of data.counts) {
    check(data.variants[move.variant] && Number.isSafeInteger(move.before) && Number.isSafeInteger(move.after)
      && move.before!==move.after && move.after>=0,'盘点实有量');
    stockEvents.push({ variant:move.variant,serial:move.serial,change:move.after-move.before,
      before:move.before,after:move.after });
  }
  for (const claim of Object.values(data.claims)) {
    if (claim.settlement) {
      check(revisions.has(claim.settlement.serial),'结算流水');
      if (claim.settlement.replacement) {
        stockEvents.push({ variant:claim.settlement.replacement,serial:claim.settlement.serial,change:-1 });
      }
    }
  }
  const observed = new Map();
  const movements = new Set();
  for (const move of stockEvents.sort((a,b)=>b.serial-a.serial)) {
    const end = observed.get(move.variant) ?? data.variants[move.variant].stock;
    check(revisions.has(move.serial) && !movements.has(move.serial),'库存流水');
    check(move.after===undefined || move.after===end,'库存变化不连续');
    const previous = end-move.change;
    check(previous>=0 && (move.before===undefined || move.before===previous),'库存起点无效');
    movements.add(move.serial);
    observed.set(move.variant,previous);
  }
}

export function persist(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const staged = path + '.' + randomUUID() + '.stage';
  try {
    writeFileSync(staged, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    renameSync(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

export class Ledger {
  #data;
  constructor(path, { seed = empty, clock = () => new Date(), write = persist } = {}) {
    this.path = path;
    this.clock = clock;
    this.write = write;
    try {
      this.#data = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.#data = seed();
      validate(this.#data, this.stamp());
      write(path, this.#data);
    }
    validate(this.#data, this.stamp());
  }

  stamp() { return this.clock().toISOString(); }

  read(fn) {
    return structuredClone(fn(this.#data, this.stamp()));
  }

  commit(operation, input, perform) {
    const { actor, request } = input;
    const receipt = code(actor, '办理人') + '/' + code(request, '请求');
    const signature = JSON.stringify(canonical([operation, input]));
    const prior = this.#data.receipts[receipt];
    if (prior) {
      requireFact(prior.signature === signature, 'different-request', '此流水已用于另一次办理', 409);
      return structuredClone({ ...prior.result, serial: prior.serial, replay: true });
    }
    const draft = structuredClone(this.#data);
    const now = this.stamp();
    const result = structuredClone(perform(draft, now));
    draft.serial++;
    draft.receipts[receipt] = { signature, serial: draft.serial, result };
    validate(draft, now);
    this.write(this.path, draft);
    this.#data = draft;
    return structuredClone({ ...result, serial: draft.serial, replay: false });
  }
}
