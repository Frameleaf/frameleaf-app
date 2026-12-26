// rustc -O -C target-cpu=native rust/main.rs -o out; out <data> preview|full [id]: README.md's definition, one thread per core.
use std::{env, fs, thread, time::Instant};
const W: [f32; 3] = [0.2289746, 0.6917385, 0.0792869];
const FLOOR: f32 = 0.000244140625;
fn f32s(p: String) -> Vec<f32> { fs::read(p).unwrap().chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect() }
fn enc(v: f32) -> f32 { if v <= 0.0031308 { 12.92 * v } else { 1.055 * v.powf(1.0 / 2.4) - 0.055 } }
fn dec(v: f32) -> f32 { if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) } }
fn luma(p: &[f32]) -> f32 { p[0] * W[0] + p[1] * W[1] + p[2] * W[2] }
fn bright(e: f32) -> f32 { let t = ((e - 0.6) / 0.4).clamp(0.0, 1.0); t * t * (3.0 - 2.0 * t) * e.min(4.0) }
struct Plane { d: Vec<f32>, w: usize, h: usize }
fn grid(d: &[f32], w: usize, h: usize) -> (Vec<f32>, usize, usize) {
    let s = (512.0 / w.max(h) as f64).min(1.0);
    let (gw, gh) = (((w as f64 * s).round() as usize).max(1), ((h as f64 * s).round() as usize).max(1));
    let (sx, sy) = (w as f64 / gw as f64, h as f64 / gh as f64);
    let mut out = vec![0f32; gw * gh * 3];
    let cores = thread::available_parallelism().unwrap().get();
    let rows = gh.div_ceil(cores);
    thread::scope(|t| for (n, part) in out.chunks_mut(rows * gw * 3).enumerate() { t.spawn(move || {
        let mut row = vec![0f64; gw * 3];
        for (j, line) in part.chunks_mut(gw * 3).enumerate() {
            let gy = n * rows + j; let (top, bottom) = (gy as f64 * sy, (gy + 1) as f64 * sy); let mut acc = vec![0f64; gw * 3];
            for y in top as usize..(bottom.ceil() as usize).min(h) {
                let cy = bottom.min((y + 1) as f64) - top.max(y as f64); if cy <= 0.0 { continue; }
                row.fill(0.0);
                for gx in 0..gw { let (l, r) = (gx as f64 * sx, (gx + 1) as f64 * sx);
                    for x in l as usize..(r.ceil() as usize).min(w) { let c = r.min((x + 1) as f64) - l.max(x as f64);
                        if c > 0.0 { for k in 0..3 { row[gx * 3 + k] += d[(y * w + x) * 3 + k] as f64 * c; } } } }
                for k in 0..gw * 3 { acc[k] += row[k] * cy; }
            }
            for k in 0..gw * 3 { line[k] = (acc[k] / (sx * sy)) as f32; }
        } }); });
    (out, gw, gh)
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
fn main() {
    let a: Vec<String> = env::args().collect(); let (dir, kind) = (&a[1], &a[2]);
    let (ev, tone, amount, hal) = (0.4f32, 0.6f32, 0.8f32, 0.35f32);
    let mask = Plane { d: f32s(format!("{dir}/mask.f32")), w: 512, h: 512 }; let lut = f32s(format!("{dir}/lut.f32"));
    for line in fs::read_to_string(format!("{dir}/cases.txt")).unwrap().lines() {
        let c: Vec<&str> = line.split(' ').collect(); if c[1] != kind || (a.len() > 3 && a[3] != c[0]) { continue; }
        let (w, h, hdr): (usize, usize, bool) = (c[2].parse().unwrap(), c[3].parse().unwrap(), c[4] == "1");
        let d = f32s(format!("{dir}/{}-{kind}.f32", c[0])); let start = Instant::now();
        let (g, gw, gh) = grid(&d, w, h); let n = gw * gh;
        let l: Vec<f32> = g.chunks(3).map(|p| luma(p).max(FLOOR).log2()).collect(); let ll: Vec<f32> = l.iter().map(|v| v * v).collect();
        let seed: Vec<f32> = g.chunks(3).map(|p| bright(luma(p) * ev.exp2())).collect();
        let one = |_: i32| 1f32; let (m, mm) = (separable(&l, gw, gh, 16, &one, true), separable(&ll, gw, gh, 16, &one, true));
        let ca: Vec<f32> = (0..n).map(|i| { let v = (mm[i] - m[i] * m[i]).max(0.0); v / (v + 0.16) }).collect(); let cb: Vec<f32> = (0..n).map(|i| m[i] * (1.0 - ca[i])).collect();
        let base_a = Plane { d: separable(&ca, gw, gh, 16, &one, true), w: gw, h: gh }; let base_b = Plane { d: separable(&cb, gw, gh, 16, &one, true), w: gw, h: gh };
        let glow = Plane { d: separable(&seed, gw, gh, 18, &|d| (-(d * d) as f32 / 72.0).exp(), false), w: gw, h: gh };
        let curve = |v: f32| { let t = v.clamp(0.0, 1.0) * 1023.0; let i = (t as usize).min(1022); lut[i] + (lut[i + 1] - lut[i]) * (t - i as f32) + (v - 1.0).max(0.0) };
        let mut out = vec![0f32; d.len()]; let rows = 64;
        let work = std::sync::Mutex::new(out.chunks_mut(rows * w * 3).enumerate());
        thread::scope(|t| for _ in 0..thread::available_parallelism().unwrap().get() { t.spawn(|| loop {
            let Some((s, part)) = work.lock().unwrap().next() else { break };
            for (j, line) in part.chunks_mut(w * 3).enumerate() { let y = s * rows + j; let (gy, my) = (at(y, h, gh), at(y, h, 512));
                for x in 0..w { let p = &d[(y * w + x) * 3..(y * w + x) * 3 + 3]; let gx = at(x, w, gw);
                    let l = luma(p).max(FLOOR).log2(); let b = mix(&base_a, gx, gy) * l + mix(&base_b, gx, gy); let pivot = 0.18f32.log2();
                    let gain = (pivot + (b + ev - pivot) * (1.0 - 0.5 * tone) + (l - b) * (1.0 + 0.3 * tone) - l).exp2();
                    let weight = amount * mix(&mask, at(x, w, 512), my); let gl = hal * (mix(&glow, gx, gy) - bright(luma(p) * ev.exp2())).max(0.0);
                    for (k, tint) in [1.0f32, 0.25, 0.05].into_iter().enumerate() { let mut v = p[k] * gain;
                        if weight > 0.0 { let e = enc(v); v = dec(e + (curve(e) - e) * weight); }
                        v += gl * tint; line[x * 3 + k] = if hdr { v } else { enc(v.clamp(0.0, 1.0)) }; } } }
        }); });
        println!("rust {} {kind} {w}x{h} {:.2}s", c[0], start.elapsed().as_secs_f32());
        fs::write(format!("{dir}/{}-{kind}.rust.f32", c[0]), unsafe { std::slice::from_raw_parts(out.as_ptr() as *const u8, out.len() * 4) }).unwrap();
    }
}
