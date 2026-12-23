import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';
import { index, grade, labels } from '../src/grade.js';
import { run } from '../cli.js';

test('every grade has a unique alias, practical instructions and matching handbook',async () => {
  const manual = await readFile(new URL('../docs/grading.md',import.meta.url),'utf8');
  const keys = index.looks.flatMap(x => [x.name,x.id]);
  assert.equal(index.looks.length,14);
  assert.equal(new Set(keys).size,keys.length);
  assert.equal(new Set(index.issues).size,8);
  for (const {name,id} of index.looks) {
    const plan = grade(name,index.issues);
    assert.deepEqual(grade(id,index.issues),plan);
    assert.equal(plan.fixes.length,8);
    for (const key in labels) {
      assert.ok(plan.look[key]?.length);
      assert.ok(manual.includes(plan.look[key]),name+' '+key);
    }
    assert.ok(plan.fixes.every(x => manual.includes(x.action)));
  }
});

test('read-only grade query lists, handles compound issues, rejects typos',async () => {
  assert.match(await run(['grade']),/航展背光/);
  assert.match(await run(['grade','航展背光','白点','涂抹']),/蜡感|逐层切换/);
  assert.equal(grade(undefined,['偏色','偏色']).fixes.length,1);
  assert.throws(()=>grade('unknown'),/未知配方/);
  assert.throws(()=>grade('night',['typo']),/未知问题/);
});

test('offline guide embeds the same library and initializes its menu',async () => {
  const tpl = await readFile(new URL('../views/guide.htm',import.meta.url),'utf8');
  const data = {labels,looks:index.looks.map(x=>grade(x.id).look),
    principles:grade('natural').principles,problems:grade('natural',index.issues).fixes};
  const script = tpl.split('<script>')[1].split('</script>')[0].replace('/*DATA*/',()=>JSON.stringify(data));
  const elements = {};
  const node = () => ({children:[],append(n){this.children.push(n)},
    replaceChildren(){this.children=[]},setAttribute(){},select(){}});
  new Script(script).runInNewContext({document:{createElement:node,
    querySelector:s=>elements[s]??=node()}});
  assert.equal(elements['#looks'].children.length,index.looks.length);
  elements['#looks'].children[index.looks.findIndex(x=>x.id==='airshow')].onclick();
  elements['#issues'].children[0].onclick();
  assert.match(elements['#prompt'].value,/航展背光.*白点/);
  assert.equal(elements['#fixes'].children.length,1);
});
