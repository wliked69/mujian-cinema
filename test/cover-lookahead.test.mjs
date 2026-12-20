import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { chooseWidth, posterRank, createCoverLookahead } from '../public/cover-lookahead.js';
import { createBrowserCoverStore } from '../public/cover-storage.js';
import { rowWindow } from '../public/virtual-grid.js';

test('列表按实际卡片像素密度选择分辨率，节流时只取最小档', () => {
  assert.deepEqual([144, 170, 240, 280].map(p => chooseWidth(p,2)),[288,480,480,768]);
  assert.equal(chooseWidth(100,5),480);
  assert.equal(chooseWidth(500,2,true),288);
  assert.equal(chooseWidth(255),288);
});

test('当前画面优先，改变滚动方向也会反转预测顺序', () => {
  const rank = y => speed => posterRank(y,180,900,speed);
  for (const y of [-150,0,850]) assert.equal(rank(y)(4),0);
  assert.ok(rank(-400)(2) > rank(1120)(2));
  assert.ok(rank(-400)(-2) < rank(1120)(-2));
});

test('十万部影片上下跳转时仅渲染有限行，首尾和未渲染区域的总高度正确', () => {
  for (const columns of [2,5,8,12]) {
    const count=100003, rows=Math.ceil(count/columns);
    const range=(first,speed,saveData=false) => rowWindow({count,columns,stride:215,
      top:-first*215,height:900,speed,saveData});
    assert.equal(range(0,0).from,0);
    assert.equal(range(rows-1,5).to,count);
    const mid=range(2000,0), down=range(2000,10), up=range(2000,-10);
    assert.ok(down.to > mid.to && up.from < mid.from && up.to < mid.to);
    assert.ok(range(2000,10,true).to < mid.to);
    for (const first of [0,1,1267,rows-7,rows-1]) {
      const {from,to,above,below}=range(first,6);
      assert.ok(from <= first*columns && to >= Math.min(count,(first+5)*columns));
      assert.equal(from % columns,0);
      assert.ok(to-from <= 430);
      assert.equal(above + below + Math.ceil((to-from)/columns)*215,rows*215);
    }
  }
});

test('禁用 IndexedDB 时内存仍可复用小图并限制数量，不跨登录会话、不留原图', async () => {
  const store=createBrowserCoverStore({get indexedDB(){throw new Error('private');}});
  const webp=new Blob(['thumb'],{type:'image/webp'});
  await store.read('alice',[]);
  await store.save('alice','full',new Blob(['original'],{type:'image/jpeg'}));
  await store.save('alice','large',new Blob([new Uint8Array(270000)],{type:'image/webp'}));
  for(let i=0;i<421;i++) await store.save('alice',i,webp);
  assert.deepEqual([...await store.read('alice',['full','large',0,420])],[[420,webp]]);
  assert.equal((await store.read('bob',[420])).size,0);
  await store.save('alice',420,webp);
  assert.equal((await store.read('bob',[420])).size,0);
  await store.save('bob','x',webp);
  await store.clear();
  assert.equal((await store.read('bob',['x'])).size,0);
});

function client() {
  const container={}, records={ plans:[], requests:[], released:[], expired:0, denied:0 };
  const options={ viewer:'u', namespace:'scope', version:'a', denied:false, status:200 };
  const win={
    AbortController, navigator:{}, innerHeight:850, devicePixelRatio:1,
    document:{createElement:()=>({toDataURL:()=> 'data:image/webp;base64,AA=='})},
    URL:{createObjectURL:()=> 'blob:mock-'+records.requests.length,revokeObjectURL:url=>records.released.push(url)},
    async fetch(url,init) {
      if (url==='/api/cover-plan') {
        const {ids,width}=JSON.parse(init.body);
        records.plans.push({ids,width,signal:init.signal});
        if(options.hold) return new Promise((_,reject) => {
          init.signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true});
        });
        return {ok:options.status===200,status:options.status,json:async()=>({
          viewer:options.viewer,namespace:options.namespace,cards:options.denied?[]:ids.map(id=>({
            id,url:'/media/covers/'+id+'.jpg?w='+width,tag:options.cold ? undefined : options.version+id+width, cold:options.cold,
            tiny:'data:image/webp;base64,AA=='
          }))
        })};
      }
      records.requests.push(url);
      if (options.mediaError) return {ok:false,status:options.mediaError};
      const [,id,width]=/covers\/(.+)\.jpg\?w=(\d+)/.exec(url);
      return new Response(new Blob(['webp'],{type:'image/webp'}),{headers:{
        etag:options.wrongTag?'changed':options.version+id+width,'X-Cover-Variant':width
      }});
    },
  };
  const loader=createCoverLookahead(win,{
    viewer:()=> 'u', expired(){records.expired++;}, missing(){records.denied++;}
  });
  function mount(id,y=0,backup) {
    const node={parentElement:container,y}, changes=[], classes=new Set();
    const img={isConnected:true, dataset:{cardId:id,coverBackup:backup}, closest:()=>node,
      getAttribute:()=>'/media/covers/'+id+'.jpg?thumb=card',
      removeAttribute(){},classList:{add:c=>classes.add(c),remove:(...list)=>list.forEach(c=>classes.delete(c))},
      set src(value){ changes.push(value); this.currentSrc=value; this.onload?.(); },
    };
    loader.prepare({querySelectorAll:()=>[img]});
    return {node,changes,classes};
  }
  const update=async(width=210)=>{ loader.update(container,width,node=>node.y,2); await settle(); };
  return {records,options,loader,mount,update,container};
}

test('小预览过渡到清晰图；每次先校验再读缓存，换图或变更权限不能沿用旧图', async () => {
  const {loader,mount,update,options,records}=client();
  let a=mount('one');
  await update();
  assert.deepEqual(a.changes,['data:image/webp;base64,AA==','blob:mock-1']);
  assert.equal(a.classes.size,0);
  loader.drop(a.node);
  assert.deepEqual(records.released,['blob:mock-1']);
  a=mount('one');await update();
  assert.equal(records.plans.length,2);
  assert.equal(loader.stats.local,1);
  assert.equal(records.requests.length,1);
  loader.drop(a.node);
  options.version='b';
  a=mount('one');await update();
  assert.equal(records.requests.length,2);
  await update(400);
  assert.equal(records.plans.at(-1).width,480);
  assert.equal(records.requests.length,3);
  loader.drop(a.node);
  options.denied=true;
  a=mount('one');await update();
  assert.deepEqual(a.changes,[]);
  assert.equal(records.denied,1);
  options.denied=false;options.viewer='other';
  a=mount('one');await update();
  assert.equal(records.expired,1);
  assert.deepEqual(a.changes,[]);
  loader.reset();
});

test('按距离排序并分批校验，滚出后释放整个旧批次，不让离线的旧目录堵住当前画面', async () => {
  const {loader,mount,update,options,records}=client();
  options.hold=true;
  const items=Array.from({length:95},(_,i)=>mount('far'+i,9000-i));
  items.push(mount('here'));
  await update();
  assert.deepEqual(records.plans.map(p=>p.ids.length),[48,48]);
  assert.equal(records.plans[0].ids[0],'here');
  items.forEach(i=>loader.drop(i.node));
  assert.ok(records.plans.every(p=>p.signal.aborted));
  options.hold=false;
  const target=mount('visible');
  await update();
  assert.deepEqual(records.requests,['/media/covers/visible.jpg?w=288']);
  assert.ok(items.every(i=>!i.changes.length));
  assert.equal(target.changes.at(-1),'blob:mock-1');
  loader.reset();
});

test('换图竞态不写入旧版本缓存，断网只走普通受保护图片，403 不再请求原图', async () => {
  const {loader,mount,update,options,records}=client();
  options.wrongTag=true;
  for(let i=0;i<2;i++){
    const a=mount('x');await update();loader.drop(a.node);
  }
  assert.equal(records.requests.length,2);
  options.status=503;
  const b=mount('x'); await update();
  assert.deepEqual(b.changes,['/media/covers/x.jpg?thumb=card']);
  loader.drop(b.node);
  options.status=403;
  const c=mount('x'); await update();
  assert.deepEqual(c.changes,[]);
  assert.equal(records.denied,1);
  assert.equal(loader.stats.local,0);
  loader.reset();
});

test('旧 WebView 不接管原生 img 懒加载', () => {
  const loader=createCoverLookahead({},{});
  loader.prepare({querySelectorAll(){assert.fail('should not modify markup');}});
  loader.update({},300,()=>assert.fail('native only'));
});

test('外链冷启动只发起近处请求，九宫格全取，服务器超时可直连但撤权不得回退', async () => {
  const {records,options,loader,mount,update,container}=client();
  const original='https://example.test/cover.jpg';
  options.cold=true;
  const a=mount('remote',4200,original);
  await update();
  assert.equal(records.requests.length,0);
  container.id='random-grid';
  await update();
  assert.equal(a.changes.at(-1),'blob:mock-1');
  loader.drop(a.node);
  options.cold=false;
  const b=mount('remote',0,original);
  await update();
  assert.equal(loader.stats.local,1);
  assert.equal(records.requests.length,1);
  loader.drop(b.node);
  options.cold=true;
  options.mediaError=503;
  const c=mount('unreachable',0,original);
  await update();
  assert.equal(c.changes.at(-1),original);
  assert.equal(loader.stats.direct,1);
  loader.drop(c.node);
  options.mediaError=404;
  const d=mount('denied',0,original);
  await update();
  assert.equal(records.denied,1);
  assert.equal(d.changes.includes(original),false);
  loader.reset();
});
