import { code, words, integer, markedDate, requireFact } from './input.js';

export function variantOf(data, id) {
  code(id, '商品');
  const selected = data.variants[id];
  requireFact(selected, 'missing-variant', '商品型号不存在', 404);
  return selected;
}

export function purchaseOf(data, id) {
  code(id, '小票');
  const receipt = data.sales[id];
  requireFact(receipt, 'missing-sale', '未查到此小票', 404);
  return receipt;
}

function splitAmount(total, quantity) {
  const share = Math.floor(total / quantity);
  const remainder = total % quantity;
  return Array.from({ length: quantity }, (_, index) => share + Number(index < remainder));
}

function attachOffers(lines, offers) {
  const offerOfLine = new Map();
  for (const offer of offers) {
    for (const lineId of offer.lines) {
      requireFact(!offerOfLine.has(lineId), 'offer-line-overlap', '同一商品行只能参加一个组合优惠', 422);
      offerOfLine.set(lineId, offer.id);
    }
  }
  return offerOfLine;
}

function readOffers(input, lines) {
  const byId = new Map(lines.map(line => [line.id, line]));
  const offers = [];
  const seen = new Set();
  for (const raw of input.offers ?? []) {
    requireFact(raw && typeof raw === 'object', 'invalid-offer', '组合优惠无效');
    const id = code(raw.id, '组合优惠');
    requireFact(!seen.has(id), 'duplicate-offer', '组合优惠编号重复', 422);
    seen.add(id);
    const title = words(raw.title, '组合优惠名称', 48);
    const members = Array.isArray(raw.lines) ? raw.lines : [];
    requireFact(members.length >= 1, 'invalid-offer-lines', '组合优惠须包含商品行', 422);
    const memberLines = members.map(lineId => {
      const line = byId.get(lineId);
      requireFact(line, 'offer-line-missing', '组合优惠引用了不存在的商品行', 422);
      return line;
    });
    const participantUnits = memberLines.reduce((sum, line) => sum + line.quantity, 0);
    const threshold = integer(raw.threshold, '组合件数门槛', 2, participantUnits);
    const discount = integer(raw.discount, '组合立减额', 1, 3_000_000);
    const actual = memberLines.reduce((sum, line) => sum + (line.gross - line.paid), 0);
    requireFact(actual === discount, 'offer-discount', '组合立减额须等于参与商品的原价与实付差额合计', 422,
      { discount, actual });
    offers.push({ id, title, threshold, discount, lines: members.slice() });
  }
  return offers;
}

export function addSale(data, input) {
  const id = code(input.id, '小票');
  requireFact(!data.sales[id], 'duplicate-sale', '小票已经登记', 409);
  const store = words(input.store, '购买店', 48);
  const sold = markedDate(input.sold);
  requireFact(Array.isArray(input.lines) && input.lines.length >= 1 && input.lines.length <= 20,
    'invalid-lines', '小票须有 1 到 20 行商品');
  const ids = new Set();
  const counts = [];
  const lines = input.lines.map(line => {
    requireFact(line && typeof line === 'object', 'invalid-line', '小票商品行无效');
    const tag = code(line.id, '小票行');
    requireFact(!ids.has(tag), 'duplicate-line', '小票商品行重复');
    ids.add(tag);
    const variant = variantOf(data, line.variant);
    const quantity = integer(line.quantity, '购买件数', 1, 30);
    const paid = integer(line.paid, '该行实付分', 1, 3_000_000);
    const gross = line.gross == null ? paid : integer(line.gross, '该行原价分', paid, 3_000_000);
    counts.push(quantity);
    return { id: tag, variant: variant.id, quantity, paid, gross };
  });
  const offers = readOffers(input, lines);
  const offerOfLine = attachOffers(lines, offers);
  for (const line of lines) {
    if (offerOfLine.has(line.id)) {
      requireFact(line.gross > line.paid, 'offer-line-price', '参加组合的商品行须登记高于实付的原价', 422);
    }
  }
  requireFact(counts.reduce((sum, count) => sum + count, 0) <= 120,
    'receipt-limit', '单张演示小票最多登记 120 件');
  const receipt = { id, store, sold, lines, offers };
  data.sales[id] = receipt;
  return receipt;
}

export function saleUnits(receipt) {
  return receipt.lines.flatMap(line => {
    const paidParts = splitAmount(line.paid, line.quantity);
    const grossParts = splitAmount(line.gross ?? line.paid, line.quantity);
    const offer = receipt.offers?.find(item => item.lines.includes(line.id))?.id ?? null;
    return paidParts.map((paid, index) => ({
      id: line.id + ':' + (index + 1), line: line.id, variant: line.variant,
      paid, gross: grossParts[index], discount: grossParts[index] - paid, offer,
    }));
  });
}

export function remainingClaim(data, sale, unit) {
  return Object.values(data.claims).find(claim => claim.sale === sale && claim.unit === unit
    && (['review','received','completed'].includes(claim.status)
      || data.custody[claim.custody]?.state === 'at-counter'));
}

export function eligibleUnits(data, id) {
  const receipt = purchaseOf(data, id);
  return saleUnits(receipt).map(unit => {
    const existing = remainingClaim(data, id, unit.id);
    return { ...unit, title: variantOf(data, unit.variant).title,
      claim: existing?.id ?? null, eligible: !existing };
  });
}

export function requireUnit(data, receipt, unitId) {
  const selected = saleUnits(receipt).find(unit => unit.id === unitId);
  requireFact(selected, 'missing-unit', '此件商品不在小票上', 404);
  requireFact(!remainingClaim(data, receipt.id, selected.id),
    'unit-claimed', '此件已经在办或完成售后', 409);
  return selected;
}

export function saleTotal(receipt) {
  return receipt.lines.reduce((value, row) => value + row.paid, 0);
}
