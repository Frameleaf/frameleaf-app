// Independent base-only fragment raster witness; no effect/sampler imports.
export async function probeBaseRaster(device, width, height, production) {
  const independent = `struct VertexOutput { @builtin(position) position:vec4f, @location(0) uv:vec2f, @location(1) @interpolate(flat) tri:u32 };
@vertex fn vertexMain(@builtin(vertex_index) i:u32)->VertexOutput {
 let corners=array<vec2f,6>(vec2f(0.,1.),vec2f(1.,1.),vec2f(0.,0.),vec2f(0.,0.),vec2f(1.,1.),vec2f(1.,0.));
 let uv=corners[i]; var result:VertexOutput;result.position=vec4f(2.*uv.x-1.,1.-2.*uv.y,0.,1.);result.uv=uv;result.tri=i/3u;return result;
}`

  const rows = []
  for (const [W, H] of [[width, height]]) {
    const states = {
      dimensions: [W, H],
      viewport: [0, 0, W, H, 0, 1],
      scissor: [0, 0, W, H],
      sampleCount: 1,
      sampleMask: 4294967295,
      topology: 'triangle-list',
      drawVertices: 6,
      alphaToCoverageEnabled: false,
    }
    const results = []
    for (const kind of ['independent', 'production', 'productionTriangle']) {
      let vertex = !['production', 'productionTriangle'].includes(kind) ? independent : production
      if (kind === 'productionTriangle')
        vertex = vertex
          .replace(
            '@location(0) uv: vec2f,',
            '@location(0) uv: vec2f,\n@location(1) @interpolate(flat) tri:u32,',
          )
          .replace(
            'output.uv = uvs[vertexIndex];',
            'output.uv = uvs[vertexIndex];\noutput.tri=vertexIndex/3u;',
          )

      const actualState = states
      const fragment = `@group(0) @binding(0) var<storage,read_write> output:array<vec4f>;
 @fragment fn fragmentMain(input:VertexOutput)->@location(0) vec4f {let x=u32(input.position.x);let y=u32(input.position.y);let pixel=y*${W}u+x;output[pixel*2u]=vec4f(input.uv,input.position.xy);output[pixel*2u+1u]=vec4f(f32(pixel),${kind === 'production' ? '99.0' : 'f32(input.tri)'},${W}.0,${H}.0);return vec4f(0.,0.,0.,1.);}`
      const buffer = device.createBuffer({
        size: W * H * 32,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      })
      const read = device.createBuffer({
        size: W * H * 32,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      })
      const texture = device.createTexture({
        size: [W, H],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      })
      try {
        device.pushErrorScope('validation')
        const module = device.createShaderModule({ code: vertex + fragment })
        const pipeline = device.createRenderPipeline({
          layout: 'auto',
          vertex: { module, entryPoint: 'vertexMain' },
          fragment: { module, entryPoint: 'fragmentMain', targets: [{ format: 'rgba8unorm' }] },
          primitive: { topology: 'triangle-list' },
          multisample: { count: 1, mask: 0xffffffff, alphaToCoverageEnabled: false },
        })
        const group = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer } }],
        })
        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [
            {
              view: texture.createView(),
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
        })
        pass.setViewport(...actualState.viewport)
        pass.setScissorRect(...actualState.scissor)
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, group)
        pass.draw(6)
        pass.end()
        enc.copyBufferToBuffer(buffer, 0, read, 0, W * H * 32)
        device.queue.submit([enc.finish()])
        const error = await device.popErrorScope()
        if (error) throw Error(error.message)
        await read.mapAsync(GPUMapMode.READ)
        const mapped = read.getMappedRange()
        results.push({
          kind,
          state: actualState,
          values: Array.from(new Float32Array(mapped)),
          bits: Array.from(new Uint32Array(mapped)),
          shader: vertex + fragment,
        })
        read.unmap()
      } finally {
        buffer.destroy()
        read.destroy()
        texture.destroy()
      }
    }
    rows.push({ states, results })
  }
  const info = { vendor: device.adapterInfo.vendor, architecture: device.adapterInfo.architecture }
  return { adapter: info, rows }
}

export function validateBaseRaster(capture, envelope, binding) {
  const check = (condition, label) => {
    if (!condition) throw Error('RASTER_' + label)
  }
  check(
    (binding.browser === '148.0.7778.96' &&
      (binding.sourceSha256 ===
        'e38c2512b0ac3b16f37488192687977440f0e083bac4e4456b71e0adf5c00689' ||
        binding.sourceSha256 ===
          '614abe7d7fb4b1b17442b32dbab1f90e31c9297bf4c6657a2fa9bec3a9c3e711' ||
        binding.sourceSha256 ===
          'a90bde5db2117561f3cbce4e23e7b118660741eb7adb6a39ea12eb5bbeab559f' ||
        binding.sourceSha256 ===
          '01983a71b49ed5721ed9692b6bfd92b3122c651b7f48d1a5c7e675007f410156' ||
        binding.sourceSha256 ===
          '5615c48d57f39c36dbdf19754bca16813990fb47060832b1394f1be9e97ac6ad' ||
        binding.sourceSha256 ===
          '680d0070383b0b7d5721a9cd874325abc19b3d635490b90d0f0d90b72b67d5c0' ||
        binding.sourceSha256 ===
          'c212cc40fde85a70a9054489b2da1a15dec75cea6bd9e9333230875d68a2d470' ||
        binding.sourceSha256 ===
          '6a94f497df2b949fe43059094ed7cdaff656b06dd47422021fc55b079c7f7889' ||
        binding.sourceSha256 ===
          '86795b1fd91eca8d7804ce35c00930b36f507d6675287ffce9d621ac5c28b959' ||
        binding.sourceSha256 ===
          '7c83bc88923abb5e8995544567d437d260461569ef5dfaf14b893a4d664d9481' ||
        binding.sourceSha256 ===
          '5b29142999ca0f06d8d9f151ad0bfeae95b6b75892b70c38a9532b2152de32ec' ||
        binding.sourceSha256 ===
          'e7e93f672603b71a38a9500439ae7e44353405f4ddc707482bf539f87d5b9f8d' ||
        binding.sourceSha256 ===
          '38fe01f4393ad7c6c10462fbb03fffc545215e9da745e5d37f9f15a70fcaa904' ||
        binding.sourceSha256 ===
          '723f55c7faae8dc989406bbf7df7a1f795ef1d2053b17379fb71beb87005fcca' ||
        binding.sourceSha256 ===
          '6718da5bc961bc4ad4eb5a96f4e4d158bfce331fc8087f16729a09da1ac0e4a3' ||
        binding.sourceSha256 ===
          '19daa0b620454002022c6eac56b13537c232fe5270104021e5c9c6b63f884c4c' ||
        binding.sourceSha256 ===
          'cb8c9b6ec30597c44a26cead6dc11fba3770870192b156c68c8ddfe7e032a54f' ||
        binding.sourceSha256 ===
          '85ef9a025dba470a1cb73d0a1ee6616a0e8d428602567fe7d9930959215dd302' ||
        binding.sourceSha256 ===
          '2f020b4240175b0ee7e4d75110582b0015c981171761d1021a15fce38b98418e' ||
        binding.sourceSha256 ===
          '6d1edf68bb2d67195f3cfa5a58b78fe1c36148069934efef3060962d199e645d' ||
        binding.sourceSha256 ===
          '1a5fb80a4729b569646bc258c4815fbcabd79d0bc13f0910ad0cdc43ce29ed7e' ||
        binding.sourceSha256 ===
          'f0fb723b695efa8d1ea5af4a9ab5e7523f112f6bad76a582ae964e02152e65d9' ||
        binding.sourceSha256 ===
          '365ce48c4403f764bb77fee14b78fd0b154dd7906106748ee5790e0c3b8af424' ||
        binding.sourceSha256 ===
          '1d91e981316146386b98192d087f140b9752e391476a8805a1bce302c546bdee' ||
        binding.sourceSha256 ===
          '86c3c5b8cab095d45df4c18601185de27b9f3a5b5ca64dc393f2b80c54e3a07d' ||
        binding.sourceSha256 ===
          '2be3c9aace8167be04a94878541a2fb5cb874d69274e9b05465596801a6d95e9' ||
        binding.sourceSha256 ===
          '2c892d4445da5b1e390a9505a82d34ac402cbef5e6bd2f1f88d532aa61e0d6f7' ||
        binding.sourceSha256 ===
          'fbff0121cec558d07244fa17d2959b148a5ac2c840ae3b7185c7f5ca9809c578' ||
        binding.sourceSha256 ===
          '1acc086ce7d5ae97e50f010b7de4c8f540af195c506fb73573e66aacbad9ae80' ||
        binding.sourceSha256 ===
          '3aed97c3a3e98844f1d742d1d53acc6094a6b92e478c4db1bd27ac972c7a66ce' ||
        binding.sourceSha256 ===
          'de67658c3f4c3eb30aaa5afdcea62c79993d8375c1923931a9dd36316b550db6' ||
        binding.sourceSha256 ===
          'e2821a958f1da55ac5f03b641b9e2f18fe82d0e283ef63e5149cb1b31045215b' ||
        binding.sourceSha256 ===
          '11c977ef51aaf616ae0a0e7be1ff1ecf33ba0ebac8e155d3fc2e2454223a5a0d')) ||
      (binding.browser === '156.0.8078.4' &&
        (binding.sourceSha256 ===
          'f4fce3ae0293ca9ab3587ef12e014d384ef6b0aa4d043e3f4b3492402014d20c' ||
          binding.sourceSha256 ===
            '0c69a72edaca2861c5d4fad86b6b3e4ba9bb088bb65ffceace32d7b046fa5164' ||
          binding.sourceSha256 ===
            'e3f7e88e3e38e6ace377a230b47ec41f9197db373cbb5932024dd94b9b67c7e9' ||
          // FL-450 locked-lane drag refusal changes timeline UI only, not the raster producers.
          binding.sourceSha256 ===
            '804a204a22f3f9bb43dce373782c83fd2f2ffeebcd24934568663c844c73d0e6' ||
          // The audio-only repair retains the same raster producers and Chromium version.
          binding.sourceSha256 ===
            'dc17859f6f1646565d4072901c0001fd7b27e4a152ede2f2143c5998bcea063a' ||
          // FL-505 Node 22.23.4 pin retains the same raster producers and Chromium version.
          binding.sourceSha256 ===
            '9e607ca9e5b9105c4afdb7029fc1386ebd53a4eecc481ab8e68da08ca3b658cf' ||
          // FL-562 transcript editing changes the transcript panel and timeline edits only.
          binding.sourceSha256 ===
            'd13b629e99bb4d9de6dd5e884398fffa2e096d01ce74c225ccbf6f4771b2e79b' ||
          // FL-597 speed ramps and freeze frames change timeline edits only.
          binding.sourceSha256 ===
            '93880a2af32099583dc46fa966a3c05af00764abed9b5fe9ca4a83650b8cc61a' ||
          // FL-597 speed ramps: captions follow their segments, mismatched companions refused
          binding.sourceSha256 ===
            '82d966797e81fa8bf99218583b8fe11495dda584e52052d90adfc151d543b42e' ||
          // FL-598/FL-623 dialogue loudness match and master true-peak limiter on speed ramps; changes no composition or raster producer.
          binding.sourceSha256 ===
            '83b80381237c83cdcee242dcc3e94f5a4f15256ae9e6a1611ce74059721d5bce' ||
          // FL-599/FL-626 colour match through grades and HDR on loudness and speed ramps; changes no composition or raster producer.
          binding.sourceSha256 ===
            'e974867a3a3553395cb4a7e94b199d16e9c3c03c3b5cc722afe46567b91fb232' ||
          // FL-596/FL-627 motion tracking and tracking box on colour match, loudness and speed ramps; changes no composition or raster producer.
          binding.sourceSha256 ===
            'c2786f427993a90cffa5c776b346b9c7e845ec0b5e56cb83247fb46a77e34c6f' ||
          // FL-595/FL-628 multicam editing and angle viewer on motion tracking, colour match, loudness and speed ramps; changes no composition or raster producer.
          binding.sourceSha256 ===
            'ce172d5b6b4a910f0d7e2bd59afbddb2b4d4407f1b3975715189ecdaa73e9a47' ||
          // FL-640 word-by-word captions (caption cues, subtitle text and caption UI) on multicam; changes no composition or raster producer.
          binding.sourceSha256 ===
            'b75d0abea46ecd78aab96879e706795b2c0c6b775d4e1c20174e9686f93b15a9' ||
          // FL-638 Stabilise: only a stabilised video clip draws differently (through its correction).
          binding.sourceSha256 ===
            '192c9248fee7451250cfd7c74281b249eaf215b25d7d05c304f8833efeaf548a' ||
          // FL-641 caption languages (translated caption tracks, voice-over and the Languages card) on Stabilise; changes no composition or raster producer.
          binding.sourceSha256 ===
            'a62196a09d8de5fe7a10403038e23de1cec6a53a46bdc3245008d59c582545fb' ||
          // FL-636 the bin's Library view changes the media bin only, no composition or raster producer.
          binding.sourceSha256 ===
            '7e7728db01aed01e9871c27c5439255e9eb25bf82b5d9dbfe220ef06474c30e6' ||
          // FL-637 clean up voice changes a clip's audio source only; changes no composition or raster producer.
          binding.sourceSha256 ===
            '4e403256d5f1722d890776b9d374d9b6e8f28aad82c02deef110b5fe1d45a9ad' ||
          // FL-639 Cut out the subject: client-render-engine.ts refuses cut-outs on the linear HDR route; raster unchanged.
          binding.sourceSha256 ===
            'fbcf007e30b50cb076f5be5ed4b159b4da91a5e8fbedd092f663fb33268f71c2' ||
          // FL-685 Parakeet loads from the Frameleaf model mirror; raster unchanged.
          binding.sourceSha256 ===
            '6616439af729e6175b697ee55a182e3c472418e058cd5d7a4bc3e5d21227286f' ||
          // FL-722 CodeRabbit fixes (file LUT uniforms, roll lock, a comment); raster unchanged.
          binding.sourceSha256 ===
            '49c10b84ca0ea183e5b1d8056ba0be96a06fcb57a88a5c80a6a64f52b920e9ee' ||
          // FL-686 toolbar link removal; raster unchanged.
          binding.sourceSha256 ===
            'cdcfa3a502ad4529a9b726c4de4b1d40a3cf132bb4da84112f10d6dbeafa4700' ||
          // FL-731–733 editor workflows; verified raster producers unchanged.
          binding.sourceSha256 ===
            '27ee0089c32ce1f8976ca10eeda2a745d93970e913c042fc66672b8e1e4ce6f4' ||
          // FL-734–736 workflows; verified raster producers unchanged.
          binding.sourceSha256 ===
            '253ed9a82591ab9c2aa765c387036438fcce858052fb9f88430aad2da69ee3d3' ||
          // FL-1120 inspector copy and panel placement; raster producers unchanged.
          binding.sourceSha256 ===
            'be812d0bab9c29042c3a611e4d67894ceb5862825fec3688379df9e7a72ab402' ||
          // FL-1304 transcribe dialog and caption insertion; raster producers unchanged.
          binding.sourceSha256 ===
            'c9be2c718ed8dff077b6cbbba072dd8357cc4417109c3faf4f3a556578cffc66' ||
          // FD-27 local caption draft review; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '0aa58e0ee46dd0d1e058f530ce747707db4f97d037afdf60e4352b8ab3d2c0c3' ||
          // FD-27 rollback error handling; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'e6bb2e8e859dfb80309ae119edd40662bd09ffb13fdb473fe52062153f46cc6c' ||
          // FL-1429 Cloud caption batches; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'f76d7aef72b9d3dc7489f990afead2e4901fbb67b19f036f03fcb7abbeaeb122' ||
          // FL-642 windowed limiter and split-part colour match; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '4e35723a02ac6547846dc741ea948902791fef6c97e9562505204b234f65afd6' ||
          // FL-1555 sound crossfades; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '618ffdaaf2d499ecd7cf680d60879e3f173e18aa10e7aa8171764d822a7e3755' ||
          // FL-1563 marker ranges; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'd6b987310298fd087ee08d8a7dae66ab867d566ebc7a20f35737d3b419d3ac4d' ||
          // FL-1564 new transitions; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'bbcef0a3103b1ac8983a3ea53f8aee7d7995115891d8e40766135b64bd99b84c' ||
          // FL-1559 grading effects; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '3a3669ec17409883b5705c8044503ef6825972c8a75a90ef700a4829568695ca' ||
          // FL-1558 LUT references; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '3b81da411c63fb3b648a86d1bc04d8446c0853cff3d5511ec9c0c874d1751feb' ||
          // FL-1561 sound channel mapping; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '81b9a0517a735951598a080a5deeda55caae8a33687ff99e7f791f734256c09e' ||
          // FL-1562 project fonts; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '9b6c35d726f09c5d55879a48fe4dbcff40e10b473a3216ce88f0e999288c5781' ||
          // FL-1556 HDR transitions and grades; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'a4d2a7c6100e9c888b3f24c8804fe4646c761805fdbfc7b7ad2a10fc1da1726d' ||
          // FL-1562 editor controls (fonts, transition sound, channels, markers, grade panels); raster producer bytes unchanged.
          binding.sourceSha256 ===
            'fdf1a4993020b356126619f968109dcc9d889c19242f1900fac996ef08bf84ac' ||
          // FL-1819/FL-1822 upstream fixes, theme accent and Studio wording; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'dc26d4a87723f78a97719cf9ed71afa535620c1be044c57502ec83cace9610d4' ||
          // FL-1830 resource policy for the Frameleaf model mirror; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '62f1f7453d93e5dd309986dee2894c76b4fee07c7a4c2e3a8d27abf98694d1e0' ||
          // FL-1822 the editor's tab bar in place of its header; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '0191c4d7a611fd2fba5aefd4985be309aa397db7188da8a790893adf31e72f70' ||
          // FL-1822 inspector controls laid out as the approved Studio; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '12627e4c71be07459341c17242efaaf9e93b026e613f43beee979c975c450298' ||
          // FL-1822 selection handles and the timeline toolbar; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '0bc63badd42ed7735d32c4c6e479bc1f88908274ee00d100b2378e1d027ee843' ||
          // FL-1822 track heads and the Align row in Transform; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '926bc6200a4c1221056b19ff3b2878dc65605b0e12eaecce65e825075bb9fc67' ||
          // FL-1822 the media bin laid out as the approved Studio; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '23af4f1aabfd81a53909eb907a3d51acb51392b0b98bca06b748c6eca080536d' ||
          // FL-1822 the Add panel and two-tone transition previews; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '3ac1e51c2bb62cdd299b8912a1080fc8dc4e559eb439eabf59368bba1b90b25c' ||
          // FL-1822 the keyframes lane's header and labels; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '7bf91610b9e5169164d516910acd08a18ff905506bcbfd597f2216a4248d761b' ||
          // FL-1822 the colour workspace's grading rows, wheel values, curves and scopes header; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '3e370166b4723cebd729da3d0a5be033f003ade966dfbdcd9b48c2edbafc367d' ||
          // FL-1822 the Keyboard shortcuts and Editor settings dialogs restyled; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'ce724b328bdb2bfffaca09bbbb6a55a35bc9f166a40262bec81a480e1b2df0db' ||
          // FL-1822 default photo and transition lengths in Editor settings; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '39fb6738dcf99ffcf04d7b73e72b24b0e8988a0e0a93f1883bc855db1a009741' ||
          // FL-1822 the Audio, Captions and Transcript workspace tabs; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '6c5e608dea365d31407dc456b84d25e28b3ddaf8934ebd7f82dc73d7657ce677' ||
          // FL-1822 the Restore tab that opens the host's Restore panel; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '55ddee801bdf97f445aa0ef49d0e141fdfbf2481a756e465c8f3c8fa80dbae34' ||
          // FL-1822 Basic hides advanced editor tools; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'e0cd1a91849639adbaa22f9058cc7c3895ee31068533ce73fc9086c99287b395' ||
          // FL-1822 Editor settings writes lengths in the host's number format; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'eb8bd3cad28c2c808ad2d64714b1e71224639d6e7006f4b9304b11d1ec697c46' ||
          // FL-1822 Add > Titles gains the approved Studio's title styles; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'fab442c9929363129ea2adc61295d7a633618aefbd8381324bbbf5b05271a5ab' ||
          // FL-1822 Edit's keyframes lane rows, diamond column and Easing menu; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'f190fc7e390d41772b8c35deeb1821aa07f036dcfb20548edbd2de5dfca7bbd2' ||
          // FL-1822 panel titles and the Colour clip strip; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'e1ea739148d1305a8943d659bb67504b76764c1ab7d324cd5585126e24d68016' ||
          // FL-1822 Basic Color keeps the primaries' sliders; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'e541a40fbf2e404ace9df8dcef9a1c8d5fe7c02d4564dbcc43ff75dfb32b3c3b' ||
          // FL-1822 polish leftovers across the restyled editor (sizes, theme borders, routed words); raster producer bytes unchanged.
          binding.sourceSha256 ===
            '31b0ea48ac87cbd9117ab1b225ea7fb0bcaab4601333675c5a386685f3b73a87' ||
          // FL-1560 timecode settings, source timecode and x/1001 project rates; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '64a30364b2e48e6ed24ae7ce1d93f1f7e39a3cea69a11bf7754d69b647334420' ||
          // FL-1556 every transition and grade in HDR; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'a6974ad6b356f58bf78b51f9768fd234f0206d68c1a96f6c059dcaeb7486c1c0' ||
          // FL-1644 any title font weight from 100 to 900; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'eb0f9dcc014bcfec56cbbd9d9f89d26429feb473af1e6844ae606a1c244bc9ea' ||
          // FL-1629 title strikethrough, all caps and small caps; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'ca11897d8a9deadd24086a1c4917ffc2869a957bc1777f51f45b5fcb1c045fb1' ||
          // FL-2064 the clip menu's Cloud caption count; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'bb250376b4b1d9681e792d61ed6867065032bebe4107827239665c77b80df379' ||
          // FL-1629 title strokes, shadows and gradient change text style and its painters only; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'b7260140903f8b881c20680d97bcfed90a0da19d85fb0e46baa1ee12692938e2' ||
          // FL-2117 FL-2118 panels, tabs and time read-outs of the editor only; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '57cc9b3929f7b6fdf3abb57e087f3c208b5b6da6a55a942fdec0257862338fa9' ||
          // FL-2297 the Master meter's scale labels only; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'e9b3d5f9eaad735a5034cb29eb4b6c3013a8ffd96f2456ad5e6156a04a1b1d79' ||
          // FL-2495 a hook for another arrangement of the editor's panels only; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '6b47d714de6bd4a01aa40d351584fd9ec1607ff26c02165341904d1704cc2e9b' ||
          // FL-2495 hides the preview's title overlay completely; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'e03c99419a196e5b7bc2c0c73ffd1eb1b90ffb1fe6d6307305fdb4c6abcefb11' ||
          // FL-2495 draws the frame again after an edit replaced the render pump; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'b1bd19b0bdebabc410929cfba7525e28832773c082d71f39a6c1321cf1c1664a' ||
          // FL-2496 draws the paused preview frame again after the host replaces the media; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '71a91ecbc007a2a9c48d2b07594a31794ae166ef55650f83e13ab7dcb6de8b78' ||
          // FL-2496: a place for the 2.0 look's timeline buttons, and names on the media rail; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'bca108ff220c0197df0f84ed9fe9ebf2cc553ad3aa0933f0264ff236732a229d' ||
          // FL-2496: the missing media dialog says what happened instead of a text key; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'cec059b3a29aac09d8746b6eafd13ee8233f75b3aff76ff9d3ba450f2d16e134' ||
          // FL-2496: the track names and their tracks stay side by side when a button in the names takes the focus; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'ccaeffb38c59a9099c2033b554c4291306eb1ed63e3f99e20d42b7a1b480f735' ||
          // FL-2496: a running sound review survives a look at another tab with nothing chosen; the clip Color grades can be asked for; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '51bc440f33b6fe2ac274ee2456285f3670d3061b47b3970a722b27acc8c41718' ||
          // FL-2496: the timeline's extra buttons are asked for in a module of their own, so its header does not reach the editor's layouts; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '1a11198fbcf79ba34e2236417eaafa606c26b1fb0eb0c59678c991c7e3153e67' ||
          // the track names tell the tracks only of a scroll of their own; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '13922fe4675fd50891cd0ace3f5bcd94abaf7b196a01a9667e5f678eecd67c03' ||
          // another layout of the editor saves nothing for the classic one; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '2c0a1fa7ed8ff9224ea76b429d6eb72947430c3ddb830f5b211651e7ef1928b9' ||
          // a sound audition stops when its panel goes out of sight; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '4f15139ee5ea25646a2a16e3366c80fa2e06438233c8be9c84ee432de14b5842' ||
          // two sections of the inspector no longer share a key; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '0295f47343b2ef26c48930ce9521f94a4cc79df5325796ef65f36279dc4d953c' ||
          // another layout of the editor leaves the classic timeline and media heights alone; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'cc4f82f385db70a6247f4cba092286db656672688e4deac1ee0d592857110eab' ||
          // FL-2496: a sound review started with nothing selected waits while a clip is selected; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '9435d1154feef9a2eb47ba63b09213e3167d2a08f4684332afbfe374b41d256a' ||
          // FL-2511 mono and stereo sound mix as stereo; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'caf494e2439ede86b19cb32c8d8ade0f8e7187a8aff4d6477ca3e96f1319b373' ||
          // FL-2511 deleting on a locked track is refused with a reason; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '55fc29ff903559181e3b82a90f333262114611026c47d25e274f6982eef628a4' ||
          // FL-2511 a voice mix looks up its media like an export; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'fc982bfb0724589d01907494b1448b8e5b35983468562de7fed55b484fd28290' ||
          // FL-2511 fonts are never fetched from another server; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '42c63505bad5ed77a0eb069aa755a12b1ed1b6f8928375a96775b5ba9752e5dd' ||
          // FL-2511 a drawn mask lasts as long as its clip, and says what it is; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '7cfcfed74fa637001a5218a5118f05978c387ba4e0b8aa04dcabde7ca03169dc' ||
          // FL-2511 a take has the person's own time, and a second press never discards it; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '4d11353d615e2f0cfc5fd07e23b0227bf38a09222170a6f02f2ff5d709e233bf' ||
          // FL-2511 photos keep their picture on the timeline of a reopened project; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'e70a7a2f278517d012ac030150313c9f940c6ace816041be75badfee10fcd5c7' ||
          // the meters' own words can be translated; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '64dae1cb5a46b4860c0ccad7791008f0ec19a017f35e38f2b540b48d7144a9c8' ||
          // a video that cannot be read is refused, not drawn black; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '1af12f24f6479d14979bfa838a3601b3b753dfee2dff6a0f401ea171d6f887ac' ||
          // clip.delete of the published protocol keeps its rule; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '7e6c7884fd75f96836cbe0c25b84d0ed8f04b18ae4368db92ede1871184ad6e4' ||
          // an HDR frame opens its media first, as every other export does; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'fbbd7ac875241260406f25fcd889f44474c9c961a4cb1d2bf9e13e653f54eb22' ||
          // only a video the film shows can stop it; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '58b3995d5ee5546c321cf90660d9c89608e65a610690942dcd251873e699f410' ||
          // the strict entry's tests have a decoder; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '7d05ffeb04b44a77117e9b2ee60c8ef94dd0df7f73739b95bfb29213b84ebd21' ||
          // every clip of the range is checked first; only served fonts are offered; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'b5deaa0a939009e344f8e673132a6db3ac6679a20e0ad4f9e9973ff81590ff50' ||
          // caption styles use served fonts and an older caption says so; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '2987183658b9d771ef9e75de460be72e32ee82f43196277bdf399bc6a9efc06f' ||
          // the caption font note looks at every chosen transcript clip; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '4127d5201ef23657a8d2ff26cc1291dbff5ffdb15ee7e2d3d38b3e6e95d3d4d1' ||
          // FL-2511: an MPEG-TS file is read from zero; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '64ed83c224e3b05c1b4377dbbb85a7c75bf19e86e8d99437911e3d29acae830e' ||
          // FL-2511: exported films are BT.709 in limited range; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '14ad9bee28f86a745c052f84b55ce29602bc008c8799bbb9cc1e190911e691d1' ||
          // FL-2511: in the preview a mono clip plays on both sides next to stereo sound, as in the film. The shared input of the sound graph filled the left side only.; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '97488290d735169ad4007cefb55cef16648c14d59c118bef1582b6c6b2c9bf22' ||
          // FL-2511: in a transition between a clip with sound and one without, the sound fades over the whole transition, in the preview, its meters and the film. It stopped at the cut, halfway through the dissolve.; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '0c228ee199ff348d620d1ed2ecde2382d9e760f299cbafa6dbabb3971ed0196c' ||
          // FL-2521: keep one float signal renderer open across frames of an HDR export; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'f27890b3ec1a26837320ac40c89a17045a26d558f289bc15068d86f9c321b8d2' ||
          // FL-1617: transitions on titles and one-sided clip edges; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '9b2d4cb83669e417149be6baa819b56661cf57cff2f48810c1208c69acbb15ce' ||
          // FL-1618: per-clip input colour space / log decode and project colour settings; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '88d7f96606689cc11a0cb6a28440aaceb10f8e50a51c16aab526614bfc80110b' ||
          // FL-1639: frame blending and optical-flow retiming; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '09fdc29e5abc32e124cf2c4fb2b2d6e3b4104e77f02f42cbd95c4d92e28a8679' ||
          // FL-1619: chroma key custom colour, luma key, video noise reduction and drop shadow; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '63390246ef0dd316c37cd37585546062c07e9f93da1e1769e3d777055de505d4' ||
          // FL-1628: sound effects stack on sound clips and sample-accurate edges; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '4712e6406d7d5d872eb035480b2b642b296e376c5435c0746a3e04f3e1960ed5' ||
          // FL-1621/FL-1616/FL-1620: timeline generators, gradient wipe transition, and grade nodes; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'b41c38ba1d3c9b50ff7f56e6fc763cf06de11a3f8f01b8d9909da7d936d76be5' ||
          // FL-1622: a second sequence keeps its caption settings; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '5f42610e9dad25c3155a2abf3fa82e801e494b6069c1ba8731ba195a2f9cc2d6' ||
          // FL-1639: retimed clips blend two source frames on the GPU route; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '4923498a44fe56716cbe9d155401b27c7c1b04437688cb4aa0f87a5b4598495b' ||
          // FL-1622: the main sequence keeps its name and caption settings; raster producer bytes unchanged.
          binding.sourceSha256 ===
            '982e03ac95ec007c3233c35d25cb6cdf4c52a615a86c547401885dd815891bf6' ||
          // FL-97: type-only fixes for the engine type check; raster producer bytes unchanged.
          binding.sourceSha256 ===
            'c7f10afb13b60d14237f9147b6cf650977f61fe243a4c80768ff07edb09b3e7f')),
    'SOURCE_BROWSER',
  )
  check(
    envelope.receipts.every((r) => r.quadSha256 === binding.quadSha256),
    'QUAD',
  )
  const adapter = capture.adapter
  const backend =
    adapter.vendor === 'google' && adapter.architecture === 'swiftshader'
      ? 'swift'
      : adapter.vendor === 'apple' && adapter.architecture === 'metal-3'
        ? 'metal'
        : null
  check(backend !== null, 'BACKEND')
  const args =
    backend === 'swift'
      ? [
          '--enable-unsafe-webgpu',
          '--use-angle=swiftshader',
          '--use-vulkan=swiftshader',
          '--enable-features=Vulkan',
          '--disable-accelerated-2d-canvas',
        ]
      : [
          '--enable-unsafe-webgpu',
          '--enable-features=Vulkan',
          '--ignore-gpu-blocklist',
          '--use-angle=metal',
        ]
  check(JSON.stringify(binding.backendArgs) === JSON.stringify(args), 'BACKEND_ARGS')
  check(capture.rows.length === 1, 'COUNT')
  const row = capture.rows[0],
    [W, H] = row.states.dimensions
  const fixed = envelope.envelopes.find((e) => e.backend === backend && e.W === W && e.H === H)
  check(fixed !== undefined, 'UNKNOWN_DIMENSIONS')
  const expectedState = { ...fixed.state, alphaToCoverageEnabled: false }
  check(JSON.stringify(row.states) === JSON.stringify(expectedState), 'STATE')
  check(row.results.length === 3, 'PIPELINES')
  const bits = (value) => new Uint32Array(new Float32Array([value]).buffer)[0]
  for (const kind of ['independent', 'production', 'productionTriangle']) {
    const r = row.results.find((r) => r.kind === kind)
    check(r !== undefined, 'PIPELINE')
    check(JSON.stringify(r.state) === JSON.stringify(expectedState), 'STATE')
    check(
      r.values.length === W * H * 8 &&
        r.bits.length === r.values.length &&
        r.values.every((v) => Number.isFinite(v) && Math.fround(v) === v),
      'SIZE_FINITE',
    )
    for (const c of fixed.components) {
      const v = r.values[c.pixel * 8 + c.component]
      check(bits(v) === r.bits[c.pixel * 8 + c.component] && v >= c.low && v <= c.high, 'UV')
    }
    for (let i = 0; i < W * H; i++) {
      const x = i % W,
        y = Math.floor(i / W)
      check(
        r.values[i * 8 + 2] === x + 0.5 &&
          r.values[i * 8 + 3] === y + 0.5 &&
          r.values[i * 8 + 4] === i &&
          r.values[i * 8 + 6] === W &&
          r.values[i * 8 + 7] === H,
        'PIXEL',
      )
      if (kind !== 'production')
        check(r.values[i * 8 + 5] === ((2 * y + 1) * W > (2 * x + 1) * H ? 0 : 1), 'TRIANGLE')
    }
  }
  const original = row.results.find((r) => r.kind === 'independent')
  for (const r of row.results)
    for (let i = 0; i < W * H; i++)
      for (let c = 0; c < 4; c++)
        check(r.bits[i * 8 + c] === original.bits[i * 8 + c], 'PRODUCTION_BITS')
  return {
    backend,
    width: W,
    height: H,
    state: expectedState,
    components: fixed.components,
    binding,
  }
}
