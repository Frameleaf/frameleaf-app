// README.md's definition, once, for main.rs (whole photo) and low.rs (strips): feed every row to Grid, then draw rows in any order.
use std::thread;
const W: [f32; 3] = [0.2289746, 0.6917385, 0.0792869];
const FLOOR: f32 = 0.000244140625;
pub fn enc(v: f32) -> f32 { if v <= 0.0031308 { 12.92 * v } else { 1.055 * v.powf(1.0 / 2.4) - 0.055 } }
pub fn dec(v: f32) -> f32 { if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) } }
fn luma(p: &[f32]) -> f32 { p[0] * W[0] + p[1] * W[1] + p[2] * W[2] }
fn bright(e: f32) -> f32 { let t = ((e - 0.6) / 0.4).clamp(0.0, 1.0); t * t * (3.0 - 2.0 * t) * e.min(4.0) }
pub struct Plane { pub d: Vec<f32>, pub w: usize, pub h: usize }
pub struct Recipe { pub ev: f32, pub tone: f32, pub amount: f32, pub hal: f32, pub mask: Plane, pub lut: Vec<f32> }
pub fn cores() -> usize { thread::available_parallelism().unwrap().get() }

pub struct Grid { acc: Vec<f64>, w: usize, h: usize, gw: usize, gh: usize }
impl Grid {
    pub fn new(w: usize, h: usize) -> Grid {
        let s = (512.0 / w.max(h) as f64).min(1.0);
        let (gw, gh) = (((w as f64 * s).round() as usize).max(1), ((h as f64 * s).round() as usize).max(1));
        Grid { acc: vec![0.0; gw * gh * 3], w, h, gw, gh }
    }
    /// Rows y0.. of the photo, in order.
    pub fn add(&mut self, d: &[f32], y0: usize) {
        let (w, gw, sx, sy) = (self.w, self.gw, self.w as f64 / self.gw as f64, self.h as f64 / self.gh as f64);
        let n = d.len() / (w * 3); let mut lines = vec![0f64; n * gw * 3]; let each = n.div_ceil(cores());
        thread::scope(|t| for (part, src) in lines.chunks_mut(each * gw * 3).zip(d.chunks(each * w * 3)) { t.spawn(move || {
            for (row, p) in part.chunks_mut(gw * 3).zip(src.chunks(w * 3)) { for gx in 0..gw { let (l, r) = (gx as f64 * sx, (gx + 1) as f64 * sx);
                for x in l as usize..(r.ceil() as usize).min(w) { let c = r.min((x + 1) as f64) - l.max(x as f64);
                    if c > 0.0 { for k in 0..3 { row[gx * 3 + k] += p[x * 3 + k] as f64 * c; } } } } }
        }); });
        for (j, row) in lines.chunks(gw * 3).enumerate() { let y = (y0 + j) as f64; let first = (y / sy) as usize;
            for gy in first.saturating_sub(1)..(first + 2).min(self.gh) { let cy = ((gy + 1) as f64 * sy).min(y + 1.0) - (gy as f64 * sy).max(y);
                if cy > 0.0 { for k in 0..gw * 3 { self.acc[gy * gw * 3 + k] += row[k] * cy; } } } }
    }
    pub fn cells(&self) -> (Vec<f32>, usize, usize) { let area = self.w as f64 / self.gw as f64 * (self.h as f64 / self.gh as f64); (self.acc.iter().map(|v| (v / area) as f32).collect(), self.gw, self.gh) }
    pub fn finish(self, recipe: Recipe) -> Engine {
        let ev = recipe.ev; let (g, gw, gh) = self.cells(); let n = gw * gh;
        let l: Vec<f32> = g.chunks(3).map(|p| luma(p).max(FLOOR).log2()).collect(); let ll: Vec<f32> = l.iter().map(|v| v * v).collect();
        let seed: Vec<f32> = g.chunks(3).map(|p| bright(luma(p) * ev.exp2())).collect();
        let one = |_: i32| 1f32; let (m, mm) = (separable(&l, gw, gh, 16, &one, true), separable(&ll, gw, gh, 16, &one, true));
        let ca: Vec<f32> = (0..n).map(|i| { let v = (mm[i] - m[i] * m[i]).max(0.0); v / (v + 0.16) }).collect(); let cb: Vec<f32> = (0..n).map(|i| m[i] * (1.0 - ca[i])).collect();
        let plane = |d| Plane { d, w: gw, h: gh };
        Engine { base_a: plane(separable(&ca, gw, gh, 16, &one, true)), base_b: plane(separable(&cb, gw, gh, 16, &one, true)),
            glow: plane(separable(&seed, gw, gh, 18, &|d| (-(d * d) as f32 / 72.0).exp(), false)), w: self.w, h: self.h, r: recipe }
    }
}
fn separable(src: &[f32], w: usize, h: usize, r: i32, weight: &dyn Fn(i32) -> f32, inside: bool) -> Vec<f32> {
    let pass = |from: &[f32], along: usize, across: usize, step: usize, line: usize| { let mut to = vec![0f32; from.len()];
        for l in 0..across { for p in 0..along { let (mut s, mut t) = (0f32, 0f32);
            for d in -r..=r { let q = p as i32 + d; if inside && (q < 0 || q >= along as i32) { continue; }
                let g = weight(d); s += from[l * line + q.clamp(0, along as i32 - 1) as usize * step] * g; t += g; }
            to[l * line + p * step] = s / t; } } to };
    pass(&pass(src, w, h, 1, w), h, w, w, 1)
}
fn at(n: usize, of: usize, cells: usize) -> (usize, usize, f32) { let u = ((n as f32 + 0.5) / of as f32 * cells as f32 - 0.5).clamp(0.0, cells as f32 - 1.0); let i = (u as usize).min(cells.saturating_sub(2)); (i, (i + 1).min(cells - 1), u - i as f32) }
fn mix(p: &Plane, x: (usize, usize, f32), y: (usize, usize, f32)) -> f32 { let v = |a: usize, b: usize| p.d[b * p.w + a]; (v(x.0, y.0) * (1.0 - x.2) + v(x.1, y.0) * x.2) * (1.0 - y.2) + (v(x.0, y.1) * (1.0 - x.2) + v(x.1, y.1) * x.2) * y.2 }

pub struct Engine { base_a: Plane, base_b: Plane, glow: Plane, w: usize, h: usize, r: Recipe }
impl Engine {
    /// Rows y0.. of the photo, linear in; linear out for HDR, sRGB-encoded for SDR.
    pub fn draw(&self, d: &[f32], y0: usize, hdr: bool, out: &mut [f32]) {
        let (w, h, r) = (self.w, self.h, &self.r); let (gw, gh) = (self.glow.w, self.glow.h); let rows = 16; let lut = &r.lut;
        let curve = |v: f32| { let t = v.clamp(0.0, 1.0) * 1023.0; let i = (t as usize).min(1022); lut[i] + (lut[i + 1] - lut[i]) * (t - i as f32) + (v - 1.0).max(0.0) };
        let work = std::sync::Mutex::new(out.chunks_mut(rows * w * 3).enumerate());
        thread::scope(|t| for _ in 0..cores() { t.spawn(|| loop {
            let Some((s, part)) = work.lock().unwrap().next() else { break };
            for (j, line) in part.chunks_mut(w * 3).enumerate() { let local = s * rows + j; let y = y0 + local; let (gy, my) = (at(y, h, gh), at(y, h, r.mask.h));
                for x in 0..w { let p = &d[(local * w + x) * 3..(local * w + x) * 3 + 3]; let gx = at(x, w, gw);
                    let l = luma(p).max(FLOOR).log2(); let b = mix(&self.base_a, gx, gy) * l + mix(&self.base_b, gx, gy); let pivot = 0.18f32.log2();
                    let gain = (pivot + (b + r.ev - pivot) * (1.0 - 0.5 * r.tone) + (l - b) * (1.0 + 0.3 * r.tone) - l).exp2();
                    let weight = r.amount * mix(&r.mask, at(x, w, r.mask.w), my); let gl = r.hal * (mix(&self.glow, gx, gy) - bright(luma(p) * r.ev.exp2())).max(0.0);
                    for (k, tint) in [1.0f32, 0.25, 0.05].into_iter().enumerate() { let mut v = p[k] * gain;
                        if weight > 0.0 { let e = enc(v); v = dec(e + (curve(e) - e) * weight); }
                        v += gl * tint; line[x * 3 + k] = if hdr { v } else { enc(v.clamp(0.0, 1.0)) }; } } }
        }); });
    }
}
