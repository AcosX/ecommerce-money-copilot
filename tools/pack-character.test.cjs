// Run with node --test. For the round trip, run from the directory with the packing dependencies.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {createRequire} = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {outputPaths, packCharacter} = require('./pack-character.cjs');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '模型.glb 测试 '));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

for (const ext of ['.glb', '.GLB', '.gltf', '.GLTF']) {
  test(`only the last extension is replaced for ${ext}`, t => {
    const dir = workspace(t);
    const base = path.join(dir, '样 本.glb.v1');
    fs.writeFileSync(base + ext, 'in');
    assert.deepEqual(outputPaths(base + ext), {
      web: base + '-web.glb',
      lite: base + '-lite.glb',
      report: base + '-delivery.json',
    });
  });
}

test('rejects missing and unsupported filenames', () => {
  assert.throws(() => outputPaths(), /Usage/);
  assert.throws(() => outputPaths('a.glb/b.txt'), /Expected/);
});

for (const kind of ['hardlink', 'symlink']) {
  for (const key of ['web', 'lite', 'report']) {
    test(`${kind} to input at ${key} stops the entire pack before loading dependencies`, async t => {
      const dir = workspace(t);
      const source = path.join(dir, '角色.glb');
      fs.writeFileSync(source, 'in');
      const target = outputPaths(source)[key];
      try {
        if (kind === 'hardlink') fs.linkSync(source, target);
        else fs.symlinkSync(source, target);
      } catch (e) {
        if (['EPERM', 'ENOSYS', 'EOPNOTSUPP'].includes(e.code)) return t.skip(e.code);
        throw e;
      }
      await assert.rejects(packCharacter(source, () => assert.fail('Unexpected dependency load')), /File collision/);
      assert.equal(fs.readFileSync(source, 'utf8'), 'in');
      assert.equal(fs.readdirSync(dir).length, 2);
    });
  }
}

test('preflights collisions between outputs', t => {
  const source = path.join(workspace(t), '样 本.gltf');
  fs.writeFileSync(source, 'in');
  const {web, report} = outputPaths(source);
  fs.writeFileSync(web, 'old');
  fs.linkSync(web, report);
  assert.throws(() => outputPaths(source), /File collision/);
  assert.equal(fs.readFileSync(web, 'utf8'), 'old');
});

test('a dangling report link cannot redirect writes to a future model', t => {
  const source = path.join(workspace(t), '样 本.glb');
  fs.writeFileSync(source, 'in');
  const {web, report} = outputPaths(source);
  try {
    fs.symlinkSync(web, report);
  } catch (e) {
    if (['EPERM', 'ENOSYS', 'EOPNOTSUPP'].includes(e.code)) return t.skip(e.code);
    throw e;
  }
  assert.throws(() => outputPaths(source), /Broken output link/);
  assert.equal(fs.existsSync(web), false);
});

function model(Document) {
  const doc = new Document();
  const buffer = doc.createBuffer('base');
  function data(type, array) {
    return doc.createAccessor().setBuffer(buffer).setType(type).setArray(array);
  }
  const morph = doc.createPrimitiveTarget().setAttribute('POSITION',
    data('VEC3', new Float32Array([0,0,0, 0,0,0, 0,0,.05])));
  const primitive = doc.createPrimitive()
    .setAttribute('POSITION', data('VEC3', new Float32Array([0,0,0, 1,0,0, 0,1,0])))
    .setAttribute('JOINTS_0', data('VEC4', new Uint16Array(12)))
    .setAttribute('WEIGHTS_0', data('VEC4', new Float32Array([1,0,0,0, 1,0,0,0, 1,0,0,0])))
    .setIndices(data('SCALAR', new Uint16Array([0,1,2]))).addTarget(morph);
  const mesh = doc.createMesh('face').addPrimitive(primitive).setWeights([0]);
  const joint = doc.createNode('bone');
  const actor = doc.createNode('actor').setMesh(mesh).setSkin(doc.createSkin().addJoint(joint));
  doc.createScene().addChild(joint).addChild(actor);
  return doc;
}

const runtime = createRequire(path.resolve('package.json'));
function dependenciesAvailable() {
  try {
    for (const name of ['@gltf-transform/core', '@gltf-transform/extensions',
      '@gltf-transform/functions', 'sharp', 'meshoptimizer']) runtime.resolve(name);
    return true;
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return false;
    throw error;
  }
}

for (const ext of ['.glb', '.GLB', '.gltf']) {
  test(`pack and reopen both variants without modifying ${ext} input`, async t => {
    if (!dependenciesAvailable()) return t.skip('Install the character packing dependencies for this round trip');
    const {Document, NodeIO} = runtime('@gltf-transform/core');
    const io = new NodeIO().registerExtensions(runtime('@gltf-transform/extensions').ALL_EXTENSIONS);
    const dir = workspace(t);
    const source = path.join(dir, '样 本' + ext);
    if (ext === '.gltf') await io.write(source, model(Document));
    else fs.writeFileSync(source, await io.writeBinary(model(Document)));
    const originals = fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name))]);
    await packCharacter(source, runtime);
    for (const [name, contents] of originals) assert.deepEqual(fs.readFileSync(path.join(dir, name)), contents);
    const report = JSON.parse(fs.readFileSync(path.join(dir, '样 本-delivery.json'), 'utf8'));
    assert.equal(report.length, 2);
    for (const [i, variant] of ['web', 'lite'].entries()) {
      const file = path.join(dir, `样 本-${variant}.glb`);
      assert.equal(report[i].model_url, file.split(path.sep).join('/'));
      assert.equal(report[i].bytes, fs.statSync(file).size);
      const root = (await io.read(file)).getRoot();
      const face = root.listMeshes()[0].listPrimitives()[0];
      assert.equal(face.getIndices().getCount(), 3);
      assert.equal(face.listTargets().length, 1);
      assert.equal(root.listSkins()[0].listJoints().length, 1);
    }
  });
}
