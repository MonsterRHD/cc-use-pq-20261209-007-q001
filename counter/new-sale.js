import { n, get, panel, input, field, select, box, commit } from './dom.js';
import { open } from './gateway.js';

export async function render(context) {
  const catalog = await get('/api/catalog');
  if (!context.live()) return;
  const id = input('小票号',{ maxlength:40 });
  const sold = input('购买日期',{ type:'date' });
  const store = input('购买门店',{ maxlength:48 });
  const list = n('div',{class:'sales-lines'});
  const lines = [];
  function addLine() {
    if (lines.length >= 20) return;
    const model = select('规格',catalog.map(row => [row.id,row.title]));
    const quantity = input('件数',{ type:'number',min:1,max:30,value:1 });
    const paid = input('该行实付分',{ type:'number',min:1,max:3000000 });
    const gross = input('该行原价分（参加组合时填写）',{ type:'number',min:1,max:3000000 });
    const row = { model, quantity, paid, gross };
    const view = n('fieldset',{},n('legend',{},'商品行'),field('规格',model),
      field('件数',quantity),field('实付分',paid),field('原价分',gross),n('button',{type:'button',onclick:() => {
        if (lines.length > 1) { lines.splice(lines.indexOf(row),1);view.remove(); }
      }},'移除此行'));
    lines.push(row);
    list.append(view);
  }
  addLine();
  const offerTitle = input('组合名称',{ maxlength:48, placeholder:'例如 两件组合立减' });
  const offerThreshold = input('组合门槛件数',{ type:'number',min:2,max:20,value:2 });
  const offerLines = input('参与商品行（逗号分隔，如 L1,L2）',{ placeholder:'L1,L2' });
  const output = box();
  context.root.replaceChildren(n('div',{class:'heading'},n('h2',{},'补录购买小票'),open(context,'queue','','返回柜台')),
    panel('购买记录',field('小票号',id),field('日期',sold),field('门店',store),list,
      n('button',{type:'button',onclick:addLine},'增加商品行'),
      n('details',{},n('summary',{},'组合优惠（可选）'),
        field('优惠名称',offerTitle),field('门槛件数',offerThreshold),field('参与行',offerLines),
        n('p',{},'组合立减额按参与行原价与实付差额自动校验，须逐行登记原价分。')),
      commit('登记小票',output,() => {
        const chosen = offerLines.value.trim().toUpperCase().split(',').map(s=>s.trim()).filter(Boolean);
        const body = {
          actor:'QIN',id:id.value.trim().toUpperCase(),sold:sold.value,store:store.value,
          lines:lines.map(({ model,quantity,paid,gross },index) => {
            const line = { id:'L'+(index+1),variant:model.value,quantity:Number(quantity.value),
              paid:Number(paid.value) };
            if (gross.value) line.gross = Number(gross.value);
            return line;
          }),
        };
        if (chosen.length && offerTitle.value.trim()) {
          body.offers = [{ id:'O-1',title:offerTitle.value.trim(),
            threshold:Number(offerThreshold.value)||2,lines:chosen }];
        }
        return ['/api/sale',body];
      },data => context.live() && context.show('sale',data.receipt.id)),output));
}
