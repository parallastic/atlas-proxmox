import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createPersonalWorkspace, diagnosticSnapshot, trendSeries } from '../public/workspace.js';

test('trends use the first and last valid samples, preserve zeros and distinguish missing usage', () => {
  const data = [{time:3,mem:0}, {time:1,mem:120,disk:50}, {time:2,mem:80,disk:null}, {time:4,mem:-1}];
  assert.deepEqual(trendSeries(data,'mem'),{values:[120,80,0],delta:-120,last:0,time:3});
  assert.equal(trendSeries(data,'disk'),null);
  assert.equal(trendSeries([{time:1,mem:0},{time:1,mem:100}],'mem'),null);
  assert.equal(trendSeries([{time:2,mem:100},{time:1,mem:0}],'mem').delta,100);
  assert.equal(data[0].time,3);
});

test('diagnostics build a closed schema even with injected strings and private metadata', () => {
  const data = diagnosticSnapshot({
    config: () => ({ nativeUrl:'secret', configuredNodes:['secret'], consoleEnabled:'secret', powerEnabled:true }),
    nodes: () => [{node:'secret',address:'secret',status:'online'}],
    guests: () => [{type:'lxc',name:'secret',vmid:1234567}],
  }, {version:'secret',refreshed:()=>true,tasks:()=>[{upid:'secret',status:'secret'}]});
  assert.equal(data.version,'unknown');
  assert.equal(data.features.consoleEnabled,false);
  assert.equal(data.features.powerEnabled,true);
  assert.equal(data.recentTasks,1);
  assert.equal(data.configured,1);
  assert.doesNotMatch(JSON.stringify(data),/secret|1234567/);
});

test('groups match exact inventory records and restored folders reject malformed paths and blocked machines', t => {
  const { window } = new JSDOM('<dialog open></dialog>');
  t.after(() => window.close());
  const overlay = window.document.querySelector('dialog');
  overlay.close = () => { overlay.open = false; };
  const guest = {node:'north',name:'app',type:'lxc',vmid:101};
  const id = JSON.stringify(['north','lxc',101,'app']);
  let blocked = true, opens = 0;
  const ws = createPersonalWorkspace({
    user: ()=>'me', config: ()=>({persistWorkspace:true}), nodes:()=>[], guests:()=>[guest],
    esc: value => String(value ?? ''), canMachine: ()=> !blocked, overlay,
    modal(title,body) { overlay.innerHTML = body; }, toast:()=>{},
  }, {read: key => key.startsWith('groups.') ? [{name:'group', items:[id]}] : [
    {name:'folders',items:[null, ...['/etc','../bad','/a/../b','/dir\n','//path','C:\\test'].map(path=>({target:id,path}))]},
  ]});
  const match = ws.membership('group-0');
  assert.equal(match(guest),true);
  for (const change of [{name:'new'}, {node:'south'}, {vmid:102}, {type:'qemu'}])
    assert.equal(match({...guest,...change}),false);
  ws.layouts([], (g,path) => { assert.equal(path,'/etc'); assert.equal(g,guest); opens++; },12);
  overlay.querySelector('[data-open]').click();
  assert.equal(opens,0);
  blocked = false;
  overlay.querySelector('[data-open]').click();
  assert.equal(opens,1);
});

test('trend requests are bounded to three and stop taking more work once dismissed', async t => {
  const { window } = new JSDOM('<dialog open></dialog>');
  t.after(() => window.close());
  const overlay = window.document.querySelector('dialog');
  const resolves = [];
  const ws = createPersonalWorkspace({overlay, modal(title, body) { overlay.innerHTML = body; }},
    { rawSeries: () => new Promise(resolve => resolves.push(resolve)) });
  const promise = ws.trends(Array.from({length:20},(_,vmid)=>({ vmid, type:'lxc', status:'running' })));
  assert.equal(resolves.length,3);
  overlay.open = false;
  resolves.forEach(resolve => resolve([]));
  await promise;
  assert.equal(resolves.length,3);
});
