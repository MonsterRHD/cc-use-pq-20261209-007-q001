import { requireFact } from './input.js';
import { saleUnits } from './sales.js';

export function offerOfReceipt(receipt, offerId) {
  const offer = receipt.offers?.find(item => item.id === offerId);
  requireFact(offer, 'missing-offer', '小票上没有该组合优惠', 404);
  return offer;
}

function refundedUnits(data, saleId) {
  return new Set(Object.values(data.claims)
    .filter(claim => claim.sale === saleId && claim.status === 'completed'
      && claim.settlement?.kind === 'refund')
    .map(claim => claim.unit));
}

function participants(receipt, offerId) {
  return saleUnits(receipt).filter(unit => unit.offer === offerId);
}

// 本次结算前组合是否仍然成立：尚未退款的参与件数不少于门槛。
function currentlyActive(receipt, offer, refunded) {
  const kept = participants(receipt, offer.id).filter(unit => !refunded.has(unit.id));
  return { active: kept.length >= offer.threshold, kept };
}

// 小票视角下各组合的当前状态（本次不结算、仅说明用）。
export function offerState(data, receipt, offer) {
  const refunded = refundedUnits(data, receipt.id);
  const kept = participants(receipt, offer.id).filter(unit => !refunded.has(unit.id));
  const broken = participants(receipt, offer.id).some(unit => refunded.has(unit.id))
    && kept.length < offer.threshold;
  return { active: kept.length >= offer.threshold, broken, keptCount: kept.length };
}

// 返回结算时的组合调整方案。
// 守恒：任意时点「已退款项 + 仍保留商品按原价计的保留价值」= 原小票实付。
export function refundPlan(data, receipt, unit) {
  if (!unit.offer) {
    return { offer: null, status: 'plain', refund: unit.paid, restored: 0,
      keptDiscount: 0, paidShare: unit.paid, grossShare: unit.gross };
  }
  const offer = offerOfReceipt(receipt, unit.offer);
  const refunded = refundedUnits(data, receipt.id);
  const { active, kept } = currentlyActive(receipt, offer, refunded);
  if (!active) {
    // 组合此前已被破坏：本件按原价退，剩余优惠在破坏当日已经恢复。
    return { offer: offer.id, status: 'broken', refund: unit.gross, restored: 0,
      keptDiscount: 0, paidShare: unit.paid, grossShare: unit.gross };
  }
  const retained = kept.filter(row => row.id !== unit.id);
  if (retained.length >= offer.threshold) {
    // 退掉一件后仍满足组合门槛：各件仍享原分摊优惠，按该件实付退。
    return { offer: offer.id, status: 'active', refund: unit.paid, restored: 0,
      keptDiscount: 0, paidShare: unit.paid, grossShare: unit.gross };
  }
  // 本次退货破坏组合：继续保留的参与件不再满足优惠，其分摊立减恢复，
  // 从本件退款中等额扣减；恢复的优惠是价格调整，不是退给顾客的钱。
  const keptDiscount = retained.reduce((sum, row) => sum + row.discount, 0);
  return { offer: offer.id, status: 'breaks', refund: unit.paid - keptDiscount,
    restored: keptDiscount, keptDiscount, paidShare: unit.paid, grossShare: unit.gross };
}

// 预览某小票当前所有件位的结算口径，供柜台向顾客说明。
export function receiptPlans(data, receipt) {
  const refunded = refundedUnits(data, receipt.id);
  return saleUnits(receipt).map(unit => ({
    unit: unit.id, offer: unit.offer,
    settled: refunded.has(unit.id),
    paid: unit.paid, gross: unit.gross, discount: unit.discount,
    plan: refunded.has(unit.id) ? null : refundPlan(data, receipt, unit),
  }));
}
