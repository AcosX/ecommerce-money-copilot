"""Run with python -m unittest discover -s tools (requires Pillow with WebP)."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from PIL import Image

SCRIPT = Path(__file__).resolve().with_name('optimize-gltf.py')
SPEC = importlib.util.spec_from_file_location('optimize_gltf', SCRIPT)
gltf = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gltf)


def triangle():
    with Image.new('RGB', (4, 4), (20, 80, 120)) as image, io.BytesIO() as stream:
        image.save(stream, format='PNG')
        png = stream.getvalue()
    padded = png + bytes(-len(png) % 4)
    uv = struct.pack('<6f', 0, 0, 1, 0, 0, 1)
    vertices = struct.pack('<9f', 0, 0, 0, 1, 0, 0, 0, 1, 0)
    binary = padded + uv + vertices
    doc = {
        'asset': {'version': '2.0'},
        'buffers': [{'byteLength': len(binary)}],
        'bufferViews': [
            {'buffer': 0, 'byteLength': len(png)},
            {'buffer': 0, 'byteOffset': len(padded), 'byteLength': len(uv), 'target': 34962},
            {'buffer': 0, 'byteOffset': len(padded) + len(uv), 'byteLength': len(vertices), 'target': 34962},
        ],
        'accessors': [
            {'bufferView': 1, 'componentType': 5126, 'count': 3, 'type': 'VEC2'},
            {'bufferView': 2, 'componentType': 5126, 'count': 3, 'type': 'VEC3',
             'min': [0, 0, 0], 'max': [1, 1, 0]},
        ],
        'images': [{'mimeType': 'image/png', 'bufferView': 0}],
        'textures': [{'source': 0}],
        'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}}}],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 1, 'TEXCOORD_0': 0}, 'material': 0}]}],
        'nodes': [{'mesh': 0}], 'scenes': [{'nodes': [0]}], 'scene': 0,
    }
    return doc, binary


def encode(doc, binary):
    meta = json.dumps(doc, separators=(',', ':')).encode()
    meta += b' ' * (-len(meta) % 4)
    return (struct.pack('<4sIII4s', b'glTF', 2, 28 + len(meta) + len(binary), len(meta), b'JSON') +
            meta + struct.pack('<I4s', len(binary), b'BIN\0') + binary)


class OptimizeTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix='模型.glb 测试 ')
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.source = self.root / '样 本-detail.glb'
        self.target = self.root / '样 本-web.glb'
        self.manifest = self.root / 'manifest.json'
        self.doc, self.binary = triangle()
        self.original = encode(self.doc, self.binary)
        self.source.write_bytes(self.original)
        self.target.write_bytes(self.original)
        self.manifest.write_text(json.dumps({
            'shops': {'1': {'model_url': 'assets/other.glb'}},
            'island': {'model_url': 'assets/' + self.source.name},
        }), encoding='utf-8')

    def snapshot(self):
        return {path.name: path.read_bytes() for path in self.root.iterdir()}

    def cli(self, *sources, optimized=False):
        return subprocess.run(
            [sys.executable, '-B', '-X', 'utf8', *(['-O'] if optimized else []),
             str(SCRIPT), *(s.name for s in sources), '--manifest', self.manifest.name, '--max-texture', '2'],
            cwd=self.root, capture_output=True, encoding='utf-8', timeout=30,
        )

    def reject(self, data, expected):
        self.source.write_bytes(data)
        before = self.snapshot()
        with self.assertRaises(ValueError) as error:
            gltf.optimize(self.source, 2)
        self.assertIn(self.source.name, str(error.exception))
        self.assertIn(expected, str(error.exception))
        self.assertEqual(self.snapshot(), before)

    def test_valid_round_trip(self):
        for optimized in (False, True):
            with self.subTest(optimized=optimized):
                result = self.cli(self.source, optimized=optimized)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.source.read_bytes(), self.original)
                self.assertEqual(len(self.snapshot()), 3)
                data = self.target.read_bytes()
                doc, binary = gltf.unpack(data)
                for key in ('meshes', 'accessors'):
                    self.assertEqual(doc[key], self.doc[key])
                self.assertEqual(binary[-60:], self.binary[-60:])
                self.assertEqual(doc['textures'][0]['extensions']['EXT_texture_webp']['source'], 0)
                self.assertEqual(doc['images'][0]['mimeType'], 'image/webp')
                with Image.open(io.BytesIO(binary[:doc['bufferViews'][0]['byteLength']])) as image:
                    self.assertEqual((image.format, image.size), ('WEBP', (2, 2)))
                manifest = json.loads(self.manifest.read_bytes())
                self.assertEqual(manifest['shops']['1'], {'model_url': 'assets/other.glb'})
                self.assertEqual(manifest['island']['model_url'], 'assets/' + self.target.name)
                delivery = manifest['island']['delivery']
                self.assertEqual(delivery['bytes'], len(data))
                self.assertEqual(delivery['geometry_sha256'], hashlib.sha256(self.binary[-60:]).hexdigest())

    def test_cli_wrong_suffix_and_truncation(self):
        wrong = self.root / 'other.glb'
        wrong.write_bytes(self.original)
        self.source.write_bytes(self.original[:-4])
        for optimized in (False, True):
            for source, expected in [(wrong, '-detail.glb'), (self.source, 'length')]:
                with self.subTest(optimized=optimized, source=source.name):
                    before = self.snapshot()
                    result = self.cli(source, optimized=optimized)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(source.name, result.stderr)
                    self.assertIn(expected, result.stderr)
                    self.assertNotIn('Traceback', result.stderr)
                    self.assertEqual(self.snapshot(), before)

    def check_alias(self, link):
        self.target.unlink()
        try:
            link(self.source)
        except (NotImplementedError, PermissionError) as exc:
            self.skipTest(str(exc))
        before = self.snapshot()
        for optimized in (False, True):
            result = self.cli(self.source, optimized=optimized)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('same file', result.stderr)
            self.assertTrue(self.source.samefile(self.target))
            self.assertEqual(self.snapshot(), before)

    def test_symlink(self):
        self.check_alias(self.target.symlink_to)

    def test_hardlink(self):
        self.check_alias(self.target.hardlink_to)

    def test_glb_envelope(self):
        raw = self.original
        offset = 20 + struct.unpack_from('<I', raw, 12)[0]
        self.reject(raw[:9], 'header')
        self.reject(raw[:-4], 'length')
        for pos, replacement, expected in [
            (0, b'bad!', 'magic'), (4, 1, 'version'), (8, len(raw) + 1, 'length'),
            (12, len(raw), 'JSON'), (12, 3, 'JSON'), (16, b'bad!', 'JSON'),
            (20, b'!', 'Expecting'), (offset, len(self.binary) + 4, 'BIN'),
            (offset, len(self.binary) - 4, 'BIN'), (offset + 4, b'bad!', 'BIN'),
        ]:
            with self.subTest(pos=pos, replacement=replacement):
                data = bytearray(raw)
                if isinstance(replacement, int):
                    replacement = struct.pack('<I', replacement)
                data[pos:pos + len(replacement)] = replacement
                self.reject(bytes(data), expected)
        for end in (16, offset, offset + 4):
            self.reject(raw[:8] + struct.pack('<I', end) + raw[12:end], 'header')

    def test_view_bounds_and_references(self):
        for name, i, key, value in [
            ('buffers', 0, 'byteLength', len(self.binary) - 4),
            ('buffers', 0, 'byteLength', len(self.binary) + 1),
            ('buffers', 0, 'uri', 'x'),
            ('bufferViews', 2, 'buffer', 1), ('bufferViews', 1, 'buffer', False),
            ('bufferViews', 2, 'byteOffset', -1), ('bufferViews', 1, 'byteOffset', 1.5),
            ('bufferViews', 2, 'byteLength', 0), ('bufferViews', 2, 'byteLength', 40),
            ('bufferViews', 1, 'byteStride', 5),
            ('images', 0, 'bufferView', -1), ('images', 0, 'bufferView', 3),
            ('textures', 0, 'source', -1), ('textures', 0, 'source', None),
            ('textures', 0, 'sampler', 0),
            ('materials', 0, 'normalTexture', {'index': 1}),
            ('accessors', 1, 'bufferView', 3), ('accessors', 1, 'bufferView', 0),
            ('accessors', 1, 'byteOffset', -4), ('accessors', 1, 'count', 4),
            ('accessors', 0, 'byteOffset', 1), ('bufferViews', 1, 'byteOffset', 1),
            ('meshes', 0, 'primitives', [{'attributes': {'POSITION': -1}}]),
        ]:
            with self.subTest(name=name, key=key, value=value):
                doc, binary = triangle()
                doc[name][i][key] = value
                self.reject(encode(doc, binary), f'{name}[{i}]')

    def test_view_cannot_extend_into_padding(self):
        self.doc['buffers'][0]['byteLength'] -= 1
        self.reject(encode(self.doc, self.binary), 'bufferViews[2]')

    def test_last_matrix_column_can_omit_padding(self):
        self.doc['accessors'].append({'bufferView': 3, 'componentType': 5121, 'count': 1, 'type': 'MAT3'})
        self.doc['bufferViews'].append({'buffer': 0, 'byteOffset': len(self.binary), 'byteLength': 11})
        self.doc['buffers'][0]['byteLength'] += 11
        self.source.write_bytes(encode(self.doc, self.binary + bytes(12)))
        gltf.optimize(self.source, 2)
        doc, _ = gltf.unpack(self.target.read_bytes())
        self.assertEqual(doc['bufferViews'][3]['byteLength'], 11)

    def test_sparse_values_must_fit_their_view(self):
        self.doc['accessors'][1]['sparse'] = {
            'count': 1, 'indices': {'bufferView': 3, 'componentType': 5121}, 'values': {'bufferView': 4},
        }
        self.doc['bufferViews'].extend([
            {'buffer': 0, 'byteOffset': len(self.binary), 'byteLength': 1},
            {'buffer': 0, 'byteOffset': len(self.binary) + 4, 'byteLength': 12},
        ])
        self.doc['buffers'][0]['byteLength'] += 16
        binary = self.binary + bytes(16)
        self.source.write_bytes(encode(self.doc, binary))
        gltf.optimize(self.source, 2)
        self.doc['bufferViews'][4]['byteLength'] -= 1
        self.reject(encode(self.doc, binary), 'accessors[1].sparse.values')

    def test_invalid_second_input_does_not_publish_first(self):
        second = self.root / 'next-detail.glb'
        self.doc['bufferViews'][2]['byteLength'] += 4
        second.write_bytes(encode(self.doc, self.binary))
        before = self.snapshot()
        result = self.cli(self.source, second, optimized=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(second.name, result.stderr)
        self.assertIn('bufferViews[2]', result.stderr)
        self.assertEqual(self.snapshot(), before)

    def test_bad_manifest(self):
        for data in (b'{', b'{}', b'{"shops":{},"island":null}'):
            self.manifest.write_bytes(data)
            before = self.snapshot()
            result = self.cli(self.source)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(self.manifest.name, result.stderr)
            self.assertEqual(self.snapshot(), before)

    def test_write_failure_cleans_partial_files(self):
        before = self.snapshot()
        create = tempfile.NamedTemporaryFile

        def fail_write(*args, **kwargs):
            stream = create(*args, **kwargs)
            self.assertEqual(Path(stream.name).parent, self.root)
            stream.write(b'x')
            stream.write = Mock(side_effect=OSError('full'))
            return stream

        with patch.object(tempfile, 'NamedTemporaryFile', fail_write):
            with self.assertRaisesRegex(OSError, 'full'):
                gltf.publish([self.source], 2, self.manifest)
        self.assertEqual(self.snapshot(), before)

    def test_replace_failure_cleans_all_staged_files(self):
        before = self.snapshot()
        with patch.object(Path, 'replace', side_effect=OSError('busy')):
            with self.assertRaisesRegex(OSError, 'busy'):
                gltf.publish([self.source], 2, self.manifest)
        self.assertEqual(self.snapshot(), before)


if __name__ == '__main__':
    unittest.main()
