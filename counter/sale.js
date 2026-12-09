import { n, get, money, panel, pairs, state, table, select, field, textarea, box, commit } from './dom.js';
import { open } from './gateway.js';

const planText = { active:'组合仍成立，按该件实付退', breaks:'本次退货破坏组合', broken:'组合已破坏，按原价退', plain:'未参加组合，按实付退' };

function offerPanel(receipt) {
  if (!receipt.offers.length) return null;
  return panel('组合优惠', table(['优惠','门槛','参与件位','组合立减','当前状态'], receipt.offers.map(offer => [
    offer.title, offer.threshold + ' 件', offer.lines.join('、'), money(offer.discount),
    offer.broken ? '已破坏（恢复 ¥' + (offer.discount / 100).toFixed(2) + '）'
      : offer.active ? '成立中（已保留 ' + offer.keptCount + ' 件）' : '未成立',
  ])));
}

function conditions(receipt) {
  const titles = { 'before-sale':'未到购买日',closed:'可办期已结束',open:'期内' };
  return panel('可办期限',pairs([
    ['尚未占用件位',receipt.eligibility.unclaimed],
    ['已占用件位',receipt.eligibility.inUse],
  ]),table(['原因','截止（UTC）','状态'],receipt.eligibility.reasons.map(reason=>[
    reason.title,reason.end.slice(0,10)+' 00:00 前',titles[reason.phase],
  ])));
}

function planHint(unit) {
  const plan = unit.plan;
  if (!plan) return '已结算';
  return planText[plan.status] + (plan.restored ? ' · 实际退 ' + money(plan.refund)
    + ' · 恢复优惠 ' + money(plan.restored) : ' · 实际退 ' + money(plan.refund));
}

function form(context, receipt) {
  const units = receipt.units.filter(unit => unit.eligible);
  if (!units.length) return panel('申请售后', n('p',{},'小票无未办理商品'));
  const unit = select('单件', units.map(row => [row.id, row.id + ' · ' + row.title + ' · ' + money(row.paid)]));
  if (!receipt.eligibility.canApply) return panel('申请售后',n('p',{},'当前没有符合演示期限的原因'));
  const reason = select('售后原因',receipt.eligibility.reasons.map(item=>
    [item.reason,item.title,item.phase!=='open']));
  const remedy = select('办理方式', [['refund','退款'],['exchange','换货']]);
  const note = textarea('申请说明');
  const candidate = n('div',{});
  const output = box();
  let replacement;
  function update() {
    const original = units.find(row => row.id === unit.value);
    const alternatives = receipt.variants[original.variant];
    replacement = select('换货规格', alternatives.map(row =>
      [row.id,row.title + ' · 可用 ' + row.available, row.available === 0]));
    const facts = [
      ['该件实际实付',money(original.paid)],
      ['该件原价',money(original.gross)],
    ];
    if (original.discount) facts.push(['分摊组合立减',money(original.discount)]);
    candidate.replaceChildren(pairs(facts),
      remedy.value === 'refund' ? n('p',{ class:'plan-hint' },planHint(original)) : null,
      remedy.value === 'exchange' ? field('换货规格',replacement) : null);
  }
  unit.addEventListener('change',update);
  remedy.addEventListener('change',update);
  update();
  return panel('申请售后',
    field('拟办商品',unit),field('原因',reason),field('方式',remedy),candidate,field('说明',note),
    commit('登记售后',output,() => ['/api/case',{
      actor:'MEI',sale:receipt.id,unit:unit.value,reason:reason.value,
      remedy:remedy.value,replacement:remedy.value === 'exchange' ? replacement.value : null,note:note.value,
    }], item => context.live() && context.show('case',item.claim.id)),output);
}

export async function render(context) {
  const receipt = await get('/api/sale/' + encodeURIComponent(context.id));
  if (!context.live()) return;
  context.root.replaceChildren(n('div',{ class:'heading' },n('h2',{},'小票 ' + receipt.id),
    open(context,'queue','','返回柜台')),
    panel('付款记录',pairs([['购买店',receipt.store],['购买日',receipt.sold],['整单实付',money(receipt.total)]]),
      table(['单件','商品','原价','该件实付','分摊立减','组合','当前售后'],receipt.units.map(unit => [
        unit.id,unit.title,money(unit.gross),money(unit.paid),
        unit.discount ? money(unit.discount) : '—', unit.offer ?? '—',
        unit.claim ? open(context,'case',unit.claim,unit.claim) : '可办理',
      ]))),
    offerPanel(receipt),
    panel('退款口径',table(['单件','实付','原价','立减','结算说明'],receipt.units.map(unit => [
      unit.id,money(unit.paid),money(unit.gross),unit.discount ? money(unit.discount) : '—',planHint(unit),
    ]))),
    conditions(receipt),
    form(context,receipt),
    panel('售后历史',table(['单号','单件','办理方式','状态'],receipt.history.map(row => [
      open(context,'case',row.id,row.id),row.unit,state(row.remedy),state(row.status),
    ]))),
  );
}
