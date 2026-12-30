// Texture packing and a body-only LOD. Facial topology, UVs and all morph targets are preserved.
const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module');

function outputPaths(source) {
  if (!source) throw new Error('Usage: node tools/pack-character.cjs <model.glb|model.gltf>');
  const {dir, name, ext} = path.parse(source);
  if (!name || !['.glb', '.gltf'].includes(ext.toLowerCase())) {
    throw new Error(`Expected a .glb or .gltf model: ${source}`);
  }
  const files = {
    web: path.join(dir, name + '-web.glb'),
    lite: path.join(dir, name + '-lite.glb'),
    report: path.join(dir, name + '-delivery.json'),
  };

  // Check every destination before the first write, including existing links.
  const seen = new Map();
  for (const file of [source, ...Object.values(files)]) {
    const stat = fs.statSync(file, {bigint: true, throwIfNoEntry: file === source});
    if (!stat) {
      if (fs.lstatSync(file, {throwIfNoEntry: false})) throw new Error(`Broken output link: ${file}`);
      continue;
    }
    if (!stat.isFile()) throw new Error(`Expected a regular file: ${file}`);
    const id = `${stat.dev}:${stat.ino}`;
    if (seen.has(id)) throw new Error(`File collision: ${file} and ${seen.get(id)}`);
    seen.set(id, file);
  }
  return files;
}

function defaultRuntime() {
  const runtime=createRequire(path.join(process.env.EMC_MODEL_TOOLS||path.join(require('node:os').tmpdir(),'emc-model-optimization'),'package.json'));
  return runtime;
}

async function packCharacter(source, runtime) {
  const files = outputPaths(source);
  runtime ??= defaultRuntime();
  const {NodeIO} = runtime('@gltf-transform/core');
  const {ALL_EXTENSIONS} = runtime('@gltf-transform/extensions');
  const {dedup, weld, prune, textureCompress, simplifyPrimitive} = runtime('@gltf-transform/functions');
  const {MeshoptSimplifier} = runtime('meshoptimizer');
  const sharp = runtime('sharp');
  await MeshoptSimplifier.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const outputs = [];
  for (const lite of [false, true]) {
    const doc = await io.read(source);
    await doc.transform(dedup(), weld());
    if (lite) {
      for (const mesh of doc.getRoot().listMeshes()) {
        for (const prim of mesh.listPrimitives()) {
          if (!prim.listTargets().length) {
            simplifyPrimitive(prim, {simplifier: MeshoptSimplifier, ratio: .50, error: .001, lockBorder: true});
          }
        }
      }
    }
    const limit = lite ? 1024 : 2048;
    await doc.transform(prune(), textureCompress({
      encoder: sharp, targetFormat: 'webp', resize: [limit, limit], quality: 96,
    }));
    const target = lite ? files.lite : files.web;
    await io.write(target, doc);
    const meshes = doc.getRoot().listMeshes();
    const face = meshes.find(m => m.listPrimitives().some(p => p.listTargets().length));
    const report = {
      model_url: target.split(path.sep).join('/'),
      bytes: fs.statSync(target).size,
      triangles: meshes.reduce((s, m) => s + m.listPrimitives().reduce((a, p) => a + p.getIndices().getCount() / 3, 0), 0),
      morphs: face.listPrimitives()[0].listTargets().length,
      face_vertices: face.listPrimitives().reduce((n, p) => n + p.getAttribute('POSITION').getCount(), 0),
      bones: doc.getRoot().listSkins()[0].listJoints().length,
      texture_limit: limit,
    };
    outputs.push(report);
    console.log(report);
  }
  fs.writeFileSync(files.report, JSON.stringify(outputs, null, 2) + '\n');
}

module.exports = {outputPaths, packCharacter};
if (require.main === module) {
  packCharacter(process.argv[2]).catch(e=>{console.error(e.message);process.exitCode=1;});
}
