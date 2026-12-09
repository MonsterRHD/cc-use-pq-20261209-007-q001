import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { start } from '../app.js';
import { compile } from '../delivery/compile.js';
import { epoch } from './helpers.js';

async function backend(t) {
  const root=await mkdtemp(join(tmpdir(),'returns-http-'));
  const assets=join(root,'dist');
  const manifest=await compile(assets);
  const clerk=await start({ port:0,database:join(root,'desk.json'),assets,clock:()=>new Date(epoch) });
  t.after(async ()=>{
    await new Promise(done=>clerk.server.close(done));
    await rm(root,{recursive:true,force:true});
  });
  const post=(path,body)=>fetch(clerk.origin+path,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),
  });
  const get=path=>fetch(clerk.origin+path);
  return {post,get,manifest,assets};
}

const newClaim={ actor:'MEI',request:'OPEN-1',sale:'T-210',unit:'L1:1',reason:'wash',remedy:'refund',note:'验证结算' };
test('小票到实际结算、隔离、对账的 HTTP 响应一致',async t=>{
  const {get,post}=await backend(t);
  const ticket=await (await get('/api/sale/T-210')).json();
  assert.equal(ticket.total,30901);
  assert.equal(ticket.units[0].paid,6001);
  const opened=await post('/api/case',newClaim);
  assert.equal(opened.status,200);
  const {claim}=await opened.json();
  assert.equal(claim.id,'A1');
  const release=await post('/api/case/A1/receive',{
    actor:'MEI',request:'RECV-1',expected:claim.version,tag:'TAG-1',result:'verified',note:'同本单实物'});
  assert.equal(release.status,200);
  const reading=await release.json();
  const fields={actor:'QIN',request:'SETTLE-1',expected:reading.claim.version,reference:'PAY-1',note:'确认原渠道退款'};
  const checkout=await post('/api/case/A1/settle',fields);
  assert.equal(checkout.status,200);
  const paid=await checkout.json();
  assert.equal(paid.settlement.value,6001);
  assert.equal((await (await post('/api/case/A1/settle',fields)).json()).replay,true);
  const stock=await (await get('/api/stock')).json();
  assert.equal(stock.items[0].state,'at-counter');
  const disposition=await post('/api/custody/TAG-1',{
    actor:'XI',request:'MOVE-1',state:'quarantined',note:'入隔离区'});
  assert.equal(disposition.status,200);
  const summary=await (await get('/api/closeout?start=2026-12-09&end=2026-12-09')).json();
  assert.equal(summary.totals.refunded,6001);
  assert.deepEqual(summary.payments.map(row=>row.reference),['PAY-1']);
  const print=await get('/api/closeout?download=1');
  assert.match(print.headers.get('content-type'),/text\/tab-separated-values/);
  assert.match(await print.text(),/PAY-1\tA1\tT-210\tL1:1\t退款\t6001/);
  const old=await (await get('/api/payments/PAY-1')).json();
  assert.deepEqual(old,{claim:'A1',...paid.settlement});
});

test('过时、岗位错误、错误类型与无效路由不会写入新状态',async t=>{
  const {get,post}=await backend(t);
  const unauthorized=await post('/api/case',{...newClaim,actor:'XI'});
  assert.equal(unauthorized.status,403);
  assert.equal((await unauthorized.json()).code,'wrong-desk');
  for (const [path,code] of [
    ['/api/sale/UNKNOWN','missing-sale'],['/api/case/A8','missing-claim'],
    ['/api/payments/UNKNOWN','missing-settlement'],['/api/nothing','missing-route'],
  ]) {
    const query=await get(path);
    assert.equal(query.status,404);
    assert.equal((await query.json()).code,code);
  }
  const created=await post('/api/case',newClaim);
  assert.equal(created.status,200);
  const wrong=await post('/api/case/A1/receive',{
    actor:'MEI',request:'RECV-1',expected:2,tag:'TAG-1',result:'verified',note:'未提交前先查' });
  assert.equal(wrong.status,409);
  assert.equal((await wrong.json()).code,'case-changed');
  const bad=await post('/api/case',null);
  assert.equal(bad.status,400);
  assert.equal((await bad.json()).code,'invalid-body');
  const total=await (await get('/api/queue')).json();
  assert.equal(total.serial,1);
  assert.equal(total.visible[0].status,'review');
  const noJSON=await post('/api/case',{...newClaim,request:'OPEN-NEW',unit:'L1:9'});
  assert.equal(noJSON.status,404);
});

test('组合部分退货的实际退款、恢复优惠与对账在 HTTP 层逐笔可核对',async t=>{
  const {get,post}=await backend(t);
  const ticket=await (await get('/api/sale/T-212')).json();
  assert.equal(ticket.total,25000);
  assert.deepEqual(ticket.offers.map(offer=>[offer.id,offer.discount,offer.active]),
    [['O-1',3000,true]]);
  const flow=async (unit,request,tag,reference)=>{
    const opened=await post('/api/case',{ actor:'MEI',request,sale:'T-212',unit,
      reason:'attachment',remedy:'refund',note:'附件问题退货' });
    assert.equal(opened.status,200);
    const {claim}=await opened.json();
    assert.equal(claim.refundPreview.offer, claim.unit.startsWith('L3') ? null : 'O-1');
    const received=await post('/api/case/'+claim.id+'/receive',{ actor:'MEI',request:'R-'+request,
      expected:claim.version,tag,result:'verified',note:'实物一致' });
    const version=(await received.json()).claim.version;
    const settled=await post('/api/case/'+claim.id+'/settle',{ actor:'QIN',request:'C-'+request,
      expected:version,reference,note:'组合调整后结算' });
    return (await settled.json()).settlement;
  };
  const first=await flow('L1:1','OPEN-C1','TAG-C1','PAY-C1');
  assert.equal(first.value,7000);
  assert.equal(first.restored,1500);
  assert.equal(first.offerStatus,'breaks');
  const second=await flow('L2:1','OPEN-C2','TAG-C2','PAY-C2');
  assert.equal(second.value,10000);
  assert.equal(second.restored,0);
  const third=await flow('L3:1','OPEN-C3','TAG-C3','PAY-C3');
  assert.equal(third.value,8000);
  assert.equal(third.offer,null);
  const recon=await (await get('/api/closeout')).json();
  assert.equal(recon.totals.refunded,25000);
  assert.equal(recon.totals.restored,1500);
  const tsv=await (await get('/api/closeout?download=1')).text();
  const row=tsv.trimEnd().split('\n').find(line=>line.includes('PAY-C1')).split('\t');
  assert.equal(row[7],'7000');
  assert.equal(row[8],'1500');
  const payment=await (await get('/api/payments/PAY-C1')).json();
  assert.equal(payment.value,7000);
  assert.equal(payment.restored,1500);
  const after=await (await get('/api/sale/T-212')).json();
  assert.equal(after.offers[0].broken,true);
});

test('真实构建入口、字节、资源响应和按需引用吻合',async t=>{
  const {get,manifest,assets}=await backend(t);
  const initial=await get('/');
  const monolith=await get('/?mode=single');
  assert.ok((await initial.text()).includes(manifest.entries.default));
  assert.ok((await monolith.text()).includes(manifest.entries.single));
  const start=manifest.chunks.find(item=>item.name===manifest.entries.default);
  const shell=manifest.chunks.find(item=>item.name===manifest.entries.single);
  assert.equal(shell.dynamic.length,0);
  assert.ok(start.dynamic.length>=5);
  assert.ok(start.size<shell.size*0.6);
  for (const chunk of manifest.chunks) {
    const response=await get('/static/'+chunk.name);
    assert.equal(response.status,200);
    assert.match(response.headers.get('cache-control'),/immutable/);
    assert.match(response.headers.get('content-type'),/javascript/);
    const data=Buffer.from(await response.arrayBuffer());
    assert.equal(data.length,chunk.size);
    assert.deepEqual(data,await readFile(join(assets,chunk.name)));
  }
  const css=await get('/static/'+manifest.css);
  assert.equal(css.status,200);
  assert.match(css.headers.get('content-type'),/text\/css/);
  const unknown=await get('/static/missing.js');
  assert.equal(unknown.status,404);
});
