"""Pack reviewed GLBs for web delivery without changing any mesh/accessor bytes.

Usage: python tools/optimize-gltf.py assets/models/*-detail.glb
Requires Pillow with WebP support. Normal maps use lossless WebP encoding. Existing JPEG maps use quality 94.
"""
import argparse
from contextlib import ExitStack
import hashlib
import io
import json
from pathlib import Path
import struct
import tempfile

from PIL import Image


def objects(doc, name):
    items = doc.get(name, [])
    if not isinstance(items, list):
        raise ValueError(f'{name} must be an array')
    for i, item in enumerate(items):
        if not isinstance(item, dict):
            raise ValueError(f'{name}[{i}] must be an object')
    return items


def integer(value, label, minimum=0):
    if type(value) is not int or value < minimum:
        raise ValueError(f'{label} must be an integer >= {minimum}')
    return value


def reference(items, index, label):
    if integer(index, label) >= len(items):
        raise ValueError(f'{label} index {index} out of range')
    return index


def unpack(data):
    """Read the single embedded buffer supported by this repacker."""
    if len(data) < 12:
        raise ValueError('Truncated GLB header')
    magic, version, total = struct.unpack_from('<4sII', data)
    if magic != b'glTF' or version != 2 or total != len(data):
        raise ValueError('Invalid GLB magic, version or total length')

    def chunk(offset, kind):
        if offset + 8 > total:
            raise ValueError(f'Missing {kind!r} chunk header at byte {offset}')
        size, tag = struct.unpack_from('<I4s', data, offset)
        end = offset + 8 + size
        if tag != kind or not size or size % 4 or end > total:
            raise ValueError(f'Invalid {kind!r} chunk type or length at byte {offset}')
        return data[offset + 8:end], end

    meta, offset = chunk(12, b'JSON')
    binary, end = chunk(offset, b'BIN\0')
    if end != total:
        raise ValueError('Unexpected data after BIN chunk')
    doc = json.loads(meta.decode('utf-8'))
    if not isinstance(doc, dict) or not isinstance(doc.get('asset'), dict) or doc['asset'].get('version') != '2.0':
        raise ValueError('Expected a glTF 2.0 JSON document')
    buffers = objects(doc, 'buffers')
    if len(buffers) != 1 or 'uri' in buffers[0]:
        raise ValueError('Expected only embedded buffers[0]')
    length = integer(buffers[0].get('byteLength'), 'buffers[0].byteLength', 1)
    if not 0 <= len(binary) - length <= 3 or any(binary[length:]):
        raise ValueError('buffers[0].byteLength does not match BIN chunk or padding')
    for i, view in enumerate(objects(doc, 'bufferViews')):
        label = f'bufferViews[{i}]'
        reference(buffers, view.get('buffer'), label + '.buffer')
        start = integer(view.get('byteOffset', 0), label + '.byteOffset')
        size = integer(view.get('byteLength'), label + '.byteLength', 1)
        if start + size > length:
            raise ValueError(f'{label} exceeds buffers[0].byteLength')
        if 'byteStride' in view:
            stride = integer(view['byteStride'], label + '.byteStride', 4)
            if stride > 252 or stride % 4:
                raise ValueError(f'{label}.byteStride must be a multiple of 4 up to 252')
    return doc, binary


def validate_geometry(doc, image_views):
    """Ensure referenced geometry fits its views before moving or recoding them."""
    views = doc.get('bufferViews', [])
    accessors = objects(doc, 'accessors')
    materials = objects(doc, 'materials')
    widths = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}
    dimensions = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT2': 2, 'MAT3': 3, 'MAT4': 4}

    def check_range(item, label, count, width, size, padding=0):
        index = reference(views, item.get('bufferView'), label + '.bufferView')
        if index in image_views:
            raise ValueError(f'{label} shares image bufferViews[{index}]')
        start = integer(item.get('byteOffset', 0), label + '.byteOffset')
        if start % width or (views[index].get('byteOffset', 0) + start) % width:
            raise ValueError(f'{label}.byteOffset is misaligned in bufferViews[{index}]')
        stride = views[index].get('byteStride', size)
        if stride < size or start + (count - 1) * stride + size - padding > views[index]['byteLength']:
            raise ValueError(f'{label} exceeds bufferViews[{index}]')

    for i, accessor in enumerate(accessors):
        label = f'accessors[{i}]'
        count = integer(accessor.get('count'), label + '.count', 1)
        kind = accessor.get('type')
        width = widths.get(integer(accessor.get('componentType'), label + '.componentType'))
        if not width or not isinstance(kind, str) or kind not in dimensions:
            raise ValueError(f'{label} has invalid type or componentType')
        size = width * dimensions[kind]
        padding = 0
        if kind.startswith('MAT'):
            # Each column is aligned to four bytes. The last can omit trailing padding.
            padding = -size % 4
            size = (size + padding) * dimensions[kind]
        if 'bufferView' in accessor:
            check_range(accessor, label, count, width, size, padding)
        elif 'byteOffset' in accessor:
            raise ValueError(f'{label}.byteOffset requires a bufferView')
        if 'sparse' in accessor:
            sparse = accessor['sparse']
            if not isinstance(sparse, dict) or not all(isinstance(sparse.get(k), dict) for k in ('indices', 'values')):
                raise ValueError(f'{label}.sparse requires indices and values')
            n = integer(sparse.get('count'), label + '.sparse.count', 1)
            component = integer(sparse['indices'].get('componentType'), label + '.sparse.indices.componentType')
            if n > count or component not in (5121, 5123, 5125):
                raise ValueError(f'{label}.sparse has invalid count or index type')
            check_range(sparse['indices'], label + '.sparse.indices', n, widths[component], widths[component])
            check_range(sparse['values'], label + '.sparse.values', n, width, size, padding)

    for i, mesh in enumerate(objects(doc, 'meshes')):
        label = f'meshes[{i}].primitives'
        primitives = mesh.get('primitives')
        if not isinstance(primitives, list) or not primitives:
            raise ValueError(f'{label} must be a non-empty array')
        for j, primitive in enumerate(primitives):
            part = f'{label}[{j}]'
            if not isinstance(primitive, dict) or not isinstance(primitive.get('attributes'), dict):
                raise ValueError(f'{part}.attributes must be an object')
            for field, items in [('indices', accessors), ('material', materials)]:
                if field in primitive:
                    reference(items, primitive[field], f'{part}.{field}')
            for name, index in primitive['attributes'].items():
                reference(accessors, index, f'{part}.attributes.{name}')
            for k, target in enumerate(objects(primitive, 'targets')):
                for name, index in target.items():
                    reference(accessors, index, f'{part}.targets[{k}].{name}')


def pack(original, limit):
    doc, binary = unpack(original)
    views = doc.get('bufferViews', [])
    images = objects(doc, 'images')
    textures = objects(doc, 'textures')
    samplers = objects(doc, 'samplers')
    image_views = {reference(views, image.get('bufferView'), f'images[{i}].bufferView')
                   for i, image in enumerate(images)}
    validate_geometry(doc, image_views)
    for i, texture in enumerate(textures):
        reference(images, texture.get('source'), f'textures[{i}].source')
        if 'sampler' in texture:
            reference(samplers, texture['sampler'], f'textures[{i}].sampler')
        if not isinstance(texture.get('extensions', {}), dict):
            raise ValueError(f'textures[{i}].extensions must be an object')
    normal_sources = set()
    for i, material in enumerate(doc.get('materials', [])):
        pbr = material.get('pbrMetallicRoughness', {})
        if not isinstance(pbr, dict):
            raise ValueError(f'materials[{i}].pbrMetallicRoughness must be an object')
        for key in ('normalTexture', 'occlusionTexture', 'emissiveTexture', 'baseColorTexture', 'metallicRoughnessTexture'):
            props = pbr if key in ('baseColorTexture', 'metallicRoughnessTexture') else material
            if key in props:
                info = props[key]
                index = reference(textures, info.get('index') if isinstance(info, dict) else None,
                                  f'materials[{i}].{key}.index')
                if key == 'normalTexture':
                    normal_sources.add(textures[index]['source'])

    def content(view, data):
        start = view.get('byteOffset', 0)
        return data[start:start + view['byteLength']]

    parts = [content(v, binary) for v in views]
    for index, image in enumerate(images):
        view = image['bufferView']
        try:
            with Image.open(io.BytesIO(parts[view])) as texture, io.BytesIO() as encoded:
                texture.thumbnail((limit, limit), Image.Resampling.LANCZOS)
                texture.save(encoded, format='WEBP', quality=94, lossless=index in normal_sources, method=4)
                parts[view] = encoded.getvalue()
        except (OSError, ValueError, Image.DecompressionBombError) as exc:
            raise ValueError(f'images[{index}] bufferViews[{view}]: {exc}') from exc
        image['mimeType'] = 'image/webp'
    for texture in textures:
        texture.setdefault('extensions', {})['EXT_texture_webp'] = {'source': texture.pop('source')}
    if textures:
        for key in ('extensionsUsed', 'extensionsRequired'):
            names = doc.get(key, [])
            if not isinstance(names, list) or not all(isinstance(name, str) for name in names):
                raise ValueError(f'{key} must be an array of strings')
            doc[key] = list(dict.fromkeys([*names, 'EXT_texture_webp']))
    packed = bytearray()
    for view, part in zip(views, parts):
        packed += bytes(-len(packed) % 4)
        view['byteOffset'], view['byteLength'], view['buffer'] = len(packed), len(part), 0
        packed += part
    packed += bytes(-len(packed) % 4)
    doc['buffers'] = [{'byteLength': len(packed)}]
    meta = json.dumps(doc, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode()
    meta += b' ' * (-len(meta) % 4)
    result = (struct.pack('<4sIII4s', b'glTF', 2, 28 + len(meta) + len(packed), len(meta), b'JSON') +
              meta + struct.pack('<I4s', len(packed), b'BIN\0') + packed)
    check, new_binary = unpack(result)
    if any(doc.get(key) != check.get(key) for key in ('accessors', 'meshes')):
        raise ValueError('Geometry metadata changed')
    geometry_hash = hashlib.sha256()
    for i, view in enumerate(check['bufferViews']):
        if i not in image_views:
            if parts[i] != content(view, new_binary):
                raise ValueError(f'Geometry changed in bufferViews[{i}]')
            geometry_hash.update(parts[i])
    return result, {'bytes': len(result), 'original_bytes': len(original), 'texture_max_dimension': limit,
                    'texture_format': 'webp', 'geometry_sha256': geometry_hash.hexdigest()}


def stage(target, data, cleanup):
    if target.exists() and not target.is_file():
        raise ValueError(f'{target}: expected a regular file')
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix='.glb-', suffix='.tmp', delete=False) as stream:
        temp = Path(stream.name)
        cleanup.callback(temp.unlink, missing_ok=True)
        if stream.write(data) != len(data):
            raise OSError(f'{target}: incomplete write')
    temp.chmod(target.stat().st_mode & 0o777 if target.exists() else 0o644)
    return temp


def atomic_write(target, data):
    with ExitStack() as cleanup:
        stage(target, data, cleanup).replace(target)


def optimize(source, limit, *, write=atomic_write):
    suffix = '-detail.glb'
    if not source.name.endswith(suffix):
        raise ValueError(f'{source}: expected a {suffix} filename')
    target = source.with_name(source.name[:-len(suffix)] + '-web.glb')
    if target.exists() and target.samefile(source):
        raise ValueError(f'{source}: output {target} refers to the same file')
    if limit <= 0:
        raise ValueError(f'{source}: --max-texture must be positive')
    try:
        result, delivery = pack(source.read_bytes(), limit)
    except (ValueError, OSError) as exc:
        raise ValueError(f'{source}: {exc}') from exc
    write(target, result)
    return target, delivery


def publish(sources, limit, manifest_path):
    try:
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        entries = [*manifest['shops'].values(), manifest['island']]
        if not all(isinstance(entry['model_url'], str) for entry in entries):
            raise ValueError('Expected string model_url')
    except (ValueError, KeyError, TypeError, AttributeError) as exc:
        raise ValueError(f'{manifest_path}: invalid manifest: {exc}') from exc

    # Validate the whole batch before publishing even its first member.
    pending = {}
    reports = []
    with ExitStack() as cleanup:
        def queue(target, data):
            if target in pending or (target.exists() and any(
                    path.exists() and target.samefile(path) for path in [*sources, *pending])):
                raise ValueError(f'{target}: duplicate output or input collision')
            pending[target] = stage(target, data, cleanup)

        for source in sources:
            target, delivery = optimize(source, limit, write=queue)
            for entry in entries:
                url = entry['model_url']
                name = Path(url).name
                if name in (source.name, target.name):
                    entry['model_url'] = url[:-len(name)] + target.name
                    entry['delivery'] = delivery
            reports.append((source, delivery))
        queue(manifest_path, (json.dumps(manifest, ensure_ascii=False, indent=2, allow_nan=False) + '\n').encode())
        for target, temp in pending.items():
            temp.replace(target)
    for source, delivery in reports:
        percent = round((1 - delivery['bytes'] / delivery['original_bytes']) * 100)
        print(source.name, delivery['original_bytes'], '->', delivery['bytes'], f'({percent}% smaller)')


if __name__ == '__main__':
    args = argparse.ArgumentParser()
    args.add_argument('sources', nargs='+', type=Path)
    args.add_argument('--max-texture', type=int, default=2048)
    args.add_argument('--manifest', type=Path, default=Path('assets/models/manifest.json'))
    options = args.parse_args()
    try:
        publish(options.sources, options.max_texture, options.manifest)
    except (ValueError, OSError) as error:
        args.error(str(error))
