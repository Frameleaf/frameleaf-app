// swiftc -O metal.swift -o out; out <data> pipeline.metal: draws the previews with Metal, writes <id>-preview.metal.f32 and times 120 frames.
import Foundation
import Metal

struct Recipe { var ev: Float, tone: Float, amount: Float, halation: Float, hdr: UInt32 }
struct Glow { var dir: SIMD2<Int32>, channel: Int32, pad: Int32 = 0 }
let dir = CommandLine.arguments[1], device = MTLCreateSystemDefaultDevice()!, queue = device.makeCommandQueue()!
let library = try device.makeLibrary(source: String(contentsOfFile: CommandLine.arguments[2], encoding: .utf8), options: nil)
let pipes = try Dictionary(uniqueKeysWithValues: ["luma", "box", "coef", "glow", "final"].map { ($0, try device.makeComputePipelineState(function: library.makeFunction(name: $0)!)) })
func floats(_ name: String) -> [Float] { let d = try! Data(contentsOf: URL(fileURLWithPath: "\(dir)/\(name)")); return d.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) } }
func texture(_ w: Int, _ h: Int, _ data: [Float]? = nil, channels: Int = 4) -> MTLTexture {
    let t = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: channels == 1 ? .r32Float : .rgba32Float, width: w, height: h, mipmapped: false)
    t.usage = [.shaderRead, .shaderWrite]; t.storageMode = .shared
    let texture = device.makeTexture(descriptor: t)!
    guard let data else { return texture }
    var px = data
    if channels == 3 { px = [Float](repeating: 1, count: w * h * 4); for i in 0..<w * h { for k in 0..<3 { px[i * 4 + k] = data[i * 3 + k] } } }
    texture.replace(region: MTLRegionMake2D(0, 0, w, h), mipmapLevel: 0, withBytes: px, bytesPerRow: w * (channels == 1 ? 4 : 16))
    return texture
}
let mask = texture(512, 512, floats("mask.f32"), channels: 1), lut = texture(1024, 1, floats("lut.f32"), channels: 1)
print(device.name)
for line in try String(contentsOfFile: "\(dir)/cases.txt", encoding: .utf8).split(separator: "\n") {
    let c = line.split(separator: " "); guard c[1] == "preview" else { continue }
    let id = c[0], w = Int(c[2])!, h = Int(c[3])!
    let g = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: "\(dir)/\(id)-grid.json"))) as! [String: Int], gw = g["w"]!, gh = g["h"]!
    let photo = texture(w, h, floats("\(id)-preview.f32"), channels: 3), grid = texture(gw, gh, floats("\(id)-grid.f32"), channels: 3)
    let small = (0..<4).map { _ in texture(gw, gh) }, out = texture(w, h)
    func frame(_ ev: Float) {
        let buffer = queue.makeCommandBuffer()!, e = buffer.makeComputeCommandEncoder()!
        func run<T>(_ name: String, _ textures: [MTLTexture], _ value: T) {
            e.setComputePipelineState(pipes[name]!); var v = value
            for (i, t) in textures.enumerated() { e.setTexture(t, index: i) }
            e.setBytes(&v, length: MemoryLayout<T>.stride, index: 0)
            e.dispatchThreads(MTLSize(width: textures[1].width, height: textures[1].height, depth: 1), threadsPerThreadgroup: MTLSize(width: 16, height: 16, depth: 1))
        }
        let r = Recipe(ev: ev, tone: 0.6, amount: 0.8, halation: 0.35, hdr: c[4] == "1" ? 1 : 0), x = SIMD2<Int32>(1, 0), y = SIMD2<Int32>(0, 1)
        run("luma", [grid, small[0]], r); run("glow", [small[0], small[1]], Glow(dir: x, channel: 2)); run("glow", [small[1], small[3]], Glow(dir: y, channel: 0))
        run("box", [small[0], small[1]], x); run("box", [small[1], small[2]], y); run("coef", [small[2], small[0]], r)
        run("box", [small[0], small[1]], x); run("box", [small[1], small[2]], y); run("final", [photo, out, small[2], small[3], mask, lut], r)
        e.endEncoding(); buffer.commit(); buffer.waitUntilCompleted()
        if let error = buffer.error { fatalError("\(error)") }
    }
    frame(0.4)
    var all = [Float](repeating: 0, count: w * h * 4), rgb = [Float](repeating: 0, count: w * h * 3)
    out.getBytes(&all, bytesPerRow: w * 16, from: MTLRegionMake2D(0, 0, w, h), mipmapLevel: 0)
    for i in 0..<w * h { for k in 0..<3 { rgb[i * 3 + k] = all[i * 4 + k] } }
    try rgb.withUnsafeBytes { Data($0) }.write(to: URL(fileURLWithPath: "\(dir)/\(id)-preview.metal.f32"))
    let start = Date(); for i in 0..<120 { frame(Float(i) / 120) }
    print("metal \(id) \(w)x\(h) \(String(format: "%.2f", Date().timeIntervalSince(start) / 120 * 1000)) ms a frame")
}
