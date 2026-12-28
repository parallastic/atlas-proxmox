import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filePlan, samePlan, groupPlan, checkDestination, countItems, entryCount, tooLarge } from '../public/file-tree.js';

const folder = name => ({name,type:'dir',size:0,mtime:10});
const file = name => ({name,type:'file',size:20,mtime:15});
const io = { check() {}, progress() {}, deleting:true };

test('a folder plan includes empty directories, refuses links or duplicate entries and detects metadata changes', async () => {
  const scan = entries => filePlan('/tmp',[folder('set')],{
    ...io, list:async cwd => ({cwd,entries:cwd==='/tmp/set' ? entries : []}),
  });
  const plan = await scan([file('.env'),folder('empty')]);
  assert.equal(countItems(plan),'1 file and 2 folders');
  assert.ok(samePlan(plan,await scan([folder('empty'),file('.env')])));
  assert.ok(!samePlan(plan,await scan([folder('empty'),{...file('.env'),mtime:16}])));
  assert.ok(!samePlan(plan,await scan([folder('empty'),folder('.env')])));
  await assert.rejects(scan([file('dup'),file('dup')]),/repeated/);
  await assert.rejects(scan([{...file('link'),type:'other'}]),/special/);
  await assert.rejects(scan([file('../outside')]),/unsafe/);
  await assert.rejects(filePlan('/tmp',[folder('redirect')],{
    ...io,list:async()=>({cwd:'/elsewhere',entries:[]}),
  }),/redirected/);
});

test('folder size can exceed the individual file limit and aggregate transfer limits still apply', async () => {
  const plan = await filePlan('/tmp',[folder('set')],{
    ...io,list:async cwd=>({cwd,entries:[file('a'),file('b')]}),
  });
  const groups = groupPlan(plan,20,40);
  assert.equal(entryCount(groups),3);
  assert.equal(groups[0].size,40);
  assert.equal(tooLarge(groups[0],20),false);
  assert.equal(tooLarge(groups[0],19),true);
  assert.throws(()=>groupPlan(plan,20,39),/total/);
  assert.throws(()=>groupPlan(plan,19),/size/);
});

test('nested Windows destination conflicts and invalid names fail before the first directory is created', () => {
  const groups = [{name:'root',tree:[{relative:'Test'},{relative:'test'}]}];
  assert.doesNotThrow(()=>checkDestination('/home',groups,false));
  assert.throws(()=>checkDestination('/C:/tmp',groups,true),/Duplicate/);
  for (const bad of ['aux.txt','bad.','one/../two','name:stream','verylong'.repeat(31)]) {
    assert.throws(()=>checkDestination('/C:/tmp',[{name:'root',tree:[{relative:bad}]}],true),/Unsupported|too long/);
  }
});
