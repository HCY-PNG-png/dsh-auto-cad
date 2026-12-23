#!/usr/bin/env node
/**
 * v0.52.0-07 · DrawingProject v1 数据合同定向测试（一）
 * 覆盖：随包合同/schema/fixtures 副本哈希与结构、规范化、稳定序列化、projectHash、
 * 等价输入向量、语义数组保序、-0 / 自有 "__proto__" / 非有限数、幂等与入参不变性、
 * 独立进程确定性、错误排序/去重。
 *
 * 纯 Node ESM，只读随包文件；不启动 AutoCAD/worker、不联网、不依赖仓库外的证据目录。
 * 输出：逐条 "ok - " / "FAIL - "，结尾 "DRAWING SCHEMA: passed/total"；有失败 exit 1。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DRAWING_SCHEMA_ID,
  DRAWING_SPEC_VERSION,
  DRAWING_PROJECT_SCHEMA,
  DRAWING_SCHEMA_SHA256,
  DRAWING_ERROR_CODES,
  DRAWING_ROOT_FIELDS,
  normalizeProject,
  canonicalStringify,
  serializeProject,
  parseProject,
  projectHash,
  validateProject,
  sortErrors,
} from '../lib/drawing/index.js'

const FIXTURES = new URL('../lib/drawing/contract/fixtures/', import.meta.url)
const SCHEMA_FILE = new URL('../lib/drawing/schema/drawing-project-v1.schema.json', import.meta.url)
const ADR_FILE = new URL('../lib/drawing/contract/ADR-0520-04.md', import.meta.url)

let passed = 0
let total = 0
function report(name, fn) {
  total += 1
  try {
    fn()
    passed += 1
    console.log(`ok - ${name}`)
  } catch (error) {
    const message = String(error && error.message ? error.message : error).split('\n').slice(0, 4).join(' | ')
    console.log(`FAIL - ${name} :: ${message}`)
  }
}
const eq = (name, actual, expected) => report(name, () => assert.strictEqual(actual, expected))
const deep = (name, actual, expected) => report(name, () => assert.deepStrictEqual(actual, expected))
const truthy = (name, value) => report(name, () => assert.ok(value))

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const readFixtureText = (file) => readFileSync(new URL(file, FIXTURES), 'utf8')
const readFixture = (file) => JSON.parse(readFixtureText(file))
const clone = (value) => JSON.parse(JSON.stringify(value))

/* 冻结值：来自 ADR-0520-04 冻结附件（硬编码，不读证据目录）。 */
const FROZEN_SCHEMA_BYTES = 34340
const FROZEN_SCHEMA_SHA256 = '947c62760d51b6f75c3d7e6c5002b6dbcf4c23104cdee150f998efe3277a4cb9'
const FROZEN_ADR_SHA256 = '74805b11bee603de6d09d6894737e833a11789968a21888d6b004fb9e8ec06ad'
const FROZEN_MANIFEST_BYTES = 29093
const FROZEN_MANIFEST_SHA256 = '9b4a35bb1ccdc2834613575f1ed24a807f808a7eb2d380404aa9f8f30f9efee4'
const FROZEN_ERROR_CODES = [
  'INVALID_ARGUMENT', 'PROJECT_FILE_UNREADABLE', 'PROJECT_JSON_INVALID', 'PROJECT_NOT_OBJECT', 'ARTIFACT_WRITE_FAILED',
  'UNSUPPORTED_SCHEMA_VERSION', 'UNSUPPORTED_SPEC_VERSION', 'DRAWING_DATA_INCOMPLETE', 'INVALID_FIELD_TYPE',
  'INVALID_FIELD_VALUE', 'INVALID_UNIT', 'INVALID_ID', 'DUPLICATE_ID', 'UNKNOWN_FIELD', 'FIELD_NOT_ALLOWED',
  'UNKNOWN_PART_TYPE', 'ADAPTER_VERSION_INCOMPATIBLE', 'PART_CAPABILITY_UNSUPPORTED', 'INVALID_ADAPTER_REGISTRATION',
  'DANGLING_REFERENCE', 'INVALID_REFERENCE', 'UNKNOWN_CONSTRAINT_KIND', 'CONSTRAINT_CONFLICT',
  'UNSUPPORTED_VIEW_COMBINATION', 'GEOMETRY_INVALID_CONTOUR', 'GEOMETRY_DEGENERATE', 'GEOMETRY_SELF_INTERSECTION',
  'GEOMETRY_NUMERICAL_FAILURE', 'GEOMETRY_EMPTY_RESULT', 'UNSUPPORTED_IR_ELEMENT', 'UNSUPPORTED_OUTPUT_FORM',
]
const FROZEN_ROOT_FIELDS = [
  'schema', 'specVersion', 'projectId', 'units', 'sources', 'sheet', 'partDefinitions', 'instances',
  'mates', 'constraints', 'views', 'annotations', 'bom', 'technicalRequirements',
]
const FROZEN_DEFS_COUNT = 43
const FROZEN_FIXTURE_SHA256 = {
  'annotation-dangling-view.json': { bytes: 1860, sha256: 'e9c09d4c1647699e4206f50b8f7ddeb4671984533f9ab923f27b4e251a87558b' },
  'annotation-missing-value.json': { bytes: 1911, sha256: '7b477e44785d7d5c2190105e27b1bd474f6afdc7e8d9014c1dd6e1edf12b1279' },
  'blank-instance-ref.json': { bytes: 1670, sha256: '2be530559f3fdb15d10ab3dfa209c2a8daa1b6e1110bcfbfe32009b75e354c59' },
  'bom-invalid-itemnumber.json': { bytes: 1996, sha256: 'a9907b8d697c3fc671098f4187f022a62d345d12b94e7fde9a94ecab4bce41c5' },
  'constraint-conflict.json': { bytes: 1697, sha256: '217c9a7b7c5744497325d219d8e4e023ad469c2de52d06399cc06ddc75c5b4f5' },
  'detail-not-enlarged.json': { bytes: 2110, sha256: '1abf91e7df11aaad70ae09e4e1ea3f24524573e58fc0d600a87fb27174c0b598' },
  'duplicate-datum.json': { bytes: 2005, sha256: '5dc2cac8ee99d0958b36c927ef02414b1b5463077f641ad5735a47209b996187' },
  'duplicate-instance-id.json': { bytes: 1864, sha256: '242ae91093e092a3a8ea6eabe9a87a7ac1b9e4e9f316d5656b13de5c241146b3' },
  'duplicate-instance-ref.json': { bytes: 1715, sha256: '919dc878892e0acc274f43f3cf05c3c59af1b1e24e9def0f75a73dedc2124253' },
  'empty-view-ref.json': { bytes: 1923, sha256: '79466f2b39c5df428c3f78fdab22d55a4ec92dbe68b39c226fa03936dce894fa' },
  'external-adapter-valid.json': { bytes: 1775, sha256: '48daf09320955350b19ee73fa76636dcc7aa423415a55060c05af2adb28fdc86' },
  'front-null-section.json': { bytes: 1708, sha256: '7e9ab9ee096987a10b02932ef0f67355f5d273e37d7a6e53d88f626159789b01' },
  'full-valid.json': { bytes: 15158, sha256: '9dad2ad571155ea78d8399ba4a89769d1f4eb74da01de049614a51dc2d6c8f65' },
  'half-null-half-side.json': { bytes: 1986, sha256: '1b19ed1d80f5e49f81ac298e3af8dcbce7347b6716a86caaf264afd332ece93f' },
  'instance-dangling-part.json': { bytes: 1687, sha256: '98c43d2a8a795a04437ad2e2dc57707b3e0ba0c40cca27371d176efe1c6f53ee' },
  'invalid-view-id.json': { bytes: 1685, sha256: 'a559cf1e054751aae3531e6fd43a34b89569baf106ad4a75bc9b3cd1469bc196' },
  'local-empty-boundary.json': { bytes: 2022, sha256: 'b62a3da40840f312d5fdbdd53f3f35593c10574db588169782b369aaa19d6e0c' },
  'mate-self.json': { bytes: 1865, sha256: '233e6d9db0c0de989f855f187f119b18a89edb55ec504288b0aae7a8e6f23790' },
  'minimal-valid.json': { bytes: 1685, sha256: '142d378b3e57d946ce043824488464c25846e8db408fb12ec3756947bfde7a2e' },
  'missing-gear-teeth.json': { bytes: 1443, sha256: '7b30567cfe3ab82caba3fbc8c61d9dc6ed8feccc2565142ec1298c83bca8a771' },
  'missing-shaft-segment-length.json': { bytes: 1565, sha256: 'acaadc033c29f4845e218881b6a04cb937a9f5912d42a9ba4620c5e3c0b4ccbe' },
  'missing-sheet.json': { bytes: 1459, sha256: '0671a78c72dbd65e7e4f342607d55f406e1616e2b0a8db9aaf15bd7c9b37b336' },
  'missing-source-ref.json': { bytes: 15118, sha256: '803e5b4c6836a5035020ff98b44a514fac12b6f4c5361515da4bd53ce4ee77e6' },
  'multi-error.json': { bytes: 1943, sha256: '32b9b964bf487d599ff281341393e428fb9279f88d1a3499b28db35d769fa412' },
  'negative-diameter.json': { bytes: 1594, sha256: '842e60d2b8da422bdb7a305b31a1139cbe02fd558b40d26658916bf16217f3ea' },
  'non-finite-number.json': { bytes: 1692, sha256: '562b98c9a3148cefe681db4adfa57eda66000e59f59a78484d39541967f4d4c3' },
  'normalized-order-path.json': { bytes: 15185, sha256: '1435995057d941b9dd847ef77aac7c964bb198cfcfe0ad0aca94ab97a2a97d8a' },
  'overlong-reference.json': { bytes: 1735, sha256: 'ad391c05e9d900878e79d30c8578c3a9f62a4fd79a10d2183568f20ec519f143' },
  'part-dangling-source.json': { bytes: 1681, sha256: 'c63c89d604caf4020bfd81ebd53af63b9ed4334daf446c435e9772786d4ca591' },
  'placeholder-spec-key.json': { bytes: 1521, sha256: '17bdd3371e2199e104e73d9f14d2374468e8140127bf3f41f50037aaf5173a6a' },
  'placeholder-target-ref.json': { bytes: 1918, sha256: '6ed0700f676756c11ee95a4742232f6d24afe0ec8b616338afd1a268479b42c2' },
  'proto-key-unknown.json': { bytes: 1722, sha256: '22e1f4d84a90ed20b644ca9f0b08dacec0eca3d9d5b483bb7375932f62f66297' },
  'section-missing-half-side.json': { bytes: 1960, sha256: 'c7eb82717d1356b2807de7f480c9a35dfa071ee388a70fe978ce910bbe533544' },
  'source-unconfirmed.json': { bytes: 1686, sha256: '15a4968f297f6d9eb44eb638fc74d4a80980e9711990dfdd9dbb602fe22a8769' },
  'standard-missing-spec.json': { bytes: 1495, sha256: '0a58cd7b3060a2862ca86e527f5a0880736b0705f5f67fab2ba7f9a70a51a69c' },
  'standard-null.json': { bytes: 1425, sha256: '454d5600c548e5c430e6300a14ca1efbbcab5228eb1f35a428ef70e853ed9a10' },
  'standard-on-shaft.json': { bytes: 1714, sha256: 'e924e737dcf78be28d1dcb7d38ce670ccc87f6084f825299f73e75f836788be9' },
  'unknown-field.json': { bytes: 1714, sha256: '70c07f2ddd3e8c91b891040f3f4e72feb172ff93bbc30ccac20f30af9bac9a7a' },
  'unknown-mate-kind.json': { bytes: 2051, sha256: '58eb10de44c8dc1cc76f8af0c870927d5af6d0308e979af94716123c7c905cfc' },
  'unknown-parameter-field.json': { bytes: 1633, sha256: '5d3bdb6b2c047adec7550e08296c539d87fdf58d1cd97ffaeae43b2b70d9afeb' },
  'unknown-part-type.json': { bytes: 1678, sha256: '7a2dad6abe7d70bed8bbfc224bfea0c12e765c4f112b532ed8a9a76ba564f3f5' },
  'unregistered-external-type.json': { bytes: 1780, sha256: 'd9681c8bb4c40a2394f8200ce8ab066d14ee906d8094318c0b88ba080ed25b6f' },
  'unsupported-schema.json': { bytes: 1685, sha256: '12ab9fe507bc953b806f0d2ff81bc937659f7505889e174cc4e79cd93424bab4' },
  'unsupported-spec-version.json': { bytes: 1685, sha256: '6679fbe779d7e5d44349d0d0da095ee0863f101bbb45f7f5b34910406c9fde03' },
  'view-no-instances.json': { bytes: 1649, sha256: '44c473bafcd582bdf4c16a307fcba645902a9e8f831202057bea870bfc98c6a1' },
  'wrong-type-teeth.json': { bytes: 1466, sha256: 'c3874cbeb95fe4502ecf3524de9de64b6fb6cbaaff571be64be8083e1e991123' },
  'wrong-unit.json': { bytes: 1687, sha256: 'da6f9eb7bb834c654446ebeb87a6f02668e5cb7318895074baabed37316d3458' },
}
const POSITIVE_SERIALIZED_BYTES = {
  'minimal-valid.json': 981,
  'full-valid.json': 8387,
  'external-adapter-valid.json': 1016,
}

/* ---------- 1. 随包副本字节/哈希 ---------- */
{
  const schemaBuf = readFileSync(SCHEMA_FILE)
  const schemaText = schemaBuf.toString('utf8')
  eq('schema copy byte length = 34340', schemaBuf.length, FROZEN_SCHEMA_BYTES)
  eq('schema copy sha256 = frozen', sha256(schemaBuf), FROZEN_SCHEMA_SHA256)
  eq('DRAWING_SCHEMA_SHA256 export = frozen', DRAWING_SCHEMA_SHA256, FROZEN_SCHEMA_SHA256)
  const adrBuf = readFileSync(ADR_FILE)
  eq('ADR copy byte length frozen', adrBuf.length, 81150)
  eq('ADR copy sha256 = frozen', sha256(adrBuf), FROZEN_ADR_SHA256)
  const manifestBuf = readFileSync(new URL('manifest.json', FIXTURES))
  eq('manifest copy byte length = 29093', manifestBuf.length, FROZEN_MANIFEST_BYTES)
  eq('manifest copy sha256 = frozen', sha256(manifestBuf), FROZEN_MANIFEST_SHA256)

  const actualNames = readdirSync(FIXTURES).filter((n) => n.endsWith('.json')).sort()
  deep('fixture directory holds exactly 47 fixtures + manifest', actualNames, [...Object.keys(FROZEN_FIXTURE_SHA256), 'manifest.json'].sort())
  for (const [name, frozen] of Object.entries(FROZEN_FIXTURE_SHA256).sort(([a], [b]) => (a < b ? -1 : 1))) {
    report(`fixture copy ${name}: bytes+sha256 frozen`, () => {
      const buf = readFileSync(new URL(name, FIXTURES))
      assert.strictEqual(buf.length, frozen.bytes, `bytes ${buf.length} != ${frozen.bytes}`)
      assert.strictEqual(sha256(buf), frozen.sha256, 'sha256 mismatch')
    })
  }
  report('fixtures parse as valid JSON', () => {
    for (const name of Object.keys(FROZEN_FIXTURE_SHA256)) JSON.parse(readFixtureText(name))
  })
  report('frozen schema/ADR identity constants are well-formed', () => {
    const schema = JSON.parse(schemaText)
    for (const frozenHash of [FROZEN_SCHEMA_SHA256, FROZEN_ADR_SHA256, FROZEN_MANIFEST_SHA256]) {
      assert.match(frozenHash, /^[0-9a-f]{64}$/)
    }
    assert.strictEqual(schema.title.includes('DrawingProject v1.0'), true)
    assert.strictEqual(schema.$id, 'urn:dsh-auto-cad:drawing-project:1.0')
  })
  report('fixture manifest counts 3 positives + 44 negatives = 47', () => {
    const manifest = JSON.parse(manifestBuf.toString('utf8'))
    assert.strictEqual(manifest.positives.length, 3)
    assert.strictEqual(manifest.negatives.length, 44)
    assert.strictEqual(manifest.positives.length + manifest.negatives.length, 47)
    const listed = [...manifest.positives, ...manifest.negatives].map((x) => x.file).sort()
    assert.deepStrictEqual(listed, Object.keys(FROZEN_FIXTURE_SHA256).sort())
  })
}

/* ---------- 2. schema 结构 / 常量 / 错误码表 ---------- */
{
  const schema = JSON.parse(readFileSync(SCHEMA_FILE, 'utf8'))
  eq('DRAWING_SCHEMA_ID frozen value', DRAWING_SCHEMA_ID, 'drawing-project/1')
  eq('DRAWING_SPEC_VERSION frozen value', DRAWING_SPEC_VERSION, '1.0')
  eq('schema $schema dialect', DRAWING_PROJECT_SCHEMA.$schema, 'https://json-schema.org/draft/2020-12/schema')
  eq('schema type object', DRAWING_PROJECT_SCHEMA.type, 'object')
  eq('schema root additionalProperties:false', DRAWING_PROJECT_SCHEMA.additionalProperties, false)
  eq('schema properties count 14', Object.keys(DRAWING_PROJECT_SCHEMA.properties).length, 14)
  eq('schema required count 14', DRAWING_PROJECT_SCHEMA.required.length, 14)
  deep('schema properties keys = 14 root fields', Object.keys(DRAWING_PROJECT_SCHEMA.properties), FROZEN_ROOT_FIELDS)
  deep('schema required = 14 root fields (all required)', DRAWING_PROJECT_SCHEMA.required, FROZEN_ROOT_FIELDS)
  deep('DRAWING_ROOT_FIELDS export', [...DRAWING_ROOT_FIELDS], FROZEN_ROOT_FIELDS)
  eq('schema $defs count 43', Object.keys(DRAWING_PROJECT_SCHEMA.$defs).length, FROZEN_DEFS_COUNT)
  deep('exported DRAWING_PROJECT_SCHEMA deep-equals packaged JSON', DRAWING_PROJECT_SCHEMA, schema)
  deep('schema const schema/specVersion/units', [
    schema.properties.schema.const, schema.properties.specVersion.const, schema.properties.units.const,
  ], ['drawing-project/1', '1.0', 'mm'])
  report('DRAWING_PROJECT_SCHEMA is deeply frozen', () => {
    assert.ok(Object.isFrozen(DRAWING_PROJECT_SCHEMA))
    assert.ok(Object.isFrozen(DRAWING_PROJECT_SCHEMA.$defs))
    assert.ok(Object.isFrozen(DRAWING_PROJECT_SCHEMA.$defs.view))
    assert.ok(Object.isFrozen(DRAWING_PROJECT_SCHEMA.properties))
  })
  eq('DRAWING_ERROR_CODES length 31', DRAWING_ERROR_CODES.length, 31)
  deep('DRAWING_ERROR_CODES order/set = frozen errorCatalog', [...DRAWING_ERROR_CODES], FROZEN_ERROR_CODES)
  eq('DRAWING_ERROR_CODES unique', new Set(DRAWING_ERROR_CODES).size, 31)
  truthy('DRAWING_ERROR_CODES frozen', Object.isFrozen(DRAWING_ERROR_CODES))
}

/* ---------- 3. 规范哈希向量（来自冻结附件 hashVectorsInline） ---------- */
const HASH_VECTORS = [
  {
    id: 'key-order',
    input: { b: 1, a: { z: 2, y: 3 } },
    normalized: { a: { y: 3, z: 2 }, b: 1 },
    canonical: '{"a":{"y":3,"z":2},"b":1}',
    sha256: '9f09aec73a0983bdbcbbe756af6a2a7ee81b50eda3f23a1eb09c85d98740ace7',
  },
  {
    id: 'numeric-like-keys',
    input: { 2: 'two', 10: 'ten', b: 0, a: 1 },
    normalized: { 2: 'two', 10: 'ten', a: 1, b: 0 },
    canonical: '{"10":"ten","2":"two","a":1,"b":0}',
    sha256: '9e4f5bb7f26723209f266ecd15495512cb3e99c8c0e0ad0e0b215dee4f36392a',
  },
  {
    id: 'order-significant-array-preserved',
    input: { points: [[2, 0], [0, 0], [1, 0]] },
    normalized: { points: [[2, 0], [0, 0], [1, 0]] },
    canonical: '{"points":[[2,0],[0,0],[1,0]]}',
    sha256: '353fdd125b5b276e32ce18c078758f4c5b448700e8c03d5072930874fe93856e',
  },
  {
    id: 'identity-collection-sorted-by-id',
    input: { sources: [{ id: 'src:b', n: 2 }, { id: 'src:a', n: 1 }], views: [{ id: 'view:b' }, { id: 'view:a' }] },
    normalized: { sources: [{ id: 'src:a', n: 1 }, { id: 'src:b', n: 2 }], views: [{ id: 'view:a' }, { id: 'view:b' }] },
    canonical: '{"sources":[{"id":"src:a","n":1},{"id":"src:b","n":2}],"views":[{"id":"view:a"},{"id":"view:b"}]}',
    sha256: 'abce25c936f91408698994f6ae19fc0d41781047c95d5ec220358b821d96dbb4',
  },
  {
    id: 'normalize-scale-and-rotation',
    input: {
      instances: [{ id: 'inst:a', rotationDeg: -90 }, { id: 'inst:b', rotationDeg: 720 }],
      views: [{ id: 'view:a', rotationDeg: 450, scale: { numerator: 4, denominator: 2 } }],
    },
    normalized: {
      instances: [{ id: 'inst:a', rotationDeg: 270 }, { id: 'inst:b', rotationDeg: 0 }],
      views: [{ id: 'view:a', rotationDeg: 90, scale: { denominator: 1, numerator: 2 } }],
    },
    canonical: '{"instances":[{"id":"inst:a","rotationDeg":270},{"id":"inst:b","rotationDeg":0}],"views":[{"id":"view:a","rotationDeg":90,"scale":{"denominator":1,"numerator":2}}]}',
    sha256: 'ab1b448de4eb8fba4b24fa9ea4603b971c9e509074f44090469eb25d01cf0feb',
  },
]
for (const vector of HASH_VECTORS) {
  report(`hash vector ${vector.id}: canonical string`, () => assert.strictEqual(canonicalStringify(normalizeProject(vector.input)), vector.canonical))
  report(`hash vector ${vector.id}: sha256`, () => assert.strictEqual(projectHash(vector.input), vector.sha256))
  report(`hash vector ${vector.id}: normalized shape`, () => assert.deepStrictEqual(normalizeProject(vector.input), vector.normalized))
  report(`hash vector ${vector.id}: normalize idempotent`, () => assert.deepStrictEqual(normalizeProject(normalizeProject(vector.input)), vector.normalized))
}

/* ---------- 4. 三个正例：哈希、往返、规范字节长度 ---------- */
{
  const manifest = JSON.parse(readFixtureText('manifest.json'))
  for (const item of manifest.positives) {
    const raw = readFixture(item.file)
    const normalized = normalizeProject(raw)
    const serialized = serializeProject(raw)
    report(`${item.file}: projectHash = manifest expected`, () => assert.strictEqual(projectHash(raw), item.expected.projectHash))
    report(`${item.file}: sha256(serializeProject) = manifest hash`, () => assert.strictEqual(sha256(Buffer.from(serialized, 'utf8')), item.expected.projectHash))
    report(`${item.file}: serializeProject = canonicalStringify(normalizeProject)`, () => assert.strictEqual(serialized, canonicalStringify(normalized)))
    report(`${item.file}: canonical UTF-8 byte length frozen`, () => assert.strictEqual(Buffer.byteLength(serialized, 'utf8'), POSITIVE_SERIALIZED_BYTES[item.file]))
    report(`${item.file}: serialize output is valid compact JSON without whitespace`, () => {
      assert.strictEqual(/\s/.test(serialized.replace(/"(?:[^"\\]|\\.)*"/g, '""')), false)
      assert.deepStrictEqual(JSON.parse(serialized), normalized)
    })
    report(`${item.file}: parseProject(serializeProject) round-trip`, () => {
      const parsed = parseProject(serialized)
      assert.deepStrictEqual(parsed, normalized)
      assert.strictEqual(serializeProject(parsed), serialized)
      assert.strictEqual(projectHash(parsed), item.expected.projectHash)
    })
    report(`${item.file}: round-trip keeps IDs, references and counts`, () => {
      const parsed = parseProject(serialized)
      const ids = (doc) => ({
        sources: doc.sources.map((x) => x.id),
        parts: doc.partDefinitions.map((x) => x.id),
        instances: doc.instances.map((x) => x.id),
        views: doc.views.map((x) => x.id),
        annotations: doc.annotations.map((x) => x.id),
        requirements: doc.technicalRequirements.map((x) => x.id),
      })
      assert.deepStrictEqual(ids(parsed), ids(normalized))
      const check = validateProject(parsed, { registeredAdapters: ['x-demo.widget'] })
      assert.strictEqual(check.ok, true)
      assert.strictEqual(serializeProject(parsed), serialized)
    })
    report(`${item.file}: normalization/serialization do not mutate input`, () => {
      const fresh = readFixture(item.file)
      const before = JSON.stringify(fresh)
      normalizeProject(fresh)
      serializeProject(fresh)
      projectHash(fresh)
      validateProject(fresh, { registeredAdapters: ['x-demo.widget'] })
      assert.strictEqual(JSON.stringify(fresh), before)
    })
  }
}

/* ---------- 5. 等价输入：全逆序 + 角度/比例归一 得同 hash ---------- */
{
  const full = readFixture('full-valid.json')
  const fullHash = '9afc6936c9405d42976c01af49bae6a4dded450eac7543e591204b9c8849457e'
  const reordered = clone(full)
  for (const key of ['sources', 'partDefinitions', 'instances', 'mates', 'constraints', 'views', 'annotations', 'technicalRequirements']) reordered[key].reverse()
  reordered.bom.rows.reverse()
  reordered.instances.find((x) => x.id === 'inst:shaft-02').rotationDeg = -90
  reordered.views.find((x) => x.id === 'view:detail-f').scale = { numerator: 4, denominator: 2 }
  eq('full-valid reversed arrays + rotation 270→-90 + scale 4/2: same hash', projectHash(reordered), fullHash)
  eq('full-valid reordered: canonical bytes identical', serializeProject(reordered), serializeProject(full))
  report('full-valid reordered: normalized identity arrays sorted by id', () => {
    const normalized = normalizeProject(reordered)
    for (const key of ['sources', 'partDefinitions', 'instances', 'mates', 'constraints', 'views', 'annotations', 'technicalRequirements']) {
      const ids = normalized[key].map((x) => x.id)
      assert.deepStrictEqual(ids, [...ids].sort())
    }
    assert.deepStrictEqual(normalized.bom.rows.map((r) => r.itemNumber), [1, 2, 3, 4])
    assert.strictEqual(normalized.instances.find((x) => x.id === 'inst:shaft-02').rotationDeg, 270)
    assert.deepStrictEqual(normalized.views.find((x) => x.id === 'view:detail-f').scale, { numerator: 2, denominator: 1 })
  })

  // 旋转等价：-90 ≡ 270；720 ≡ 0；-360 ≡ 0；450 ≡ 90；90.5 ≡ -269.5
  const minimal = readFixture('minimal-valid.json')
  const rotA = clone(minimal); rotA.instances[0].rotationDeg = -90
  const rotB = clone(minimal); rotB.instances[0].rotationDeg = 270
  eq('instance rotationDeg -90 ≡ 270 (same hash)', projectHash(rotA), projectHash(rotB))
  eq('instance rotationDeg -90 normalizes to 270', normalizeProject(rotA).instances[0].rotationDeg, 270)
  const rotC = clone(minimal); rotC.instances[0].rotationDeg = 720
  eq('instance rotationDeg 720 ≡ 0 (same hash as minimal)', projectHash(rotC), projectHash(minimal))
  const rotD = clone(minimal); rotD.views[0].rotationDeg = -360
  eq('view rotationDeg -360 ≡ 0', projectHash(rotD), projectHash(minimal))
  const rotE = clone(minimal); rotE.views[0].rotationDeg = 450
  const rotF = clone(minimal); rotF.views[0].rotationDeg = 90
  eq('view rotationDeg 450 ≡ 90', projectHash(rotE), projectHash(rotF))
  const rotG = clone(minimal); rotG.instances[0].rotationDeg = 90.5
  const rotH = clone(minimal); rotH.instances[0].rotationDeg = -269.5
  eq('instance rotationDeg 90.5 ≡ -269.5', projectHash(rotG), projectHash(rotH))

  // 比例等价：4/2 → 2/1；1/2 保持；detail 4/2 合法且等价
  const scaleA = clone(minimal); scaleA.sheet.scale = { numerator: 4, denominator: 2 }
  const scaleB = clone(minimal); scaleB.sheet.scale = { numerator: 2, denominator: 1 }
  eq('sheet.scale 4/2 ≡ 2/1 (same hash)', projectHash(scaleA), projectHash(scaleB))
  deep('sheet.scale 4/2 normalizes to 2/1', normalizeProject(scaleA).sheet.scale, { numerator: 2, denominator: 1 })
  eq('ratio canonical keys denominator before numerator', canonicalStringify(normalizeProject(scaleA).sheet.scale), '{"denominator":1,"numerator":2}')
  const halfScale = clone(minimal); halfScale.sheet.scale = { numerator: 1, denominator: 2 }
  deep('sheet.scale 1/2 (already reduced) left as 1/2', normalizeProject(halfScale).sheet.scale, { numerator: 1, denominator: 2 })
  const detailA = clone(full); detailA.views.find((x) => x.id === 'view:detail-f').scale = { numerator: 4, denominator: 2 }
  eq('detail view scale 4/2 ≡ 2/1 (same hash as full)', projectHash(detailA), fullHash)
  report('equivalent inputs validate ok (rotation/ratio are representation-only)', () => {
    assert.strictEqual(validateProject(rotA).ok, true)
    assert.strictEqual(validateProject(scaleA).ok, true)
    assert.strictEqual(validateProject(detailA).ok, true)
  })
}

/* ---------- 6. 语义数组保序（不得擅自排序） ---------- */
{
  const full = readFixture('full-valid.json')
  const minimal = readFixture('minimal-valid.json')
  const fullHash = projectHash(full)
  const hashChanged = (name, mutate, verifyOrder) => report(`semantic array order matters: ${name}`, () => {
    const changed = clone(full)
    mutate(changed)
    const normalized = normalizeProject(changed)
    assert.notStrictEqual(projectHash(changed), fullHash, 'hash must change when semantic array order changes')
    verifyOrder(normalized)
  })

  hashChanged('customProfile outer point order', (doc) => {
    doc.partDefinitions.find((p) => p.id === 'part:cover-plate').parameters.outer.reverse()
  }, (n) => {
    assert.deepStrictEqual(n.partDefinitions.find((p) => p.id === 'part:cover-plate').parameters.outer,
      [[0, 80], [120, 80], [120, 0], [0, 0]])
  })
  hashChanged('shaft segments order', (doc) => {
    const segments = doc.partDefinitions.find((p) => p.id === 'part:shaft-01').parameters.segments
    const first = segments[0]
    segments[0] = segments[1]
    segments[1] = first
  }, (n) => {
    const segments = n.partDefinitions.find((p) => p.id === 'part:shaft-01').parameters.segments
    assert.deepStrictEqual(segments.map((s) => s.diameterMm), [30, 25, 25])
    assert.deepStrictEqual(segments.map((s) => s.lengthMm), [50, 30, 30])
  })
  hashChanged('view instanceRefs order', (doc) => {
    doc.views.find((v) => v.id === 'view:front').instanceRefs.reverse()
  }, (n) => {
    assert.deepStrictEqual(n.views.find((v) => v.id === 'view:front').instanceRefs,
      ['inst:shaft-02', 'inst:shaft-01', 'inst:gear-02', 'inst:gear-01', 'inst:cover-plate-01'])
  })
  hashChanged('annotation targetRefs order', (doc) => {
    doc.annotations.find((a) => a.id === 'ann:diameter-shaft').targetRefs = ['inst:shaft-01', 'inst:gear-01']
  }, (n) => {
    assert.deepStrictEqual(n.annotations.find((a) => a.id === 'ann:diameter-shaft').targetRefs, ['inst:shaft-01', 'inst:gear-01'])
  })
  report('annotation targetRefs reversed order yields different hash', () => {
    const a = clone(full); a.annotations.find((x) => x.id === 'ann:diameter-shaft').targetRefs = ['inst:shaft-01', 'inst:gear-01']
    const b = clone(full); b.annotations.find((x) => x.id === 'ann:diameter-shaft').targetRefs = ['inst:gear-01', 'inst:shaft-01']
    assert.notStrictEqual(projectHash(a), projectHash(b))
    assert.deepStrictEqual(normalizeProject(b).annotations.find((x) => x.id === 'ann:diameter-shaft').targetRefs, ['inst:gear-01', 'inst:shaft-01'])
  })
  report('semantic array order matters: tolerance datums order', () => {
    const a = clone(full); a.annotations.find((x) => x.id === 'ann:tolerance-gear').payload.datums = ['A', 'B']
    const b = clone(full); b.annotations.find((x) => x.id === 'ann:tolerance-gear').payload.datums = ['B', 'A']
    assert.notStrictEqual(projectHash(a), projectHash(b))
    assert.deepStrictEqual(normalizeProject(b).annotations.find((x) => x.id === 'ann:tolerance-gear').payload.datums, ['B', 'A'])
    assert.strictEqual(validateProject(a).ok, true)
    assert.strictEqual(validateProject(b).ok, true)
  })
  hashChanged('table rows order', (doc) => {
    doc.annotations.find((a) => a.id === 'ann:table-gear-params').payload.rows.reverse()
  }, (n) => {
    assert.deepStrictEqual(n.annotations.find((a) => a.id === 'ann:table-gear-params').payload.rows.map((r) => r[0]), ['齿宽', '齿数', '模数'])
  })
  hashChanged('table columns + row cells order', (doc) => {
    const p = doc.annotations.find((a) => a.id === 'ann:table-gear-params').payload
    p.columns.reverse()
    for (const row of p.rows) row.reverse()
  }, (n) => {
    const p = n.annotations.find((a) => a.id === 'ann:table-gear-params').payload
    assert.deepStrictEqual(p.columns, ['数值', '符号', '参数'])
    assert.deepStrictEqual(p.rows[0], ['2', 'm', '模数'])
  })
  hashChanged('localBoundary points order', (doc) => {
    doc.views.find((v) => v.id === 'view:section-local-c').section.localBoundary.points.reverse()
  }, (n) => {
    assert.deepStrictEqual(n.views.find((v) => v.id === 'view:section-local-c').section.localBoundary.points,
      [[20, 30], [80, 30], [80, 0], [20, 0]])
  })
  report('semantic array order matters: customProfile holes order', () => {
    const a = clone(full)
    const part = a.partDefinitions.find((p) => p.id === 'part:cover-plate')
    part.parameters.holes = [[[40, 30], [80, 30], [80, 50], [40, 50]], [[5, 5], [15, 5], [15, 15], [5, 15]]]
    const b = clone(a)
    b.partDefinitions.find((p) => p.id === 'part:cover-plate').parameters.holes.reverse()
    assert.notStrictEqual(projectHash(a), projectHash(b))
    assert.deepStrictEqual(normalizeProject(b).partDefinitions.find((p) => p.id === 'part:cover-plate').parameters.holes,
      [[[5, 5], [15, 5], [15, 15], [5, 15]], [[40, 30], [80, 30], [80, 50], [40, 50]]])
  })
  report('non-identity arrays in minimal (outer) keep original order', () => {
    const normalized = normalizeProject(minimal)
    assert.deepStrictEqual(normalized.partDefinitions[0].parameters.outer, [[0, 0], [100, 0], [100, 60], [0, 60]])
    assert.deepStrictEqual(normalized.views[0].instanceRefs, ['inst:base-plate-01'])
  })
  report('bom.rows are sorted by legal itemNumber only; non-identity arrays untouched', () => {
    const doc = clone(full)
    doc.bom.rows = [
      { itemNumber: 10, instanceRef: 'inst:shaft-01', name: '十', quantity: 1 },
      { itemNumber: 2, instanceRef: 'inst:gear-01', name: '二', quantity: 1 },
      { itemNumber: 2, instanceRef: 'inst:gear-02', name: '二-b', quantity: 1 },
      { itemNumber: 1, instanceRef: 'inst:shaft-02', name: '一', quantity: 1 },
    ]
    const normalized = normalizeProject(doc)
    assert.deepStrictEqual(normalized.bom.rows.map((r) => r.itemNumber), [1, 2, 2, 10])
    assert.strictEqual(normalized.bom.rows[1].name, '二')
    assert.strictEqual(normalized.bom.rows[2].name, '二-b')
  })
}

/* ---------- 7. -0、自有 "__proto__"、非有限数 ---------- */
{
  const negZero = JSON.parse('{"a":-0,"b":[-0,1],"c":{"d":-0}}')
  truthy('JSON.parse("-0") is -0 (test precondition)', Object.is(negZero.a, -0))
  const normalized = normalizeProject(negZero)
  report('-0 normalizes to 0 everywhere', () => {
    assert.ok(Object.is(normalized.a, 0))
    assert.ok(Object.is(normalized.b[0], 0))
    assert.ok(Object.is(normalized.c.d, 0))
    assert.strictEqual(Object.is(normalized.a, -0), false)
  })
  eq('-0 canonical string writes 0', canonicalStringify(normalized), '{"a":0,"b":[0,1],"c":{"d":0}}')
  eq('canonicalStringify(-0) at top level', canonicalStringify(-0), '0')
  eq('-0 hash equals 0 variant', projectHash(negZero), projectHash({ a: 0, b: [0, 1], c: { d: 0 } }))
  report('normalize/validate do not mutate -0 input', () => {
    normalizeProject(negZero)
    validateProject(negZero)
    serializeProject(negZero)
    assert.ok(Object.is(negZero.a, -0))
    assert.ok(Object.is(negZero.b[0], -0))
    assert.ok(Object.is(negZero.c.d, -0))
  })
  eq('normalizeProject(-0) -> 0', Object.is(normalizeProject(-0), 0), true)
  deep('normalizeProject(array with -0) clones/preserves order', normalizeProject([-0, 2, null]), [0, 2, null])

  // 自有 "__proto__" 键保留（JSON.parse 可产生自有可枚举键）
  const protoRaw = JSON.parse('{"a":1,"__proto__":{"polluted":true}}')
  truthy('JSON.parse own "__proto__" precondition', Object.hasOwn(protoRaw, '__proto__') && Object.getPrototypeOf(protoRaw) === Object.prototype)
  const protoNorm = normalizeProject(protoRaw)
  report('normalizeProject keeps own "__proto__" as data key', () => {
    assert.ok(Object.hasOwn(protoNorm, '__proto__'))
    assert.deepStrictEqual(protoNorm['__proto__'], { polluted: true })
    assert.strictEqual(Object.getPrototypeOf(protoNorm), Object.prototype)
    assert.strictEqual(({}).polluted, undefined)
  })
  eq('canonical string sorts "__proto__" before "a"', canonicalStringify(protoNorm), '{"__proto__":{"polluted":true},"a":1}')
  deep('normalizeProject with own "__proto__" is idempotent', normalizeProject(protoNorm), protoNorm)
  report('own "__proto__" changes the hash deterministically', () => {
    assert.notStrictEqual(projectHash(protoRaw), projectHash({ a: 1 }))
    assert.strictEqual(projectHash(protoRaw), projectHash(protoRaw))
  })
  report('root own "__proto__" is rejected as UNKNOWN_FIELD @ /__proto__', () => {
    const protoProject = readFixture('minimal-valid.json')
    Object.defineProperty(protoProject, '__proto__', {
      value: { polluted: true }, enumerable: true, writable: true, configurable: true,
    })
    const result = validateProject(protoProject)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errors.length, 1)
    assert.strictEqual(result.errors[0].code, 'UNKNOWN_FIELD')
    assert.strictEqual(result.errors[0].path, '/__proto__')
    assert.strictEqual(Object.hasOwn(result.errors[0], 'objectId'), false)
    assert.strictEqual(({}).polluted, undefined)
  })

  // 外部适配器已注册的开放 parameters 中，"__proto__" 是普通键并参与哈希/规范化
  const ext = readFixture('external-adapter-valid.json')
  const extWithProto = clone(ext)
  Object.defineProperty(extWithProto.partDefinitions[0].parameters, '__proto__', {
    value: { polluted: true }, enumerable: true, writable: true, configurable: true,
  })
  report('registered external parameters own "__proto__": default registry rejects UNKNOWN_PART_TYPE only', () => {
    const result = validateProject(extWithProto)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errors.length, 1)
    assert.strictEqual(result.errors[0].code, 'UNKNOWN_PART_TYPE')
    assert.strictEqual(result.errors[0].path, '/partDefinitions/0/type')
  })
  report('registered external parameters own "__proto__": registered adapter accepts and hashes it', () => {
    const result = validateProject(extWithProto, { registeredAdapters: ['x-demo.widget'] })
    assert.strictEqual(result.ok, true)
    assert.deepStrictEqual(result.errors, [])
    assert.strictEqual(result.counts.parts, 1)
    const normalized = normalizeProject(extWithProto)
    const params = normalized.partDefinitions[0].parameters
    assert.ok(Object.hasOwn(params, '__proto__'))
    assert.deepStrictEqual(params['__proto__'], { polluted: true })
    assert.strictEqual(serializeProject(extWithProto).includes('"__proto__":{"polluted":true}'), true)
    assert.notStrictEqual(projectHash(extWithProto), projectHash(ext))
    assert.strictEqual(projectHash(extWithProto), projectHash(normalizeProject(extWithProto)))
    assert.strictEqual(({}).polluted, undefined)
    assert.strictEqual(ext.partDefinitions[0].parameters['__proto__'], Object.prototype)
  })

  // 非有限数：域分离标记 + 确定性哈希，且不与 null 变体碰撞
  eq('canonicalStringify(Infinity) marker', canonicalStringify(Infinity), '@nonfinite:Infinity')
  eq('canonicalStringify(-Infinity) marker', canonicalStringify(-Infinity), '@nonfinite:-Infinity')
  eq('canonicalStringify(NaN) marker', canonicalStringify(NaN), '@nonfinite:NaN')
  eq('canonicalStringify(-0) is 0', canonicalStringify({ x: -0 }), '{"x":0}')
  eq('serializeProject with non-finite numbers uses markers (not null)', serializeProject({ a: [Infinity, -Infinity, NaN], n: null }), '{"a":[@nonfinite:Infinity,@nonfinite:-Infinity,@nonfinite:NaN],"n":null}')
  const parsedOverflow = JSON.parse('{"v":1e999}')
  eq('JSON.parse("1e999") yields Infinity', parsedOverflow.v, Infinity)
  eq('serializeProject(JSON.parse(1e999)) deterministic marker', serializeProject(parsedOverflow), '{"v":@nonfinite:Infinity}')
  report('non-finite hash is deterministic and differs from null/string variants', () => {
    for (const value of [Infinity, -Infinity, NaN]) {
      const h1 = projectHash({ v: value })
      const h2 = projectHash({ v: value })
      assert.match(h1, /^[0-9a-f]{64}$/)
      assert.strictEqual(h1, h2)
      assert.notStrictEqual(h1, projectHash({ v: null }))
      assert.notStrictEqual(h1, projectHash({ v: String(value) }))
    }
    assert.notStrictEqual(projectHash({ v: Infinity }), projectHash({ v: -Infinity }))
    assert.notStrictEqual(projectHash({ v: NaN }), projectHash({ v: null }))
  })
  report('serialized non-finite canonical text is not valid JSON (documented boundary)', () => {
    const text = serializeProject(parsedOverflow)
    assert.throws(() => JSON.parse(text), SyntaxError)
    assert.throws(() => parseProject(text), SyntaxError)
  })
  report('non-finite rotationDeg stays non-finite in normalization, rejected by validation', () => {
    const raw = JSON.parse(readFixtureText('non-finite-number.json'))
    const normalized = normalizeProject(raw)
    assert.strictEqual(normalized.instances[0].rotationDeg, Infinity)
    const result = validateProject(raw)
    assert.strictEqual(result.ok, false)
    assert.strictEqual(result.errors[0].code, 'INVALID_FIELD_VALUE')
    assert.strictEqual(result.errors[0].path, '/instances/0/rotationDeg')
    assert.strictEqual(result.projectHash, 'ce6dea081d20d0ac3300756212db2e73e37f44bd0263ad4f6adb5da5951fe7d4')
    assert.notStrictEqual(result.projectHash, projectHash(JSON.parse(readFixtureText('non-finite-number.json').replace('1e999', 'null'))))
  })
}

/* ---------- 8. 序列化边界、非 JSON 值、parseProject ---------- */
{
  report('canonicalStringify throws TypeError for undefined/function/symbol/bigint', () => {
    for (const value of [undefined, () => 1, Symbol('s'), 10n]) {
      assert.throws(() => canonicalStringify(value), TypeError)
    }
    assert.throws(() => canonicalStringify({ a: undefined }), TypeError)
    assert.throws(() => canonicalStringify([1, undefined]), TypeError)
    assert.throws(() => canonicalStringify({ a: () => 1 }), TypeError)
  })
  eq('canonicalStringify(null)', canonicalStringify(null), 'null')
  eq('canonicalStringify(true/false)', canonicalStringify(true) + ',' + canonicalStringify(false), 'true,false')
  eq('canonicalStringify string escaping', canonicalStringify('a"b\\c\n\u0001中'), '"a\\"b\\\\c\\n\\u0001中"')
  eq('canonicalStringify nested arrays/objects', canonicalStringify({ z: [true, null, { b: 1, a: 2 }], A: 'x' }), '{"A":"x","z":[true,null,{"a":2,"b":1}]}')
  eq('canonicalStringify number shortest representation', canonicalStringify([1e21, 1e-7, 0.1, 100, 1.5]), '[1e+21,1e-7,0.1,100,1.5]')
  report('canonicalStringify does not rely on JS numeric-key enumeration order', () => {
    const o = {}
    o['2'] = 'two'; o['10'] = 'ten'; o.b = 0; o.a = 1
    assert.deepStrictEqual(Object.keys(o), ['2', '10', 'b', 'a'])
    assert.strictEqual(canonicalStringify(o), '{"10":"ten","2":"two","a":1,"b":0}')
  })
  report('normalizeProject(non-object) returns a clone and does not throw', () => {
    assert.strictEqual(normalizeProject(null), null)
    assert.strictEqual(normalizeProject(undefined), undefined)
    assert.strictEqual(normalizeProject('x'), 'x')
    assert.strictEqual(normalizeProject(5), 5)
    assert.deepStrictEqual(normalizeProject([1, { b: 1, a: 2 }]), [1, { a: 2, b: 1 }])
    const arr = [1, 2]; const out = normalizeProject(arr); out.push(3); assert.strictEqual(arr.length, 2)
  })
  report('parseProject: invalid JSON throws SyntaxError; non-object root throws TypeError', () => {
    assert.throws(() => parseProject('{'), SyntaxError)
    assert.throws(() => parseProject('not json'), SyntaxError)
    for (const text of ['null', '[]', '1', '"x"', 'true', '[{}]']) assert.throws(() => parseProject(text), TypeError)
    assert.throws(() => parseProject('null'), TypeError)
  })
  report('normalizeProject result is independent from input (deep clone)', () => {
    const raw = readFixture('minimal-valid.json')
    const normalized = normalizeProject(raw)
    normalized.partDefinitions[0].parameters.outer[0][0] = 999
    normalized.title = 'x'
    assert.strictEqual(raw.partDefinitions[0].parameters.outer[0][0], 0)
    assert.strictEqual(Object.hasOwn(raw, 'title'), false)
  })
}

/* ---------- 9. 两次独立进程运行字节一致 ---------- */
{
  const indexUrl = pathToFileURL(fileURLToPath(new URL('../lib/drawing/index.js', import.meta.url))).href
  const childCode = [
    "import { readFileSync } from 'node:fs'",
    `import { serializeProject, projectHash, validateProject } from ${JSON.stringify(indexUrl)}`,
    `const base = ${JSON.stringify(FIXTURES.href)}`,
    `const files = ${JSON.stringify(['minimal-valid.json', 'full-valid.json', 'external-adapter-valid.json'])}`,
    'const out = []',
    'for (const file of files) {',
    "  const raw = JSON.parse(readFileSync(new URL(file, base), 'utf8'))",
    "  const result = validateProject(raw, { registeredAdapters: ['x-demo.widget'] })",
    '  out.push({ file, hash: projectHash(raw), serialized: serializeProject(raw), ok: result.ok, errorCount: result.errors.length, projectId: result.projectId, counts: result.counts })',
    '}',
    'process.stdout.write(JSON.stringify(out))',
  ].join('\n')
  const runOnce = () => execFileSync(process.execPath, ['--input-type=module', '-e', childCode], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  let first = ''
  let second = ''
  report('independent child process runs both exit 0 and produce output', () => {
    first = runOnce()
    second = runOnce()
    assert.ok(first.length > 1000)
  })
  eq('two independent processes produce byte-identical serialization/hash/validation', first, second)
  report('child-process output equals in-process results', () => {
    const expected = ['minimal-valid.json', 'full-valid.json', 'external-adapter-valid.json'].map((file) => {
      const raw = readFixture(file)
      const result = validateProject(raw, { registeredAdapters: ['x-demo.widget'] })
      return { file, hash: projectHash(raw), serialized: serializeProject(raw), ok: result.ok, errorCount: result.errors.length, projectId: result.projectId, counts: result.counts }
    })
    assert.strictEqual(first, JSON.stringify(expected))
  })
}

/* ---------- 10. sortErrors：JSON Pointer 段序、次级键、五字段去重、不修改入参 ---------- */
{
  const makeError = (path, message = '[INVALID_FIELD_VALUE] m', extra = {}) => ({
    code: 'INVALID_FIELD_VALUE', path, message, hint: 'h', ...extra,
  })
  const paths = ['/a/b', '/a/10', '/10', '/a', '/', '/a/2', '', '/2', '/a/a', '/01', '/a~1b', '/ab', '/a~0b', '/a/2/x', '/a/A']
  const expectedPaths = ['', '/2', '/10', '/', '/01', '/a', '/a/2', '/a/2/x', '/a/10', '/a/A', '/a/a', '/a/b', '/a~1b', '/ab', '/a~0b']
  const input = paths.map((path, i) => makeError(path, `[INVALID_FIELD_VALUE] path ${i}`))
  const sorted = sortErrors(input)
  deep('sortErrors: numeric segments before non-numeric, numeric by value, UTF-16 otherwise, shorter prefix first', sorted.map((e) => e.path), expectedPaths)
  deep('sortErrors: does not reorder/mutate the input array', input.map((e) => e.path), paths)
  report('sortErrors: returns new array (not same reference)', () => assert.notStrictEqual(sorted, input))
  deep('sortErrors keeps error objects intact', sorted.map((e) => ({ code: e.code, path: e.path, message: e.message, hint: e.hint })).sort((a, b) => (a.message < b.message ? -1 : a.message > b.message ? 1 : 0)),
    input.map((e) => ({ code: e.code, path: e.path, message: e.message, hint: e.hint })).sort((a, b) => (a.message < b.message ? -1 : a.message > b.message ? 1 : 0)))
  deep('sortErrors: huge canonical integer segments compare by arbitrary-precision value', sortErrors([
    makeError('/9007199254740993'), makeError('/90071992547409920'), makeError('/9007199254740992'),
  ]).map((e) => e.path), ['/9007199254740992', '/9007199254740993', '/90071992547409920'])
  deep('sortErrors: leading-zero segment is non-numeric', sortErrors([makeError('/a/2'), makeError('/02'), makeError('/1')]).map((e) => e.path), ['/1', '/02', '/a/2'])

  const tie = (code, objectId, message, hint) => {
    const e = { code, path: '/x' }
    if (objectId !== undefined) e.objectId = objectId
    e.message = message
    e.hint = hint
    return e
  }
  const tieInput = [
    tie('INVALID_FIELD_VALUE', undefined, '[INVALID_FIELD_VALUE] b', 'h'),
    tie('INVALID_FIELD_TYPE', 'part:b', '[INVALID_FIELD_TYPE] z', 'h'),
    tie('INVALID_FIELD_TYPE', undefined, '[INVALID_FIELD_TYPE] z', 'h'),
    tie('INVALID_FIELD_TYPE', 'part:a', '[INVALID_FIELD_TYPE] y', 'h'),
    tie('INVALID_FIELD_TYPE', undefined, '[INVALID_FIELD_TYPE] a', 'h'),
    tie('INVALID_FIELD_TYPE', undefined, '[INVALID_FIELD_TYPE] z', 'a'),
  ]
  const tieKey = (e) => [e.code, e.objectId ?? '', e.message, e.hint].join('|')
  deep('sortErrors: same path ties break by code → objectId??"" → message → hint', sortErrors(tieInput).map(tieKey), [
    'INVALID_FIELD_TYPE||[INVALID_FIELD_TYPE] a|h',
    'INVALID_FIELD_TYPE||[INVALID_FIELD_TYPE] z|a',
    'INVALID_FIELD_TYPE||[INVALID_FIELD_TYPE] z|h',
    'INVALID_FIELD_TYPE|part:a|[INVALID_FIELD_TYPE] y|h',
    'INVALID_FIELD_TYPE|part:b|[INVALID_FIELD_TYPE] z|h',
    'INVALID_FIELD_VALUE||[INVALID_FIELD_VALUE] b|h',
  ])
  report('sortErrors dedupes exact five-field duplicates only', () => {
    const a = { code: 'INVALID_FIELD_VALUE', path: '/x', objectId: 'part:a', message: '[INVALID_FIELD_VALUE] m', hint: 'h' }
    const duplicate = { ...a }
    const otherHint = { ...a, hint: 'other' }
    const otherMessage = { ...a, message: '[INVALID_FIELD_VALUE] m2' }
    const noOwner = { code: 'INVALID_FIELD_VALUE', path: '/x', message: '[INVALID_FIELD_VALUE] m', hint: 'h' }
    const inputErrors = [a, duplicate, otherHint, otherMessage, noOwner, duplicate]
    const before = JSON.stringify(inputErrors)
    const out = sortErrors(inputErrors)
    assert.strictEqual(out.length, 4)
    assert.strictEqual(new Set(out.map((e) => JSON.stringify([e.code, e.path, e.objectId ?? '', e.message, e.hint]))).size, 4)
    assert.strictEqual(JSON.stringify(inputErrors), before)
    assert.strictEqual(inputErrors.length, 6)
  })
  deep('sortErrors empty input', sortErrors([]), [])
  report('sortErrors does not mutate error objects', () => {
    const e = { hint: 'h', message: '[INVALID_FIELD_VALUE] m', path: '/x', code: 'INVALID_FIELD_VALUE' }
    const snapshot = JSON.stringify(e)
    const out = sortErrors([e])
    out[0].message = 'changed'
    assert.strictEqual(JSON.stringify(e), snapshot)
  })
}

console.log(`DRAWING SCHEMA: ${passed}/${total}`)
if (passed !== total) {
  console.log(`DRAWING SCHEMA FAILURES: ${total - passed}`)
  process.exitCode = 1
}
