import CoreImage
import Foundation
import Vision
// person.swift <folder> <out>: a person or main-subject mask for every photo that has one.
let a = CommandLine.arguments, ctx = CIContext()
for f in try FileManager.default.contentsOfDirectory(atPath: a[1]).filter({ $0.hasSuffix(".jpg") }).sorted() {
    autoreleasepool {
        guard var im = CIImage(contentsOf: URL(fileURLWithPath: a[1] + "/" + f)) else { return }
        let s = 1536 / max(im.extent.width, im.extent.height); im = im.transformed(by: .init(scaleX: s, y: s))
        guard let cg = ctx.createCGImage(im, from: im.extent.integral) else { return }
        let h = VNImageRequestHandler(cgImage: cg), r = VNGenerateForegroundInstanceMaskRequest(); try? h.perform([r])
        guard let o = r.results?.first, let m = try? o.generateScaledMaskForImage(forInstances: o.allInstances, from: h) else { return }
        try? ctx.writePNGRepresentation(of: CIImage(cvPixelBuffer: m), to: URL(fileURLWithPath: a[2] + "/" + f + ".png"), format: .L8, colorSpace: CGColorSpace(name: CGColorSpace.linearGray)!)
    }
}
