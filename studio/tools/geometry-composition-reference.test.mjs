import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { geometryReference } from './geometry-reference.mjs'
import {
  compositionInputSha,
  compositionSourcesFor,
  COMPOSITION_SOURCES,
  geometryCompositionReference,
  geometryCompositionStages,
} from './geometry-composition-reference.mjs'
const envelope = JSON.parse(
  readFileSync(new URL('./geometry-raster-envelopes.json', import.meta.url)),
)
const W = 8,
  H = 6,
  f = Math.fround,
  half = (x) => new Float16Array([x])[0]
const entry = {
  type: 'gpu-wave',
  params: { amplitudeX: 0, amplitudeY: 0, frequencyX: 5, frequencyY: 5 },
}
// Synthetic admission fixtures only. Fresh live GPU evidence comes from the browser runner.
function fixture(e = entry) {
  const fixed = envelope.envelopes.find((r) => r.backend === 'swift' && r.W === W && r.H === H),
    state = { ...fixed.state, alphaToCoverageEnabled: false }
  const input = Array.from({ length: W * H }, (_, i) => {
    const x = i % W,
      y = Math.floor(i / W)
    return [x < 4 ? 8 : 32, y < 3 ? -0.25 : 4, (x + y) % 2 ? -2 : 2, [0, 0.25, 0.5, 1][(x + y) % 4]]
  }).flat()
  const fromBits = (b) => new Float32Array(new Uint32Array([b]).buffer)[0]
  const bits = (v) => new Uint32Array(new Float32Array([v]).buffer)[0]
  const base = Array.from({ length: W * H }, (_, i) => [
    fromBits(fixed.components[i * 2].witnessBits),
    fromBits(fixed.components[i * 2 + 1].witnessBits),
    (i % W) + 0.5,
    Math.floor(i / W) + 0.5,
    i,
    (2 * Math.floor(i / W) + 1) * W > (2 * (i % W) + 1) * H ? 0 : 1,
    W,
    H,
  ]).flat()
  const capture = {
    adapter: { vendor: 'google', architecture: 'swiftshader' },
    rows: [
      {
        states: state,
        results: ['independent', 'production', 'productionTriangle'].map((kind) => ({
          kind,
          state,
          values: [...base],
          bits: base.map(bits),
        })),
      },
    ],
  }
  const p = e.params,
    packed = [p.amplitudeX, p.amplitudeY, p.frequencyX, p.frequencyY].map(f)
  const values = Array.from({ length: W * H }, (_, i) => {
    const r = Array(32).fill(0),
      u = base[i * 8],
      v = base[i * 8 + 1]
    r.splice(0, 7, i, 0, 1, W, H, u, v)
    r[7] = 1
    r.splice(21, 4, ...packed)
    r[12] = f(f(u * packed[2]) * f(2 * Math.PI))
    r[13] = f(Math.sin(r[12]))
    r[11] = f(v + f(r[13] * packed[0]))
    r[14] = f(f(r[11] * packed[3]) * f(2 * Math.PI))
    r[15] = f(Math.sin(r[14]))
    r[16] = f(u + f(r[15] * packed[1]))
    r[17] = r[11]
    r[25] = f(f(r[16] * W) - 0.5)
    r[26] = f(f(r[17] * H) - 0.5)
    r[27] = (i % W) + 0.5
    r[28] = Math.floor(i / W) + 0.5
    r[29] = base[i * 8 + 5]
    return r
  }).flat()
  const row = {
    type: e.type,
    params: e.params,
    caseIndex: 0,
    width: W,
    height: H,
    stage: 'fragment',
    rasterState: state,
    packed: [W, H, 1, 0, ...packed],
    values,
  }
  const tex = (id) => ({ id, width: W, height: H, format: 'rgba16float' }),
    rect = { x: 0, y: 0, width: W, height: H }
  const sampler = {
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'nearest',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
    maxAnisotropy: 1,
  }
  const layerParams = {
    opacity: 1,
    blendMode: 'normal',
    posX: 0,
    posY: 0,
    scaleX: 1,
    scaleY: 1,
    rotationZ: 0,
    sourceAspect: W / H,
    outputAspect: W / H,
    hasMask: false,
    maskInvert: false,
    rotationX: 0,
    rotationY: 0,
    perspective: 0,
    maskFeather: 0,
    time: 0,
  }
  const color = {
    workingRange: 'hdr',
    referenceWhiteNits: 203,
    masteringPeakNits: 1000,
    sdrMonitoring: 'none',
  }
  const operations = [
    { type: 'upload', mediaId: 'image', referenceWhite: 203, output: tex(1) },
    {
      type: 'media',
      input: tex(1),
      output: tex(2),
      sampler,
      params: {
        sourceWidth: W,
        sourceHeight: H,
        outputWidth: W,
        outputHeight: H,
        sourceRect: rect,
        destRect: rect,
        transformRect: rect,
        featherPixels: { left: 0, right: 0, top: 0, bottom: 0 },
        opacity: 1,
        rotationRad: 0,
        flipX: false,
        flipY: false,
        cornerRadius: 0,
        maskTexture: null,
      },
    },
    {
      type: 'effect',
      input: tex(2),
      output: tex(3),
      dimensions: [W, H],
      effects: [{ ...e, enabled: true }],
    },
    {
      type: 'composite',
      output: tex(4),
      dimensions: [W, H],
      sampler,
      layers: [
        { params: layerParams, input: tex(9), external: false },
        { params: layerParams, input: tex(3), external: false },
      ],
    },
    {
      type: 'output',
      input: tex(4),
      output: { ...tex(5), format: 'rgba32float' },
      target: 'pq',
      color,
    },
  ]
  const draws = ['media', 'effect', 'composite', 'output'].map((stage) => ({
    stage,
    target: { ...tex(10), format: stage === 'output' ? 'rgba32float' : 'rgba16float' },
    pipeline: {
      topology: state.topology,
      sampleCount: state.sampleCount,
      sampleMask: state.sampleMask,
      alphaToCoverageEnabled: false,
      format: stage === 'output' ? 'rgba32float' : 'rgba16float',
    },
    viewport: state.viewport,
    scissor: state.scissor,
    draw: [6, 1, 0, 0],
  }))
  const declaration = {
    width: W,
    height: H,
    fps: 30,
    durationInFrames: 1,
    backgroundColor: '#000000',
    colorManagement: color,
    tracks: [
      {
        items: [
          {
            id: 'image',
            mediaId: 'image',
            type: 'image',
            from: 0,
            durationInFrames: 1,
            sourceWidth: W,
            sourceHeight: H,
            transform: { x: 0, y: 0, width: W, height: H, rotation: 0, opacity: 1 },
            effects: [
              {
                id: 'blur',
                enabled: true,
                effect: { type: 'gpu-effect', gpuEffectType: e.type, params: e.params },
              },
            ],
          },
        ],
      },
    ],
    keyframes: [],
    transitions: [],
  }
  const contract = {
    inputSha256: compositionInputSha(input),
    sourceHashes: COMPOSITION_SOURCES,
    entry: e,
    caseIndex: 0,
    declaration,
    binding: {
      browser: '148.0.7778.96',
      sourceSha256: 'e38c2512b0ac3b16f37488192687977440f0e083bac4e4456b71e0adf5c00689',
      quadSha256: envelope.receipts[0].quadSha256,
      backendArgs: [
        '--enable-unsafe-webgpu',
        '--use-angle=swiftshader',
        '--use-vulkan=swiftshader',
        '--enable-features=Vulkan',
        '--disable-accelerated-2d-canvas',
      ],
    },
    audit: { operations, draws },
  }
  return { input, capture, row, contract }
}
const render = (a, e = entry) =>
  geometryCompositionReference(a.input, W, H, e, a.capture, a.row, a.contract)
test('current prepared composition sources match their exact adapted-source binding', () => {
  const a = fixture()
  const build = JSON.parse(readFileSync(new URL('../engine-build.json', import.meta.url)))
  a.contract.binding.sourceSha256 = build.sourceSha256
  a.contract.binding.browser = '156.0.8078.4'
  a.contract.sourceHashes = Object.fromEntries(
    Object.keys(COMPOSITION_SOURCES).map((path) => [
      path,
      createHash('sha256')
        .update(readFileSync(new URL('../engine/' + path, import.meta.url)))
        .digest('hex'),
    ]),
  )
  assert.doesNotThrow(() => render(a))
})

test('composition source bindings preserve every admitted legacy row and refuse unknown identities', () => {
  const current = JSON.parse(
    readFileSync(new URL('../engine-build.json', import.meta.url)),
  ).sourceSha256
  const raster = readFileSync(new URL('./geometry-raster-calibration.mjs', import.meta.url), 'utf8')
  const admitted = [...raster.matchAll(/binding\.sourceSha256 ===\s*'([a-f0-9]{64})'/g)].map(
    (row) => row[1],
  )
  assert.equal(admitted.length, 147)
  assert.equal(new Set(admitted).size, 147)
  for (const source of admitted) {
    const a = fixture()
    a.contract.binding.sourceSha256 = source
    if (source === current || source === '982e03ac95ec007c3233c35d25cb6cdf4c52a615a86c547401885dd815891bf6' || source === '4923498a44fe56716cbe9d155401b27c7c1b04437688cb4aa0f87a5b4598495b' || source === '5f42610e9dad25c3155a2abf3fa82e801e494b6069c1ba8731ba195a2f9cc2d6' || source === 'b41c38ba1d3c9b50ff7f56e6fc763cf06de11a3f8f01b8d9909da7d936d76be5' || source === '4712e6406d7d5d872eb035480b2b642b296e376c5435c0746a3e04f3e1960ed5' || source === '63390246ef0dd316c37cd37585546062c07e9f93da1e1769e3d777055de505d4' || source === '09fdc29e5abc32e124cf2c4fb2b2d6e3b4104e77f02f42cbd95c4d92e28a8679' || source === '88d7f96606689cc11a0cb6a28440aaceb10f8e50a51c16aab526614bfc80110b' || source === '9b2d4cb83669e417149be6baa819b56661cf57cff2f48810c1208c69acbb15ce' || source === 'f27890b3ec1a26837320ac40c89a17045a26d558f289bc15068d86f9c321b8d2' || source === '0c228ee199ff348d620d1ed2ecde2382d9e760f299cbafa6dbabb3971ed0196c' || source === '97488290d735169ad4007cefb55cef16648c14d59c118bef1582b6c6b2c9bf22' || source === '14ad9bee28f86a745c052f84b55ce29602bc008c8799bbb9cc1e190911e691d1' || source === '64ed83c224e3b05c1b4377dbbb85a7c75bf19e86e8d99437911e3d29acae830e' || source === '4127d5201ef23657a8d2ff26cc1291dbff5ffdb15ee7e2d3d38b3e6e95d3d4d1' || source === '2987183658b9d771ef9e75de460be72e32ee82f43196277bdf399bc6a9efc06f' || source === 'b5deaa0a939009e344f8e673132a6db3ac6679a20e0ad4f9e9973ff81590ff50' || source === '7d05ffeb04b44a77117e9b2ee60c8ef94dd0df7f73739b95bfb29213b84ebd21' || source === '58b3995d5ee5546c321cf90660d9c89608e65a610690942dcd251873e699f410' || source === 'fbbd7ac875241260406f25fcd889f44474c9c961a4cb1d2bf9e13e653f54eb22' || source === '7e6c7884fd75f96836cbe0c25b84d0ed8f04b18ae4368db92ede1871184ad6e4' || source === '1af12f24f6479d14979bfa838a3601b3b753dfee2dff6a0f401ea171d6f887ac' || source === '64dae1cb5a46b4860c0ccad7791008f0ec19a017f35e38f2b540b48d7144a9c8' || source === 'e70a7a2f278517d012ac030150313c9f940c6ace816041be75badfee10fcd5c7' || source === '4d11353d615e2f0cfc5fd07e23b0227bf38a09222170a6f02f2ff5d709e233bf' || source === '7cfcfed74fa637001a5218a5118f05978c387ba4e0b8aa04dcabde7ca03169dc' || source === '42c63505bad5ed77a0eb069aa755a12b1ed1b6f8928375a96775b5ba9752e5dd' || source === 'fc982bfb0724589d01907494b1448b8e5b35983468562de7fed55b484fd28290' || source === '55fc29ff903559181e3b82a90f333262114611026c47d25e274f6982eef628a4' || source === 'caf494e2439ede86b19cb32c8d8ade0f8e7187a8aff4d6477ca3e96f1319b373' || source === '9435d1154feef9a2eb47ba63b09213e3167d2a08f4684332afbfe374b41d256a' || source === 'cc4f82f385db70a6247f4cba092286db656672688e4deac1ee0d592857110eab' || source === '0295f47343b2ef26c48930ce9521f94a4cc79df5325796ef65f36279dc4d953c' || source === '4f15139ee5ea25646a2a16e3366c80fa2e06438233c8be9c84ee432de14b5842' || source === '2c0a1fa7ed8ff9224ea76b429d6eb72947430c3ddb830f5b211651e7ef1928b9' || source === '13922fe4675fd50891cd0ace3f5bcd94abaf7b196a01a9667e5f678eecd67c03' || source === '1a11198fbcf79ba34e2236417eaafa606c26b1fb0eb0c59678c991c7e3153e67' || source === '51bc440f33b6fe2ac274ee2456285f3670d3061b47b3970a722b27acc8c41718' || source === 'ccaeffb38c59a9099c2033b554c4291306eb1ed63e3f99e20d42b7a1b480f735' || source === 'cec059b3a29aac09d8746b6eafd13ee8233f75b3aff76ff9d3ba450f2d16e134' || source === 'bca108ff220c0197df0f84ed9fe9ebf2cc553ad3aa0933f0264ff236732a229d' || source === '71a91ecbc007a2a9c48d2b07594a31794ae166ef55650f83e13ab7dcb6de8b78' || source === 'b1bd19b0bdebabc410929cfba7525e28832773c082d71f39a6c1321cf1c1664a' || source === 'e03c99419a196e5b7bc2c0c73ffd1eb1b90ffb1fe6d6307305fdb4c6abcefb11' ||
source === '6b47d714de6bd4a01aa40d351584fd9ec1607ff26c02165341904d1704cc2e9b' || source === 'e9b3d5f9eaad735a5034cb29eb4b6c3013a8ffd96f2456ad5e6156a04a1b1d79' || source === '57cc9b3929f7b6fdf3abb57e087f3c208b5b6da6a55a942fdec0257862338fa9' || source === 'b7260140903f8b881c20680d97bcfed90a0da19d85fb0e46baa1ee12692938e2' || source === 'bb250376b4b1d9681e792d61ed6867065032bebe4107827239665c77b80df379' || source === 'a6974ad6b356f58bf78b51f9768fd234f0206d68c1a96f6c059dcaeb7486c1c0' || source === 'eb0f9dcc014bcfec56cbbd9d9f89d26429feb473af1e6844ae606a1c244bc9ea' || source === 'ca11897d8a9deadd24086a1c4917ffc2869a957bc1777f51f45b5fcb1c045fb1' || source === '64a30364b2e48e6ed24ae7ce1d93f1f7e39a3cea69a11bf7754d69b647334420' || source === '31b0ea48ac87cbd9117ab1b225ea7fb0bcaab4601333675c5a386685f3b73a87' || source === 'e541a40fbf2e404ace9df8dcef9a1c8d5fe7c02d4564dbcc43ff75dfb32b3c3b' || source === 'e1ea739148d1305a8943d659bb67504b76764c1ab7d324cd5585126e24d68016' || source === 'f190fc7e390d41772b8c35deeb1821aa07f036dcfb20548edbd2de5dfca7bbd2' || source === 'fab442c9929363129ea2adc61295d7a633618aefbd8381324bbbf5b05271a5ab' || source === 'eb8bd3cad28c2c808ad2d64714b1e71224639d6e7006f4b9304b11d1ec697c46' || source === 'e0cd1a91849639adbaa22f9058cc7c3895ee31068533ce73fc9086c99287b395' || source === '55ddee801bdf97f445aa0ef49d0e141fdfbf2481a756e465c8f3c8fa80dbae34' || source === '6c5e608dea365d31407dc456b84d25e28b3ddaf8934ebd7f82dc73d7657ce677' || source === '39fb6738dcf99ffcf04d7b73e72b24b0e8988a0e0a93f1883bc855db1a009741' || source === 'ce724b328bdb2bfffaca09bbbb6a55a35bc9f166a40262bec81a480e1b2df0db' || source === '3e370166b4723cebd729da3d0a5be033f003ade966dfbdcd9b48c2edbafc367d' || source === '7bf91610b9e5169164d516910acd08a18ff905506bcbfd597f2216a4248d761b' || source === '3ac1e51c2bb62cdd299b8912a1080fc8dc4e559eb439eabf59368bba1b90b25c' || source === '23af4f1aabfd81a53909eb907a3d51acb51392b0b98bca06b748c6eca080536d' || source === '926bc6200a4c1221056b19ff3b2878dc65605b0e12eaecce65e825075bb9fc67' || source === '0bc63badd42ed7735d32c4c6e479bc1f88908274ee00d100b2378e1d027ee843' || source === '12627e4c71be07459341c17242efaaf9e93b026e613f43beee979c975c450298' || source === '0191c4d7a611fd2fba5aefd4985be309aa397db7188da8a790893adf31e72f70' || source === '62f1f7453d93e5dd309986dee2894c76b4fee07c7a4c2e3a8d27abf98694d1e0' || source === 'dc26d4a87723f78a97719cf9ed71afa535620c1be044c57502ec83cace9610d4' || source === 'fdf1a4993020b356126619f968109dcc9d889c19242f1900fac996ef08bf84ac' || source === 'a4d2a7c6100e9c888b3f24c8804fe4646c761805fdbfc7b7ad2a10fc1da1726d' || source === '9b6c35d726f09c5d55879a48fe4dbcff40e10b473a3216ce88f0e999288c5781' || source === '81b9a0517a735951598a080a5deeda55caae8a33687ff99e7f791f734256c09e' || source === '3b81da411c63fb3b648a86d1bc04d8446c0853cff3d5511ec9c0c874d1751feb' || source === '3a3669ec17409883b5705c8044503ef6825972c8a75a90ef700a4829568695ca' || source === 'bbcef0a3103b1ac8983a3ea53f8aee7d7995115891d8e40766135b64bd99b84c' || source === 'd6b987310298fd087ee08d8a7dae66ab867d566ebc7a20f35737d3b419d3ac4d' || source === '618ffdaaf2d499ecd7cf680d60879e3f173e18aa10e7aa8171764d822a7e3755' || source === '4e35723a02ac6547846dc741ea948902791fef6c97e9562505204b234f65afd6' || source === 'f76d7aef72b9d3dc7489f990afead2e4901fbb67b19f036f03fcb7abbeaeb122' || source === 'e6bb2e8e859dfb80309ae119edd40662bd09ffb13fdb473fe52062153f46cc6c' || source === '0aa58e0ee46dd0d1e058f530ce747707db4f97d037afdf60e4352b8ab3d2c0c3' || source === 'c9be2c718ed8dff077b6cbbba072dd8357cc4417109c3faf4f3a556578cffc66' || source === 'cdcfa3a502ad4529a9b726c4de4b1d40a3cf132bb4da84112f10d6dbeafa4700' || source === '27ee0089c32ce1f8976ca10eeda2a745d93970e913c042fc66672b8e1e4ce6f4' || source === '253ed9a82591ab9c2aa765c387036438fcce858052fb9f88430aad2da69ee3d3' || source === 'be812d0bab9c29042c3a611e4d67894ceb5862825fec3688379df9e7a72ab402' || source === '49c10b84ca0ea183e5b1d8056ba0be96a06fcb57a88a5c80a6a64f52b920e9ee' || source === 'fbcf007e30b50cb076f5be5ed4b159b4da91a5e8fbedd092f663fb33268f71c2' || source === '6616439af729e6175b697ee55a182e3c472418e058cd5d7a4bc3e5d21227286f' || source === '4e403256d5f1722d890776b9d374d9b6e8f28aad82c02deef110b5fe1d45a9ad' || source === '7e7728db01aed01e9871c27c5439255e9eb25bf82b5d9dbfe220ef06474c30e6' || source === 'a62196a09d8de5fe7a10403038e23de1cec6a53a46bdc3245008d59c582545fb' || source === '192c9248fee7451250cfd7c74281b249eaf215b25d7d05c304f8833efeaf548a' || source === 'b75d0abea46ecd78aab96879e706795b2c0c6b775d4e1c20174e9686f93b15a9' || source === 'ce172d5b6b4a910f0d7e2bd59afbddb2b4d4407f1b3975715189ecdaa73e9a47' || source === '2a51d0d6ba8e72625d5ec75f6a8304b677fa60e2ac7ed8669dfa5d34aaabe414' || source === '99e38e689c7a49abf44c9cf846b34c95241ec88a939d68ea1b8cce109f4e71ba' || source === '0da35981dc1d5880ed7d737c6f22494cca49a4cf91e3c7e9a1079961bb35ccc1' || source === 'a5ca36cce56e7e3eee77d1813fc0ccc3776526479524ec4ff82c1e8805f3c4d5' || source === '2fb0f7a0278c3710834eb34787a54e6c0a64430d0ab3e4eb0060f112a0198d34' || source === '1a917ebfbf8987a7ae358270abd77ddbe309d46e6f5958920e03b0323a2223a1' || source === 'c2786f427993a90cffa5c776b346b9c7e845ec0b5e56cb83247fb46a77e34c6f' || source === 'efcc840ff88aa3bf6d1599f4f2fb64575608c8fa503f5bd3eb78548f4e40c975' || source === 'e974867a3a3553395cb4a7e94b199d16e9c3c03c3b5cc722afe46567b91fb232' || source === '6a779671af62562b6238dbc3c639c85c36203c499cf08c4426b774e8322c8078' || source === '83b80381237c83cdcee242dcc3e94f5a4f15256ae9e6a1611ce74059721d5bce' || source === 'adb7779cb2a4c66db4a8503ace2e50d931e34b802b489f467927e90d75e4f0aa' || source === '82d966797e81fa8bf99218583b8fe11495dda584e52052d90adfc151d543b42e' || source === '93880a2af32099583dc46fa966a3c05af00764abed9b5fe9ca4a83650b8cc61a' || source === 'd13b629e99bb4d9de6dd5e884398fffa2e096d01ce74c225ccbf6f4771b2e79b' || source === '9e607ca9e5b9105c4afdb7029fc1386ebd53a4eecc481ab8e68da08ca3b658cf' || source === 'dc17859f6f1646565d4072901c0001fd7b27e4a152ede2f2143c5998bcea063a' || source === '804a204a22f3f9bb43dce373782c83fd2f2ffeebcd24934568663c844c73d0e6' || source === 'f4fce3ae0293ca9ab3587ef12e014d384ef6b0aa4d043e3f4b3492402014d20c' || source === '0c69a72edaca2861c5d4fad86b6b3e4ba9bb088bb65ffceace32d7b046fa5164' || source === 'e3f7e88e3e38e6ace377a230b47ec41f9197db373cbb5932024dd94b9b67c7e9')
      a.contract.binding.browser = '156.0.8078.4'
    a.contract.sourceHashes = compositionSourcesFor(source)
    if (
      source === current || source === '982e03ac95ec007c3233c35d25cb6cdf4c52a615a86c547401885dd815891bf6' || source === '4923498a44fe56716cbe9d155401b27c7c1b04437688cb4aa0f87a5b4598495b' || source === '5f42610e9dad25c3155a2abf3fa82e801e494b6069c1ba8731ba195a2f9cc2d6' || source === 'b41c38ba1d3c9b50ff7f56e6fc763cf06de11a3f8f01b8d9909da7d936d76be5' || source === '4712e6406d7d5d872eb035480b2b642b296e376c5435c0746a3e04f3e1960ed5' || source === '63390246ef0dd316c37cd37585546062c07e9f93da1e1769e3d777055de505d4' || source === '09fdc29e5abc32e124cf2c4fb2b2d6e3b4104e77f02f42cbd95c4d92e28a8679' || source === '88d7f96606689cc11a0cb6a28440aaceb10f8e50a51c16aab526614bfc80110b' || source === '9b2d4cb83669e417149be6baa819b56661cf57cff2f48810c1208c69acbb15ce' || source === 'f27890b3ec1a26837320ac40c89a17045a26d558f289bc15068d86f9c321b8d2' || source === '0c228ee199ff348d620d1ed2ecde2382d9e760f299cbafa6dbabb3971ed0196c' || source === '97488290d735169ad4007cefb55cef16648c14d59c118bef1582b6c6b2c9bf22' || source === '14ad9bee28f86a745c052f84b55ce29602bc008c8799bbb9cc1e190911e691d1' || source === '64ed83c224e3b05c1b4377dbbb85a7c75bf19e86e8d99437911e3d29acae830e' || source === '4127d5201ef23657a8d2ff26cc1291dbff5ffdb15ee7e2d3d38b3e6e95d3d4d1' || source === '2987183658b9d771ef9e75de460be72e32ee82f43196277bdf399bc6a9efc06f' || source === 'b5deaa0a939009e344f8e673132a6db3ac6679a20e0ad4f9e9973ff81590ff50' || source === '7d05ffeb04b44a77117e9b2ee60c8ef94dd0df7f73739b95bfb29213b84ebd21' || source === '58b3995d5ee5546c321cf90660d9c89608e65a610690942dcd251873e699f410' || source === 'fbbd7ac875241260406f25fcd889f44474c9c961a4cb1d2bf9e13e653f54eb22' || source === '7e6c7884fd75f96836cbe0c25b84d0ed8f04b18ae4368db92ede1871184ad6e4' || source === '1af12f24f6479d14979bfa838a3601b3b753dfee2dff6a0f401ea171d6f887ac' || source === '64dae1cb5a46b4860c0ccad7791008f0ec19a017f35e38f2b540b48d7144a9c8' || source === 'e70a7a2f278517d012ac030150313c9f940c6ace816041be75badfee10fcd5c7' || source === '4d11353d615e2f0cfc5fd07e23b0227bf38a09222170a6f02f2ff5d709e233bf' || source === '7cfcfed74fa637001a5218a5118f05978c387ba4e0b8aa04dcabde7ca03169dc' || source === '42c63505bad5ed77a0eb069aa755a12b1ed1b6f8928375a96775b5ba9752e5dd' || source === 'fc982bfb0724589d01907494b1448b8e5b35983468562de7fed55b484fd28290' || source === '55fc29ff903559181e3b82a90f333262114611026c47d25e274f6982eef628a4' || source === 'caf494e2439ede86b19cb32c8d8ade0f8e7187a8aff4d6477ca3e96f1319b373' || source === '9435d1154feef9a2eb47ba63b09213e3167d2a08f4684332afbfe374b41d256a' || source === 'cc4f82f385db70a6247f4cba092286db656672688e4deac1ee0d592857110eab' || source === '0295f47343b2ef26c48930ce9521f94a4cc79df5325796ef65f36279dc4d953c' || source === '4f15139ee5ea25646a2a16e3366c80fa2e06438233c8be9c84ee432de14b5842' || source === '2c0a1fa7ed8ff9224ea76b429d6eb72947430c3ddb830f5b211651e7ef1928b9' || source === '13922fe4675fd50891cd0ace3f5bcd94abaf7b196a01a9667e5f678eecd67c03' || source === '1a11198fbcf79ba34e2236417eaafa606c26b1fb0eb0c59678c991c7e3153e67' || source === '51bc440f33b6fe2ac274ee2456285f3670d3061b47b3970a722b27acc8c41718' || source === 'ccaeffb38c59a9099c2033b554c4291306eb1ed63e3f99e20d42b7a1b480f735' || source === 'cec059b3a29aac09d8746b6eafd13ee8233f75b3aff76ff9d3ba450f2d16e134' || source === 'bca108ff220c0197df0f84ed9fe9ebf2cc553ad3aa0933f0264ff236732a229d' || source === '71a91ecbc007a2a9c48d2b07594a31794ae166ef55650f83e13ab7dcb6de8b78' || source === 'b1bd19b0bdebabc410929cfba7525e28832773c082d71f39a6c1321cf1c1664a' || source === 'e03c99419a196e5b7bc2c0c73ffd1eb1b90ffb1fe6d6307305fdb4c6abcefb11' || source === '6b47d714de6bd4a01aa40d351584fd9ec1607ff26c02165341904d1704cc2e9b' || source === 'e9b3d5f9eaad735a5034cb29eb4b6c3013a8ffd96f2456ad5e6156a04a1b1d79' || source === '57cc9b3929f7b6fdf3abb57e087f3c208b5b6da6a55a942fdec0257862338fa9' || source === 'b7260140903f8b881c20680d97bcfed90a0da19d85fb0e46baa1ee12692938e2' || source === 'bb250376b4b1d9681e792d61ed6867065032bebe4107827239665c77b80df379' || source === 'a6974ad6b356f58bf78b51f9768fd234f0206d68c1a96f6c059dcaeb7486c1c0' || source === 'eb0f9dcc014bcfec56cbbd9d9f89d26429feb473af1e6844ae606a1c244bc9ea' || source === 'ca11897d8a9deadd24086a1c4917ffc2869a957bc1777f51f45b5fcb1c045fb1' || source === '64a30364b2e48e6ed24ae7ce1d93f1f7e39a3cea69a11bf7754d69b647334420' || source === '31b0ea48ac87cbd9117ab1b225ea7fb0bcaab4601333675c5a386685f3b73a87' || source === 'e541a40fbf2e404ace9df8dcef9a1c8d5fe7c02d4564dbcc43ff75dfb32b3c3b' || source === 'e1ea739148d1305a8943d659bb67504b76764c1ab7d324cd5585126e24d68016' || source === 'f190fc7e390d41772b8c35deeb1821aa07f036dcfb20548edbd2de5dfca7bbd2' || source === 'fab442c9929363129ea2adc61295d7a633618aefbd8381324bbbf5b05271a5ab' || source === 'eb8bd3cad28c2c808ad2d64714b1e71224639d6e7006f4b9304b11d1ec697c46' || source === 'e0cd1a91849639adbaa22f9058cc7c3895ee31068533ce73fc9086c99287b395' || source === '55ddee801bdf97f445aa0ef49d0e141fdfbf2481a756e465c8f3c8fa80dbae34' || source === '6c5e608dea365d31407dc456b84d25e28b3ddaf8934ebd7f82dc73d7657ce677' || source === '39fb6738dcf99ffcf04d7b73e72b24b0e8988a0e0a93f1883bc855db1a009741' || source === 'ce724b328bdb2bfffaca09bbbb6a55a35bc9f166a40262bec81a480e1b2df0db' || source === '3e370166b4723cebd729da3d0a5be033f003ade966dfbdcd9b48c2edbafc367d' || source === '7bf91610b9e5169164d516910acd08a18ff905506bcbfd597f2216a4248d761b' || source === '3ac1e51c2bb62cdd299b8912a1080fc8dc4e559eb439eabf59368bba1b90b25c' || source === '23af4f1aabfd81a53909eb907a3d51acb51392b0b98bca06b748c6eca080536d' || source === '926bc6200a4c1221056b19ff3b2878dc65605b0e12eaecce65e825075bb9fc67' || source === '0bc63badd42ed7735d32c4c6e479bc1f88908274ee00d100b2378e1d027ee843' || source === '12627e4c71be07459341c17242efaaf9e93b026e613f43beee979c975c450298' || source === '0191c4d7a611fd2fba5aefd4985be309aa397db7188da8a790893adf31e72f70' || source === '62f1f7453d93e5dd309986dee2894c76b4fee07c7a4c2e3a8d27abf98694d1e0' || source === 'dc26d4a87723f78a97719cf9ed71afa535620c1be044c57502ec83cace9610d4' || source === 'fdf1a4993020b356126619f968109dcc9d889c19242f1900fac996ef08bf84ac' || source === 'a4d2a7c6100e9c888b3f24c8804fe4646c761805fdbfc7b7ad2a10fc1da1726d' || source === '9b6c35d726f09c5d55879a48fe4dbcff40e10b473a3216ce88f0e999288c5781' || source === '81b9a0517a735951598a080a5deeda55caae8a33687ff99e7f791f734256c09e' || source === '3b81da411c63fb3b648a86d1bc04d8446c0853cff3d5511ec9c0c874d1751feb' || source === '3a3669ec17409883b5705c8044503ef6825972c8a75a90ef700a4829568695ca' || source === 'bbcef0a3103b1ac8983a3ea53f8aee7d7995115891d8e40766135b64bd99b84c' || source === 'd6b987310298fd087ee08d8a7dae66ab867d566ebc7a20f35737d3b419d3ac4d' || source === '618ffdaaf2d499ecd7cf680d60879e3f173e18aa10e7aa8171764d822a7e3755' || source === '4e35723a02ac6547846dc741ea948902791fef6c97e9562505204b234f65afd6' || source === 'f76d7aef72b9d3dc7489f990afead2e4901fbb67b19f036f03fcb7abbeaeb122' || source === 'e6bb2e8e859dfb80309ae119edd40662bd09ffb13fdb473fe52062153f46cc6c' || source === '0aa58e0ee46dd0d1e058f530ce747707db4f97d037afdf60e4352b8ab3d2c0c3' || source === 'c9be2c718ed8dff077b6cbbba072dd8357cc4417109c3faf4f3a556578cffc66' || source === 'cdcfa3a502ad4529a9b726c4de4b1d40a3cf132bb4da84112f10d6dbeafa4700' || source === '27ee0089c32ce1f8976ca10eeda2a745d93970e913c042fc66672b8e1e4ce6f4' || source === '253ed9a82591ab9c2aa765c387036438fcce858052fb9f88430aad2da69ee3d3' || source === 'be812d0bab9c29042c3a611e4d67894ceb5862825fec3688379df9e7a72ab402' ||
      source === '49c10b84ca0ea183e5b1d8056ba0be96a06fcb57a88a5c80a6a64f52b920e9ee' ||
      source === 'fbcf007e30b50cb076f5be5ed4b159b4da91a5e8fbedd092f663fb33268f71c2' ||
      source === '6616439af729e6175b697ee55a182e3c472418e058cd5d7a4bc3e5d21227286f' ||
      source === '4e403256d5f1722d890776b9d374d9b6e8f28aad82c02deef110b5fe1d45a9ad' ||
      source === '7e7728db01aed01e9871c27c5439255e9eb25bf82b5d9dbfe220ef06474c30e6' ||
      source === 'a62196a09d8de5fe7a10403038e23de1cec6a53a46bdc3245008d59c582545fb' ||
      source === '192c9248fee7451250cfd7c74281b249eaf215b25d7d05c304f8833efeaf548a' ||
      source === 'b75d0abea46ecd78aab96879e706795b2c0c6b775d4e1c20174e9686f93b15a9' ||
      source === 'ce172d5b6b4a910f0d7e2bd59afbddb2b4d4407f1b3975715189ecdaa73e9a47' ||
      source === '2a51d0d6ba8e72625d5ec75f6a8304b677fa60e2ac7ed8669dfa5d34aaabe414' ||
      source === '99e38e689c7a49abf44c9cf846b34c95241ec88a939d68ea1b8cce109f4e71ba' ||
      source === '0da35981dc1d5880ed7d737c6f22494cca49a4cf91e3c7e9a1079961bb35ccc1' ||
      source === 'a5ca36cce56e7e3eee77d1813fc0ccc3776526479524ec4ff82c1e8805f3c4d5' ||
      source === '2fb0f7a0278c3710834eb34787a54e6c0a64430d0ab3e4eb0060f112a0198d34' ||
      source === '1a917ebfbf8987a7ae358270abd77ddbe309d46e6f5958920e03b0323a2223a1' ||
      source === 'c2786f427993a90cffa5c776b346b9c7e845ec0b5e56cb83247fb46a77e34c6f' ||
      source === 'efcc840ff88aa3bf6d1599f4f2fb64575608c8fa503f5bd3eb78548f4e40c975' ||
      source === 'e974867a3a3553395cb4a7e94b199d16e9c3c03c3b5cc722afe46567b91fb232' ||
      source === '6a779671af62562b6238dbc3c639c85c36203c499cf08c4426b774e8322c8078' ||
      source === '83b80381237c83cdcee242dcc3e94f5a4f15256ae9e6a1611ce74059721d5bce' ||
      source === 'adb7779cb2a4c66db4a8503ace2e50d931e34b802b489f467927e90d75e4f0aa' ||
      source === '82d966797e81fa8bf99218583b8fe11495dda584e52052d90adfc151d543b42e' ||
      source === '93880a2af32099583dc46fa966a3c05af00764abed9b5fe9ca4a83650b8cc61a' ||
      source === 'd13b629e99bb4d9de6dd5e884398fffa2e096d01ce74c225ccbf6f4771b2e79b' ||
      source === '9e607ca9e5b9105c4afdb7029fc1386ebd53a4eecc481ab8e68da08ca3b658cf' ||
      source === 'dc17859f6f1646565d4072901c0001fd7b27e4a152ede2f2143c5998bcea063a' ||
      source === '804a204a22f3f9bb43dce373782c83fd2f2ffeebcd24934568663c844c73d0e6' ||
      source === '1acc086ce7d5ae97e50f010b7de4c8f540af195c506fb73573e66aacbad9ae80' ||
      source === 'fbff0121cec558d07244fa17d2959b148a5ac2c840ae3b7185c7f5ca9809c578' ||
      source === '3aed97c3a3e98844f1d742d1d53acc6094a6b92e478c4db1bd27ac972c7a66ce' ||
      source === 'f4fce3ae0293ca9ab3587ef12e014d384ef6b0aa4d043e3f4b3492402014d20c' ||
      source === 'de67658c3f4c3eb30aaa5afdcea62c79993d8375c1923931a9dd36316b550db6' ||
      source === 'e2821a958f1da55ac5f03b641b9e2f18fe82d0e283ef63e5149cb1b31045215b' ||
      source === '0c69a72edaca2861c5d4fad86b6b3e4ba9bb088bb65ffceace32d7b046fa5164' ||
      source === '11c977ef51aaf616ae0a0e7be1ff1ecf33ba0ebac8e155d3fc2e2454223a5a0d' ||
      source === 'e3f7e88e3e38e6ace377a230b47ec41f9197db373cbb5932024dd94b9b67c7e9'
    )
      assert.deepEqual(
        a.contract.sourceHashes,
        // Rows before FL-638 keep the GPU renderer hash they were bound to (FL-640's head); FL-638
        // changed gpu.ts after them.
        // FL-639 has its own client-render-engine.ts, shared by FL-685, FL-722 and FL-686 (current); the FL-638, FL-641, FL-636 and FL-637 heads share theirs.
        compositionSourcesFor(
          source === current || source === '982e03ac95ec007c3233c35d25cb6cdf4c52a615a86c547401885dd815891bf6' || source === '4923498a44fe56716cbe9d155401b27c7c1b04437688cb4aa0f87a5b4598495b'
            ? current
            : source === '5f42610e9dad25c3155a2abf3fa82e801e494b6069c1ba8731ba195a2f9cc2d6'
            ? '5f42610e9dad25c3155a2abf3fa82e801e494b6069c1ba8731ba195a2f9cc2d6'
            : source === 'b41c38ba1d3c9b50ff7f56e6fc763cf06de11a3f8f01b8d9909da7d936d76be5'
            ? 'b41c38ba1d3c9b50ff7f56e6fc763cf06de11a3f8f01b8d9909da7d936d76be5'
            : source === '4712e6406d7d5d872eb035480b2b642b296e376c5435c0746a3e04f3e1960ed5' || source === '63390246ef0dd316c37cd37585546062c07e9f93da1e1769e3d777055de505d4' || source === '09fdc29e5abc32e124cf2c4fb2b2d6e3b4104e77f02f42cbd95c4d92e28a8679'
              ? '4712e6406d7d5d872eb035480b2b642b296e376c5435c0746a3e04f3e1960ed5'
              : source === '88d7f96606689cc11a0cb6a28440aaceb10f8e50a51c16aab526614bfc80110b'
              ? '88d7f96606689cc11a0cb6a28440aaceb10f8e50a51c16aab526614bfc80110b'
              : source === '9b2d4cb83669e417149be6baa819b56661cf57cff2f48810c1208c69acbb15ce' || source === 'f27890b3ec1a26837320ac40c89a17045a26d558f289bc15068d86f9c321b8d2' || source === '0c228ee199ff348d620d1ed2ecde2382d9e760f299cbafa6dbabb3971ed0196c' || source === '97488290d735169ad4007cefb55cef16648c14d59c118bef1582b6c6b2c9bf22' || source === '14ad9bee28f86a745c052f84b55ce29602bc008c8799bbb9cc1e190911e691d1' || source === '64ed83c224e3b05c1b4377dbbb85a7c75bf19e86e8d99437911e3d29acae830e' || source === '4127d5201ef23657a8d2ff26cc1291dbff5ffdb15ee7e2d3d38b3e6e95d3d4d1' || source === '2987183658b9d771ef9e75de460be72e32ee82f43196277bdf399bc6a9efc06f' || source === 'b5deaa0a939009e344f8e673132a6db3ac6679a20e0ad4f9e9973ff81590ff50' || source === '7d05ffeb04b44a77117e9b2ee60c8ef94dd0df7f73739b95bfb29213b84ebd21' || source === '58b3995d5ee5546c321cf90660d9c89608e65a610690942dcd251873e699f410' || source === 'fbbd7ac875241260406f25fcd889f44474c9c961a4cb1d2bf9e13e653f54eb22' || source === '7e6c7884fd75f96836cbe0c25b84d0ed8f04b18ae4368db92ede1871184ad6e4' || source === '1af12f24f6479d14979bfa838a3601b3b753dfee2dff6a0f401ea171d6f887ac' || source === '64dae1cb5a46b4860c0ccad7791008f0ec19a017f35e38f2b540b48d7144a9c8' || source === 'e70a7a2f278517d012ac030150313c9f940c6ace816041be75badfee10fcd5c7' || source === '4d11353d615e2f0cfc5fd07e23b0227bf38a09222170a6f02f2ff5d709e233bf' || source === '7cfcfed74fa637001a5218a5118f05978c387ba4e0b8aa04dcabde7ca03169dc' || source === '42c63505bad5ed77a0eb069aa755a12b1ed1b6f8928375a96775b5ba9752e5dd' || source === 'fc982bfb0724589d01907494b1448b8e5b35983468562de7fed55b484fd28290' || source === '55fc29ff903559181e3b82a90f333262114611026c47d25e274f6982eef628a4' || source === 'caf494e2439ede86b19cb32c8d8ade0f8e7187a8aff4d6477ca3e96f1319b373' || source === '9435d1154feef9a2eb47ba63b09213e3167d2a08f4684332afbfe374b41d256a' || source === 'cc4f82f385db70a6247f4cba092286db656672688e4deac1ee0d592857110eab' || source === '0295f47343b2ef26c48930ce9521f94a4cc79df5325796ef65f36279dc4d953c' || source === '4f15139ee5ea25646a2a16e3366c80fa2e06438233c8be9c84ee432de14b5842' || source === '2c0a1fa7ed8ff9224ea76b429d6eb72947430c3ddb830f5b211651e7ef1928b9' || source === '13922fe4675fd50891cd0ace3f5bcd94abaf7b196a01a9667e5f678eecd67c03' || source === '1a11198fbcf79ba34e2236417eaafa606c26b1fb0eb0c59678c991c7e3153e67' || source === '51bc440f33b6fe2ac274ee2456285f3670d3061b47b3970a722b27acc8c41718' || source === 'ccaeffb38c59a9099c2033b554c4291306eb1ed63e3f99e20d42b7a1b480f735' || source === 'cec059b3a29aac09d8746b6eafd13ee8233f75b3aff76ff9d3ba450f2d16e134' || source === 'bca108ff220c0197df0f84ed9fe9ebf2cc553ad3aa0933f0264ff236732a229d' || source === '71a91ecbc007a2a9c48d2b07594a31794ae166ef55650f83e13ab7dcb6de8b78' || source === 'b1bd19b0bdebabc410929cfba7525e28832773c082d71f39a6c1321cf1c1664a' || source === 'e03c99419a196e5b7bc2c0c73ffd1eb1b90ffb1fe6d6307305fdb4c6abcefb11' || source === '6b47d714de6bd4a01aa40d351584fd9ec1607ff26c02165341904d1704cc2e9b' || source === 'e9b3d5f9eaad735a5034cb29eb4b6c3013a8ffd96f2456ad5e6156a04a1b1d79' || source === '57cc9b3929f7b6fdf3abb57e087f3c208b5b6da6a55a942fdec0257862338fa9' || source === 'b7260140903f8b881c20680d97bcfed90a0da19d85fb0e46baa1ee12692938e2' || source === 'bb250376b4b1d9681e792d61ed6867065032bebe4107827239665c77b80df379' || source === 'a6974ad6b356f58bf78b51f9768fd234f0206d68c1a96f6c059dcaeb7486c1c0' || source === 'eb0f9dcc014bcfec56cbbd9d9f89d26429feb473af1e6844ae606a1c244bc9ea' || source === 'ca11897d8a9deadd24086a1c4917ffc2869a957bc1777f51f45b5fcb1c045fb1' ? '9b2d4cb83669e417149be6baa819b56661cf57cff2f48810c1208c69acbb15ce' : source === '64a30364b2e48e6ed24ae7ce1d93f1f7e39a3cea69a11bf7754d69b647334420' || source === '31b0ea48ac87cbd9117ab1b225ea7fb0bcaab4601333675c5a386685f3b73a87' || source === 'e541a40fbf2e404ace9df8dcef9a1c8d5fe7c02d4564dbcc43ff75dfb32b3c3b' || source === 'e1ea739148d1305a8943d659bb67504b76764c1ab7d324cd5585126e24d68016' || source === 'f190fc7e390d41772b8c35deeb1821aa07f036dcfb20548edbd2de5dfca7bbd2' || source === 'fab442c9929363129ea2adc61295d7a633618aefbd8381324bbbf5b05271a5ab' || source === 'eb8bd3cad28c2c808ad2d64714b1e71224639d6e7006f4b9304b11d1ec697c46' || source === 'e0cd1a91849639adbaa22f9058cc7c3895ee31068533ce73fc9086c99287b395' || source === '55ddee801bdf97f445aa0ef49d0e141fdfbf2481a756e465c8f3c8fa80dbae34' || source === '6c5e608dea365d31407dc456b84d25e28b3ddaf8934ebd7f82dc73d7657ce677' || source === '39fb6738dcf99ffcf04d7b73e72b24b0e8988a0e0a93f1883bc855db1a009741' || source === 'ce724b328bdb2bfffaca09bbbb6a55a35bc9f166a40262bec81a480e1b2df0db' || source === '3e370166b4723cebd729da3d0a5be033f003ade966dfbdcd9b48c2edbafc367d' || source === '7bf91610b9e5169164d516910acd08a18ff905506bcbfd597f2216a4248d761b' || source === '3ac1e51c2bb62cdd299b8912a1080fc8dc4e559eb439eabf59368bba1b90b25c' || source === '23af4f1aabfd81a53909eb907a3d51acb51392b0b98bca06b748c6eca080536d' || source === '926bc6200a4c1221056b19ff3b2878dc65605b0e12eaecce65e825075bb9fc67' || source === '0bc63badd42ed7735d32c4c6e479bc1f88908274ee00d100b2378e1d027ee843' || source === '12627e4c71be07459341c17242efaaf9e93b026e613f43beee979c975c450298' || source === '0191c4d7a611fd2fba5aefd4985be309aa397db7188da8a790893adf31e72f70' || source === '62f1f7453d93e5dd309986dee2894c76b4fee07c7a4c2e3a8d27abf98694d1e0' || source === 'dc26d4a87723f78a97719cf9ed71afa535620c1be044c57502ec83cace9610d4' || source === 'fdf1a4993020b356126619f968109dcc9d889c19242f1900fac996ef08bf84ac' || source === 'a4d2a7c6100e9c888b3f24c8804fe4646c761805fdbfc7b7ad2a10fc1da1726d' || source === '9b6c35d726f09c5d55879a48fe4dbcff40e10b473a3216ce88f0e999288c5781' || source === '81b9a0517a735951598a080a5deeda55caae8a33687ff99e7f791f734256c09e' || source === '3b81da411c63fb3b648a86d1bc04d8446c0853cff3d5511ec9c0c874d1751feb' || source === '3a3669ec17409883b5705c8044503ef6825972c8a75a90ef700a4829568695ca' || source === 'bbcef0a3103b1ac8983a3ea53f8aee7d7995115891d8e40766135b64bd99b84c' || source === 'd6b987310298fd087ee08d8a7dae66ab867d566ebc7a20f35737d3b419d3ac4d' || source === '618ffdaaf2d499ecd7cf680d60879e3f173e18aa10e7aa8171764d822a7e3755' || source === '4e35723a02ac6547846dc741ea948902791fef6c97e9562505204b234f65afd6' || source === 'f76d7aef72b9d3dc7489f990afead2e4901fbb67b19f036f03fcb7abbeaeb122' || source === 'e6bb2e8e859dfb80309ae119edd40662bd09ffb13fdb473fe52062153f46cc6c' || source === '0aa58e0ee46dd0d1e058f530ce747707db4f97d037afdf60e4352b8ab3d2c0c3' || source === 'c9be2c718ed8dff077b6cbbba072dd8357cc4417109c3faf4f3a556578cffc66' || source === 'cdcfa3a502ad4529a9b726c4de4b1d40a3cf132bb4da84112f10d6dbeafa4700' || source === '27ee0089c32ce1f8976ca10eeda2a745d93970e913c042fc66672b8e1e4ce6f4' || source === '253ed9a82591ab9c2aa765c387036438fcce858052fb9f88430aad2da69ee3d3' || source === 'be812d0bab9c29042c3a611e4d67894ceb5862825fec3688379df9e7a72ab402' || source === '49c10b84ca0ea183e5b1d8056ba0be96a06fcb57a88a5c80a6a64f52b920e9ee' || source === 'fbcf007e30b50cb076f5be5ed4b159b4da91a5e8fbedd092f663fb33268f71c2' || source === '6616439af729e6175b697ee55a182e3c472418e058cd5d7a4bc3e5d21227286f'
            ? '64a30364b2e48e6ed24ae7ce1d93f1f7e39a3cea69a11bf7754d69b647334420'
            : source === '4e403256d5f1722d890776b9d374d9b6e8f28aad82c02deef110b5fe1d45a9ad' || source === '7e7728db01aed01e9871c27c5439255e9eb25bf82b5d9dbfe220ef06474c30e6' || source === '192c9248fee7451250cfd7c74281b249eaf215b25d7d05c304f8833efeaf548a' || source === 'a62196a09d8de5fe7a10403038e23de1cec6a53a46bdc3245008d59c582545fb'
              ? '4e403256d5f1722d890776b9d374d9b6e8f28aad82c02deef110b5fe1d45a9ad'
              : 'b75d0abea46ecd78aab96879e706795b2c0c6b775d4e1c20174e9686f93b15a9',
        ),
      )
    else assert.equal(a.contract.sourceHashes, COMPOSITION_SOURCES)
    assert.doesNotThrow(() => render(a))
  }
  for (const unknown of [undefined, '', '0'.repeat(64), 'f'.repeat(64)])
    assert.throws(() => compositionSourcesFor(unknown), /COMPOSITION_SOURCE_UNREGISTERED/)
})

test('composition source bindings reject stale/current cross-binding and every tampered producer', () => {
  const current = JSON.parse(
    readFileSync(new URL('../engine-build.json', import.meta.url)),
  ).sourceSha256
  const actual = compositionSourcesFor(current)
  const a = fixture()
  a.contract.binding.sourceSha256 = current
  a.contract.binding.browser = '156.0.8078.4'
  assert.throws(() => render(a), /composition pass source hashes/)
  a.contract.sourceHashes = actual
  a.contract.binding.sourceSha256 =
    '5b29142999ca0f06d8d9f151ad0bfeae95b6b75892b70c38a9532b2152de32ec'
  assert.throws(() => render(a), /composition pass source hashes/)
  a.contract.binding.sourceSha256 = current
  for (const path of Object.keys(actual)) {
    a.contract.sourceHashes = { ...actual, [path]: '0'.repeat(64) }
    assert.throws(() => render(a), /composition pass source hashes/)
    a.contract.sourceHashes = { ...actual }
    delete a.contract.sourceHashes[path]
    assert.throws(() => render(a), /composition pass source hashes/)
  }
  a.contract.sourceHashes = { ...actual, foreign: '0'.repeat(64) }
  assert.throws(() => render(a), /composition pass source hashes/)
  a.contract.sourceHashes = actual
  a.contract.binding.sourceSha256 = '0'.repeat(64)
  assert.throws(() => render(a), /COMPOSITION_SOURCE_UNREGISTERED/)
})

test('composition includes independent media, geometry and final layer placement', () => {
  const a = fixture(),
    out = render(a)
  assert.equal(out.media[91], 2 ** -22)
  assert.equal(out.geometry[91], 2 ** -21)
  assert.equal(out.composite[88], half(32 * 3 * 2 ** -22))
  assert.equal(out.composite[91], 1)
  assert.notEqual(out.composite[88], 32 * 2 ** -22, 'old one-pass red')
})
for (const [name, mutate] of [
  ['omitted media', (a) => a.contract.audit.operations.splice(1, 1)],
  ['omitted compositor', (a) => a.contract.audit.operations.splice(3, 1)],
  ['stage order', (a) => a.contract.audit.operations.reverse()],
  [
    'swapped source/output',
    (a) => {
      const m = a.contract.audit.operations[1]
      ;[m.input, m.output] = [m.output, m.input]
    },
  ],
  ['foreign input bytes', (a) => a.input[0]++],
  ['forged checksum', (a) => (a.contract.inputSha256 = '0'.repeat(64))],
  [
    'changed producer',
    (a) =>
      (a.contract.sourceHashes = {
        ...a.contract.sourceHashes,
        [Object.keys(COMPOSITION_SOURCES)[0]]: '0'.repeat(64),
      }),
  ],
  ['unknown source', (a) => (a.contract.binding.sourceSha256 = '0'.repeat(64))],
  [
    'stale composition renderer',
    (a) =>
      (a.contract.sourceHashes = {
        ...a.contract.sourceHashes,
        'src/features/export/utils/client-render-engine.ts':
          '21797780075882f91d96f4a70eea411d77af7f88efa8dcc94cff72a8e3ce5d39',
      }),
  ],
  ['unknown browser', (a) => (a.contract.binding.browser = '149')],
  ['foreign layer resource', (a) => (a.contract.audit.operations[3].layers[1].input.id = 999)],
  [
    'nearest sampler',
    (a) =>
      (a.contract.audit.operations[1].sampler = {
        ...a.contract.audit.operations[1].sampler,
        minFilter: 'nearest',
      }),
  ],
  ['alpha-to-coverage', (a) => (a.contract.audit.draws[0].pipeline.alphaToCoverageEnabled = true)],
  ['sample mask', (a) => (a.contract.audit.draws[0].pipeline.sampleMask = 0)],
  ['viewport', (a) => (a.contract.audit.draws[0].viewport = [0, 0, 4, H, 0, 1])],
  ['scissor', (a) => (a.contract.audit.draws[0].scissor = [0, 0, 4, H])],
  ['draw topology', (a) => (a.contract.audit.draws[0].pipeline.topology = 'triangle-strip')],
  ['missing pass raster', (a) => a.contract.audit.draws.pop()],
  [
    'forged authored params',
    (a) => (a.contract.entry = { ...entry, params: { ...entry.params, frequencyX: 4 } }),
  ],
  [
    'wrong effect',
    (a) => (a.contract.audit.operations[2].effects[0].params = { ...entry.params, frequencyX: 4 }),
  ],
  ['wrong opacity', (a) => (a.contract.audit.operations[1].params.opacity = 0.5)],
  [
    'different placement',
    (a) => (a.contract.audit.operations[1].params.destRect = { x: 1, y: 0, width: W, height: H }),
  ],
  ['different project background', (a) => (a.contract.declaration.backgroundColor = '#ffffff')],
  ['unknown project timing', (a) => (a.contract.declaration.fps = 24)],
  ['unsafe source dimensions', (a) => (a.contract.declaration.tracks[0].items[0].sourceWidth = 16)],
  ['forged effect coordinate', (a) => (a.row.values[16] += 0.01)],
  ['forged base U', (a) => (a.capture.rows[0].results[0].values[0] += 0.01)],
  ['forged base V', (a) => (a.capture.rows[0].results[0].values[1] += 0.01)],
])
  test(name + ' refuses before expected values', () => {
    const a = structuredClone(fixture())
    mutate(a)
    assert.throws(() => render(a))
  })
test('asymmetric data/effect separates order, omitted passes, straight/premultiplied and clipping', () => {
  const e = {
      type: 'gpu-wave',
      params: { amplitudeX: 0.12, amplitudeY: 0.03, frequencyX: 3, frequencyY: 7 },
    },
    a = fixture(e),
    expected = render(a, e),
    base = a.capture.rows[0].results[0].values,
    uv = Array.from({ length: W * H }, (_, i) => base.slice(i * 8, i * 8 + 2)),
    points = Array.from({ length: W * H }, (_, i) =>
      a.row.values
        .slice(i * 32 + 16, i * 32 + 18)
        .concat(a.row.values.slice(i * 32 + 25, i * 32 + 27)),
    )
  const different = (v) =>
    assert(
      v.some((x, i) => x !== expected.composite[i]),
      'mutation must change pixels, not only metadata',
    )
  const old = geometryReference(a.input, W, H, e.type, e.params, points).flatMap((v, i, all) =>
    i % 4 === 3 ? [1] : [half(v * all[Math.floor(i / 4) * 4 + 3])],
  )
  different(old)
  const precomposited = geometryCompositionStages(
    a.input,
    W,
    H,
    entry,
    uv.map(([u, v]) => [u, v, f(f(u * W) - 0.5), f(f(v * H) - 0.5)]),
    uv,
  )
  const reversed = geometryReference(precomposited.composite, W, H, e.type, e.params, points).map(
    half,
  )
  different(reversed)
  different(
    expected.geometry.map((v, i) =>
      i % 4 === 3 ? 1 : half(v * expected.geometry[Math.floor(i / 4) * 4 + 3]),
    ),
  )
  different(expected.composite.map((v, i) => (i % 4 === 3 ? v : Math.max(0, Math.min(1, v)))))
  const straight = geometryCompositionStages(
    a.input.map((v, i) => (i % 4 === 3 ? 1 : v)),
    W,
    H,
    e,
    points,
    uv,
  )
  different(straight.composite)
  assert(expected.composite.some((v) => v < 0))
  assert(expected.composite.some((v) => v > 1))
})
test('transparent bright texels cannot contaminate premultiplied media interpolation', () => {
  const input = [65504, 4, -2, 0, 8, -0.25, 2, 1, 65504, 4, -2, 0, 8, -0.25, 2, 1]
  const uv = Array.from({ length: 4 }, () => [0.5, 0.5]),
    points = uv.map(() => [0.5, 0.5, 0.5, 0.5])
  const actual = geometryCompositionStages(input, 2, 2, entry, points, uv)
  assert.deepEqual(actual.media.slice(0, 4), [8, -0.25, 2, 0.5])
  assert.deepEqual(actual.composite.slice(0, 4), [4, -0.125, 1, 1])
  const wronglyStraightRed = half((65504 + 8) / 2)
  assert.notEqual(actual.media[0], wronglyStraightRed)
})
test('media uses raw-alpha zero rule before store; geometry uses rounded coverage', () => {
  const input = Array.from({ length: 4 }, () => [8, -0.25, 2, 2 ** -25]).flat(),
    uv = Array.from({ length: 4 }, (_, i) => [((i % 2) + 0.5) / 2, (Math.floor(i / 2) + 0.5) / 2]),
    points = uv.map(([u, v]) => [u, v, u * 2 - 0.5, v * 2 - 0.5])
  const actual = geometryCompositionStages(input, 2, 2, entry, points, uv)
  assert.deepEqual(actual.media.slice(0, 4), [8, -0.25, 2, 0])
  assert.deepEqual(actual.geometry, Array(16).fill(0))
  assert.deepEqual(actual.composite.slice(0, 4), [0, 0, 0, 1])
})
test('production readbacks are not reference inputs', () => {
  const a = fixture(),
    before = render(a)
  a.contract.audit.operations.forEach((o) => {
    o.pixels = Array(W * H * 4).fill(999)
  })
  assert.deepEqual(render(a), before)
})
test('noncanonical Float32 aliases refuse instead of changing checksum-bound expected math', () => {
  const a = fixture()
  a.input[0] += 1e-12
  assert.equal(compositionInputSha(a.input), a.contract.inputSha256)
  assert.throws(() => render(a))
})
