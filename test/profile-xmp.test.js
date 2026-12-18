import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { toXmp, fromXmp, exportRecipe, parseRecipe } from '../src/xmp.js';
import { ProfileStore } from '../studio/profile.js';
import { serve } from '../studio/server.js';
import { run } from '../cli.js';

test('XMP converter round-trips global and HSL saturation settings safely', () => {
  const input = {
    exposure: 35, contrast: 12, highlights: -28, shadows: 24,
    whites: 10, blacks: -8, temperature: 14, tint: -5,
    vibrance: 18, saturation: -4, cyan: -12, orange: 9, blue: -6
  };
  const xml = toXmp(input, { name: 'Airshow <Backlit> & "Clean"', group: 'ShibaRAW' });
  assert.ok(xml.includes('crs:Exposure2012="+0.35"'));
  assert.ok(xml.includes('crs:SaturationAdjustmentAqua="-12"'));
  assert.ok(xml.includes('Airshow &lt;Backlit&gt; &amp; &quot;Clean&quot;'));

  const parsed = fromXmp(xml);
  assert.equal(parsed.name, 'Airshow <Backlit> & "Clean"');
  for (const [k, v] of Object.entries(input)) {
    assert.equal(parsed.params[k], v, 'mismatch on ' + k);
  }

  const monoXml = toXmp({ mono: 100, contrast: 20 }, { name: 'Mono Look' });
  assert.ok(monoXml.includes('crs:ConvertToGrayscale="True"'));
  assert.equal(fromXmp(monoXml).params.mono, 100);

  // Reject DTD / XXE and non-CRS XML.
  assert.throws(() => fromXmp('<!DOCTYPE x [<!ENTITY a "b">]><x crs:Exposure2012="0"/>'), /DTD/);
  assert.throws(() => fromXmp('<hello>world</hello>'), /Camera Raw/);
});

test('Community recipe v2 validates schema, supports v1 and blocks unsafe fields', () => {
  const v2 = exportRecipe({
    name: '航展自然通透', author: 'ShibaInuEZIO', genre: 'airshow',
    denoiser: 'refine', cameraNotes: 'Nikon Z f 400mm',
    qa: { maxDelta: 3, minEdge: 82, maxEdge: 118, maxChromaDelta: 1.2 },
    params: { exposure: 12, shadows: 20, highlights: -24 }
  });
  assert.equal(v2.format, 'ShibaRAW-recipe');
  assert.equal(v2.schemaVersion, 2);
  assert.deepEqual(parseRecipe(v2), v2);

  // Backward-compatible with v1 ShibaRAW-color JSON.
  const v1 = parseRecipe({ format: 'ShibaRAW-color', version: 1, params: { contrast: 15 } });
  assert.equal(v1.params.contrast, 15);

  // Reject unknown executable keys or external URLs.
  assert.throws(() => parseRecipe({ ...v2, script: 'rm -rf /' }), /未允许/);
  assert.throws(() => parseRecipe({ ...v2, cameraNotes: 'https://evil.example/x' }), /不合法/);
});

test('Recipes reject missing parameters, unsafe nested data and unsupported XMP', () => {
  const recipe = exportRecipe({ params: { exposure: 8 } });
  assert.equal(recipe.license, undefined);
  assert.throws(() => parseRecipe({ ...recipe, params: undefined }));
  assert.throws(() => parseRecipe({ ...recipe, qa: { minEdge: 80, script: 'bad' } }));
  assert.throws(() => parseRecipe({ ...recipe, denoiser: 'unlisted' }));
  assert.throws(() => parseRecipe({ format: 'ShibaRAW-color', version: 1, params: { contrast: 1 }, script: 'bad' }));
  assert.throws(() => fromXmp('<rdf:Description crs:Unrecognized="1"/>'));
  assert.equal(fromXmp("<rdf:Description crs:Exposure2012='-0.33'/>").params.exposure,-33);
});

test('ProfileStore persists style profiles with backup and serves Studio HTTP + CLI XMP', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'shiba-prof-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = new ProfileStore(root);
  const p1 = store.save({ name: '航展纪实', genre: 'airshow', denoiser: 'refine', params: { exposure: 15, shadows: 22 } });
  assert.equal(store.list().length, 1);
  // Updating same name updates in place and writes backup.
  const p1Updated = store.save({ name: '航展纪实', genre: 'airshow', denoiser: 'guided', params: { exposure: 18, shadows: 20 } });
  assert.equal(p1Updated.id, p1.id);
  assert.equal(store.list().length, 1);
  const bak = JSON.parse(await readFile(join(root, 'profiles.json.bak'), 'utf8'));
  assert.equal(bak.profiles[0].params.exposure, 15);

  // Export & re-import bundle.
  const bundle = store.exportBundle(p1.id, { author: 'Tonyfzd' });
  assert.equal(bundle.author, 'Tonyfzd');
  const imported = store.importBundle({ ...bundle, name: '航展副本' });
  assert.equal(store.list().length, 2);
  store.remove(imported.id);
  assert.equal(store.list().length, 1);

  // CLI xmp-export / xmp-import round trip without overwriting.
  const recipeFile = join(root, 'look.json');
  const xmpFile = join(root, 'look.xmp');
  const roundFile = join(root, 'round.json');
  await writeFile(recipeFile, JSON.stringify(bundle, null, 2));
  await run(['xmp-export', recipeFile, xmpFile]);
  await assert.rejects(run(['xmp-export', recipeFile, xmpFile]), /EEXIST/);
  await run(['xmp-import', xmpFile, roundFile]);
  const roundTrip = JSON.parse(await readFile(roundFile, 'utf8'));
  assert.equal(roundTrip.params.exposure, 18);
  assert.equal(roundTrip.params.shadows, 20);

  // Studio HTTP /profiles, /xmp.js, saveProfile and deleteProfile.
  const { server, url } = await serve(root, { port: 0 });
  t.after(() => server.close());
  assert.equal((await fetch(url + '/xmp.js')).status, 200);
  const listBefore = await (await fetch(url + '/profiles')).json();
  assert.equal(listBefore.profiles.length, 1);
  const post = body => fetch(url + '/action', {
    method: 'POST', headers: { origin: url, 'X-Studio': 'local' }, body: JSON.stringify(body)
  });
  const saveRes = await (await post({ op: 'saveProfile', profile: { name: '日落人像', denoiser: 'local', params: { temperature: 16, highlights: -18 } } })).json();
  assert.equal(saveRes.profile.name, '日落人像');
  const state = await (await fetch(url + '/state')).json();
  assert.equal(state.profiles.length, 2);
  assert.equal((await post({ op: 'deleteProfile', profileId: saveRes.profile.id })).status, 200);
  const listAfter = await (await fetch(url + '/profiles')).json();
  assert.equal(listAfter.profiles.length, 1);
});
