// The definition in ../README.md on a real iPhone: does it match the reference, and does a slider hold 60 frames a second?
// Shows its results on screen and writes them to Documents/result.txt. build.sh makes and signs it.
import MetalKit
import SwiftUI

struct Recipe { var ev: Float, tone: Float, amount: Float, halation: Float, hdr: UInt32 }
struct Glow { var dir: SIMD2<Int32>, channel: Int32, pad: Int32 = 0 }

final class Engine {
    let device = MTLCreateSystemDefaultDevice()!, queue: MTLCommandQueue, pipes: [String: MTLComputePipelineState]
    let mask: MTLTexture, lut: MTLTexture
    init() throws {
        queue = device.makeCommandQueue()!
        let library = try device.makeLibrary(source: String(contentsOf: Bundle.main.url(forResource: "pipeline", withExtension: "metal")!, encoding: .utf8), options: nil)
        let device = device
        pipes = try Dictionary(uniqueKeysWithValues: ["luma", "box", "coef", "glow", "final"].map { ($0, try device.makeComputePipelineState(function: library.makeFunction(name: $0)!)) })
        mask = Self.texture(device, 512, 512, .r32Float, Self.floats("mask")); lut = Self.texture(device, 1024, 1, .r32Float, Self.floats("lut"))
    }
    static func floats(_ name: String) -> [Float] {
        try! Data(contentsOf: Bundle.main.url(forResource: name, withExtension: "f32")!).withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
    }
    static func texture(_ device: MTLDevice, _ w: Int, _ h: Int, _ format: MTLPixelFormat, _ data: [Float]? = nil) -> MTLTexture {
        let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: format, width: w, height: h, mipmapped: false)
        d.usage = [.shaderRead, .shaderWrite]; d.storageMode = .shared
        let t = device.makeTexture(descriptor: d)!, whole = MTLRegionMake2D(0, 0, w, h)
        guard let data else { return t }
        if format == .r32Float { t.replace(region: whole, mipmapLevel: 0, withBytes: data, bytesPerRow: w * 4); return t }
        var px = [Float](repeating: 1, count: w * h * 4)
        for i in 0..<w * h { for k in 0..<3 { px[i * 4 + k] = data[i * 3 + k] } }
        if format == .rgba32Float { t.replace(region: whole, mipmapLevel: 0, withBytes: px, bytesPerRow: w * 16) }
        else { t.replace(region: whole, mipmapLevel: 0, withBytes: px.map { Float16($0) }, bytesPerRow: w * 8) }
        return t
    }
    struct Photo { let photo, grid, out: MTLTexture, small: [MTLTexture], hdr: Bool }
    func photo(_ px: [Float], _ w: Int, _ h: Int, grid: [Float], _ gw: Int, _ gh: Int, hdr: Bool, _ format: MTLPixelFormat) -> Photo {
        Photo(photo: Self.texture(device, w, h, format, px), grid: Self.texture(device, gw, gh, .rgba32Float, grid), out: Self.texture(device, w, h, format),
              small: (0..<4).map { _ in Self.texture(device, gw, gh, .rgba32Float) }, hdr: hdr)
    }
    func draw(_ p: Photo, ev: Float, into buffer: MTLCommandBuffer) {
        let e = buffer.makeComputeCommandEncoder()!, small = p.small
        func run<T>(_ name: String, _ textures: [MTLTexture], _ value: T) {
            e.setComputePipelineState(pipes[name]!); var v = value
            for (i, t) in textures.enumerated() { e.setTexture(t, index: i) }
            e.setBytes(&v, length: MemoryLayout<T>.stride, index: 0)
            e.dispatchThreads(MTLSize(width: textures[1].width, height: textures[1].height, depth: 1), threadsPerThreadgroup: MTLSize(width: 16, height: 16, depth: 1))
        }
        let r = Recipe(ev: ev, tone: 0.6, amount: 0.8, halation: 0.35, hdr: p.hdr ? 1 : 0), x = SIMD2<Int32>(1, 0), y = SIMD2<Int32>(0, 1)
        run("luma", [p.grid, small[0]], r); run("glow", [small[0], small[1]], Glow(dir: x, channel: 2)); run("glow", [small[1], small[3]], Glow(dir: y, channel: 0))
        run("box", [small[0], small[1]], x); run("box", [small[1], small[2]], y); run("coef", [small[2], small[0]], r)
        run("box", [small[0], small[1]], x); run("box", [small[1], small[2]], y); run("final", [p.photo, p.out, small[2], small[3], mask, lut], r)
        e.endEncoding()
    }
}

/// Graphics times arrive on Metal's own thread.
final class Times: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [Double] = []
    func add(_ t: Double) { lock.withLock { all.append(t) } }
    var values: [Double] { lock.withLock { all } }
}

@MainActor final class Bench: NSObject, ObservableObject, MTKViewDelegate {
    @Published var lines = ["Working…"]
    let engine = try! Engine(), seconds = 30.0, times = Times()
    var big: Engine.Photo?, start = 0.0, last = 0.0, gaps: [Double] = []

    func say(_ s: String) {
        lines.append(s); print(s)
        try? lines.joined(separator: "\n").write(to: URL.documentsDirectory.appending(path: "result.txt"), atomically: true, encoding: .utf8)
    }
    func match() {
        say("\(engine.device.name), iOS \(UIDevice.current.systemVersion), low power mode \(ProcessInfo.processInfo.isLowPowerModeEnabled ? "on" : "off")")
        let cases = try! String(contentsOf: Bundle.main.url(forResource: "cases", withExtension: "txt")!, encoding: .utf8)
        for line in cases.split(separator: "\n") {
            let c = line.split(separator: " "), id = String(c[0]), w = Int(c[2])!, h = Int(c[3])!, hdr = c[4] == "1"
            let g = try! JSONSerialization.jsonObject(with: Data(contentsOf: Bundle.main.url(forResource: "\(id)-grid", withExtension: "json")!)) as! [String: Int]
            let px = Engine.floats("\(id)-preview"), grid = Engine.floats("\(id)-grid"), truth = Engine.floats("\(id)-preview.ref")
            for (name, format) in [("32-bit", MTLPixelFormat.rgba32Float), ("16-bit", .rgba16Float)] {
                let p = engine.photo(px, w, h, grid: grid, g["w"]!, g["h"]!, hdr: hdr, format)
                let b = engine.queue.makeCommandBuffer()!; engine.draw(p, ev: 0.4, into: b); b.commit(); b.waitUntilCompleted()
                if let error = b.error { say("photo \(id) \(name): \(error)"); continue }
                var got = [Float](repeating: 0, count: w * h * 4)
                if format == .rgba32Float { p.out.getBytes(&got, bytesPerRow: w * 16, from: MTLRegionMake2D(0, 0, w, h), mipmapLevel: 0) }
                else { var half = [Float16](repeating: 0, count: w * h * 4); p.out.getBytes(&half, bytesPerRow: w * 8, from: MTLRegionMake2D(0, 0, w, h), mipmapLevel: 0); got = half.map { Float($0) } }
                var worst: Float = 0, sum = 0.0
                for i in 0..<w * h { for k in 0..<3 { let d = abs(got[i * 4 + k] - truth[i * 3 + k]); worst = max(worst, d); sum += Double(d) } }
                say("match photo \(id)\(hdr ? " HDR" : "") \(name): largest \(worst), average \(sum / Double(w * h * 3))")
            }
            if id == "5" { // the same photo repeated to 2,796 x 2,097, the whole screen's long edge
                let W = 2796, H = 2097; var wide = [Float](repeating: 0, count: W * H * 3)
                for y in 0..<H { for x in 0..<W { let s = ((y % h) * w + x % w) * 3, d = (y * W + x) * 3; for k in 0..<3 { wide[d + k] = px[s + k] } } }
                big = engine.photo(wide, W, H, grid: grid, g["w"]!, g["h"]!, hdr: false, .rgba16Float)
            }
        }
        say("Moving a slider for \(Int(seconds)) s at 2796 x 2097. Heat: \(ProcessInfo.processInfo.thermalState.rawValue)")
        start = CACurrentMediaTime(); last = 0
    }
    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}
    func draw(in view: MTKView) {
        guard start > 0, let big, let drawable = view.currentDrawable, let b = engine.queue.makeCommandBuffer() else { return }
        let now = CACurrentMediaTime()
        engine.draw(big, ev: Float(sin((now - start) * 2)), into: b)
        let blit = b.makeBlitCommandEncoder()!, w = min(big.out.width, drawable.texture.width), h = min(big.out.height, drawable.texture.height)
        blit.copy(from: big.out, sourceSlice: 0, sourceLevel: 0, sourceOrigin: MTLOrigin(), sourceSize: MTLSize(width: w, height: h, depth: 1), to: drawable.texture, destinationSlice: 0, destinationLevel: 0, destinationOrigin: MTLOrigin())
        blit.endEncoding(); b.present(drawable)
        let times = times
        b.addCompletedHandler { times.add($0.gpuEndTime - $0.gpuStartTime) }
        b.commit()
        if last > 0 { gaps.append(now - last) }
        last = now
        if now - start >= seconds { start = 0; view.isPaused = true; finish() }
    }
    func finish() {
        let g = times.values.map { $0 * 1000 }, all = g.sorted(), tail = g.suffix(g.count / 5).sorted(), late = gaps.filter { $0 > 0.025 }.count
        func at(_ a: [Double], _ q: Double) -> String { String(format: "%.2f", a[min(a.count - 1, Int(Double(a.count) * q))]) }
        say("\(gaps.count) frames, \(String(format: "%.1f", Double(gaps.count) / gaps.reduce(0, +))) a second of 60; \(late) late")
        say("graphics time a frame: middle \(at(all, 0.5)) ms, slowest 1 % \(at(all, 0.99)) ms; last 6 s middle \(at(tail, 0.5)) ms")
        say("heat after: \(ProcessInfo.processInfo.thermalState.rawValue) (0 normal, 3 critical)"); say("DONE")
    }
}

struct Screen: UIViewRepresentable {
    let bench: Bench
    func makeUIView(context: Context) -> MTKView {
        let v = MTKView(frame: .zero, device: bench.engine.device)
        v.colorPixelFormat = .rgba16Float; v.framebufferOnly = false; v.preferredFramesPerSecond = 60; v.delegate = bench
        return v
    }
    func updateUIView(_ v: MTKView, context: Context) {}
}

@main struct BenchApp: App {
    @StateObject private var bench = Bench()
    var body: some Scene {
        WindowGroup {
            VStack(alignment: .leading) {
                Text(bench.lines.joined(separator: "\n")).font(.footnote).padding()
                Screen(bench: bench)
            }
            .task { UIApplication.shared.isIdleTimerDisabled = true; try? await Task.sleep(for: .seconds(1)); bench.match() }
        }
    }
}
