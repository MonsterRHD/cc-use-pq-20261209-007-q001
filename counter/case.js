import { get, n, panel, pairs, state, money, input, box, commit, field, select, textarea, table, names } from './dom.js';
import { open } from './gateway.js';

function receiptForm(context, claim, base) {
  const tag = input('保管签',{ maxlength:40 });
  const result = select('验收结论',[['verified','实物一致'],['mismatch','实物不符']]);
  const note = textarea('验收说明');
  const output = box();
  return panel('交回实物',field('保管签',tag),field('验收结论',result),field('说明',note),
    commit('登记验收',output,() => [base + '/receive',{
      actor:'MEI',tag:tag.value.trim().toUpperCase(),result:result.value,note:note.value,expected:claim.version,
    }], () => context.live() && context.refresh()),output);
}

function settleForm(context, claim, base) {
  const reference = input('结算号',{ maxlength:40 });
  const note = textarea('结算说明');
  const output = box();
  return panel('收银结算',field('结算号',reference),field('说明',note),
    commit('确认结算',output,() => [base + '/settle',{
      actor:'QIN',reference:reference.value.trim().toUpperCase(),note:note.value,expected:claim.version,
    }], () => context.live() && context.refresh()),output);
}

function cancelForm(context, claim, base) {
  const note = textarea('取消说明');
  const output = box();
  const section = n('details', { class:'panel' }, n('summary',{},'取消申请'),
    field('取消说明',note),commit('确认取消',output,() => [base + '/cancel',{
      actor:'MEI',note:note.value,expected:claim.version,
    }], () => context.live() && context.refresh()),output);
  return section;
}

function currentClaim(context, claim) {
  const values = [
    ['商品',claim.title],['小票',open(context,'sale',claim.sale,claim.sale)],
    ['原件位',claim.unit],['柜台状态',state(claim.status)],['售后原因',claim.reasonText],
    ['方式',state(claim.remedy)],['单件实付',money(claim.paid)],
  ];
  if (claim.gross !== undefined && claim.gross !== claim.paid) {
    values.push(['单件原价',money(claim.gross)],['分摊组合立减',money(claim.discount)]);
  }
  if (claim.refundPreview) {
    const plan = claim.refundPreview;
    const text = { active:'组合仍成立，按该件实付退款', breaks:'退货破坏组合，保留件的优惠恢复',
      broken:'组合已破坏，按该件原价退款', plain:'未参加组合，按实付退款' }[plan.status];
    values.push(['退款口径',text],['预计实际退款',money(plan.refund)]);
    if (plan.restored) values.push(['本次恢复优惠',money(plan.restored) + '（非退款款项）']);
  }
  if (claim.hold) values.push(['替换规格',claim.hold.shelf.title],['仓内可用',claim.hold.shelf.available],
    ['换货预留',claim.hold.active ? '已保留至 ' + claim.hold.until : '当前未保留']);
  if (claim.custodyItem) values.push(['保管签',claim.custodyItem.tag],['实物',state(claim.custodyItem.state)]);
  if (claim.settlement) {
    values.push(['结算凭证',open(context,'payments',claim.settlement.reference,claim.settlement.reference)]);
    if (claim.settlement.kind === 'refund') {
      values.push(['实际退款',money(claim.settlement.value)]);
      if (claim.settlement.restored) values.push(['恢复优惠',money(claim.settlement.restored) + '（非款项）']);
    }
  }
  return panel('售后事实',pairs(values));
}

export async function render(context) {
  const base = '/api/case/' + encodeURIComponent(context.id);
  const claim = await get(base);
  if (!context.live()) return;
  const valid = ['review','received'].includes(claim.status);
  context.root.replaceChildren(n('div',{ class:'heading' },n('h2',{},'售后 ' + claim.id),open(context,'queue','','返回柜台')),
    currentClaim(context,claim),
    claim.status === 'review' ? receiptForm(context,claim,base) : null,
    claim.status === 'received' ? settleForm(context,claim,base) : null,
    valid ? cancelForm(context,claim,base) : null,
    panel('办理过程',table(['步骤','岗位','说明','时间'],claim.events.map(event => [
      names[event.type],event.actor,event.note,event.at,
    ]))),
  );
}
