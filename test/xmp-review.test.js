import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {planLightroomSync,exportSidecarBundle} from '../studio/sidecar.js';
import {toSidecarXmp} from '../studio/ui/xmp.js';
import {hash} from '../studio/process.js';

async function setup(t){
  const root=await mkdtemp(join(tmpdir(),'sidecar-review-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const source=join(root,'frame.nef'),file=join(root,'chosen.tif'),xmp=join(root,'frame.xmp');
  await writeFile(source,'raw');
  await writeFile(file,'grade');
  await writeFile(xmp,toSidecarXmp(null,{rating:2}));
  const frame={id:1,name:'frame.nef',source,stars:4,mark:'edit',choice:'grade',
    versions:{grade:{file,qa:{grade:{params:{exposure:20}}}}}};
  const project={id:'session',name:'Review',items:[frame]};
  return {root,frame,project,source,xmp,file};
}

test('XMP approval follows actual source and chosen bytes, not old recovery / delivery hashes',async t=>{
  const {root,frame,project,source,xmp,file}=await setup(t);
  frame.recovery={sourceSha256:await hash(source)};
  frame.delivery={engine:'grade',sourceSha256:await hash(file)};
  const plan=await planLightroomSync(project,{computeHash:true});
  assert.match(plan.planDigest,/^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(plan).includes(root),false);
  const dest=join(root,'out');
  const reject=async options=>{
    await assert.rejects(exportSidecarBundle(project,dest,{planDigest:plan.planDigest,...options}));
    await assert.rejects(stat(dest),{code:'ENOENT'});
  };
  await reject({includeLabel:true});
  await reject({mergeExisting:false});
  frame.stars=2;await reject();frame.stars=4;
  frame.versions.grade.qa.grade.params.exposure=15;await reject();
  frame.versions.grade.qa.grade.params.exposure=20;
  for(const path of [source,file,xmp]){
    const before=await readFile(path);
    await writeFile(path,Buffer.alloc(before.length,65));
    await reject();
    await writeFile(path,before);
  }
  const result=await exportSidecarBundle(project,dest,{planDigest:plan.planDigest});
  assert.equal(result.manifest.items[0].xmpSha256,plan.items[0].xmpSha256);
  assert.equal(result.manifest.items[0].versionSha256,await hash(file));
});

test('an unsafe adjacent sidecar is never silently counted as missing',async t=>{
  const {root,project,xmp}=await setup(t);
  for(const bad of ['','<!DOCTYPE root><x/>','not a sidecar','x'.repeat(262145)]){
    await writeFile(xmp,bad);
    const plan=await planLightroomSync(project,{computeHash:true});
    assert.equal(plan.existingCount,1);
    assert.equal(plan.warningCount,1);
    await assert.rejects(exportSidecarBundle(project,join(root,'blocked'),{planDigest:plan.planDigest}));
    assert.equal(await readFile(xmp,'utf8'),bad);
  }
});

test('explicit fresh export discloses local grading scope and leaves adjacent XMP alone',async t=>{
  const {root,frame,project,xmp}=await setup(t);
  frame.versions.grade.qa.grade.mask={scope:'subject'};
  const original='<!DOCTYPE root><x/>';
  await writeFile(xmp,original);
  const options={mergeExisting:false};
  const plan=await planLightroomSync(project,{...options,computeHash:true});
  assert.equal(plan.items[0].localGradeScope,'subject');
  assert.equal(plan.blocked,false);
  const {manifest,dir}=await exportSidecarBundle(project,join(root,'fresh'),{...options,planDigest:plan.planDigest});
  assert.equal(manifest.mergeExisting,false);
  assert.equal(manifest.items[0].localGradeScope,'subject');
  assert.doesNotMatch(await readFile(join(dir,'frame.xmp'),'utf8'),/DOCTYPE/);
  assert.equal(await readFile(xmp,'utf8'),original);
});

test('skipUnmergeable skips bad DTD, binds planDigest, refuses all-bad', async (t) => {
  const { root, frame, project, xmp } = await setup(t);
  const origXmp = await readFile(xmp, 'utf8');
  const badSrc = join(root, 'bad.nef'), badXmp = join(root, 'bad.xmp'), outDir = join(root, 'out');
  const badXml = '<!DOCTYPE xmp [<!ENTITY e "x">]><x:xmpmeta xmlns:x="adobe:ns:meta/"/>';
  await Promise.all([writeFile(badSrc, 'raw'), writeFile(badXmp, badXml)]);
  const bad = { ...frame, id: 2, source: badSrc, stars: 4, mark: 'edit', name:'bad.nef' };
  project.items.push(bad);
  const plan = await planLightroomSync(project, { computeHash: true, skipUnmergeable: true });
  assert.deepEqual([plan.total, plan.skippedCount, plan.blocked], [2, 1, false]);
  assert.equal(plan.items[1].skipped, true);
  assert.equal(plan.items[1].xmpSha256, undefined);
  assert.ok(plan.planDigest);
  const goodOnly = { ...project, items: [frame] };
  const pStrict = await planLightroomSync(goodOnly, { computeHash: true, skipUnmergeable: false });
  const pSkip = await planLightroomSync(goodOnly, { computeHash: true, skipUnmergeable: true });
  assert.notEqual(pStrict.planDigest, pSkip.planDigest);
  await assert.rejects(() => exportSidecarBundle(goodOnly, join(root, 'bad-bind'), { skipUnmergeable: false, planDigest: pSkip.planDigest }));
  await assert.rejects(() => exportSidecarBundle(project, join(root, 'bad-bind2'), { planDigest: plan.planDigest }));
  const { manifest } = await exportSidecarBundle(project, outDir, { skipUnmergeable: true, planDigest: plan.planDigest });
  assert.deepEqual([manifest.count, manifest.items.length, manifest.skipped.length], [1, 1, 1]);
  assert.equal(manifest.skipped[0].sidecarName, 'bad.xmp');
  await stat(join(outDir, 'frame.xmp'));
  await assert.rejects(() => stat(join(outDir, 'bad.xmp')), { code: 'ENOENT' });
  assert.deepEqual(await Promise.all([readFile(xmp, 'utf8'), readFile(badXmp, 'utf8')]), [origXmp, badXml]);
  const allBad = { ...project, items: [bad] };
  const badPlan = await planLightroomSync(allBad, { computeHash: true, skipUnmergeable: true });
  assert.deepEqual([badPlan.total, badPlan.skippedCount, badPlan.blocked], [1, 1, true]);
  await assert.rejects(() => exportSidecarBundle(allBad, join(root, 'out-bad'), { skipUnmergeable: true, planDigest: badPlan.planDigest }));
  await assert.rejects(() => stat(join(root, 'out-bad', 'bad.xmp')), { code: 'ENOENT' });
});
