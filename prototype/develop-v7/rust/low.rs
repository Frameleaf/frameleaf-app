// low make <f32> <w> <h> <out.jpg> | low pack <f32> <w> <h> <out.jpg> | low strips|whole <data> <in.jpg> <out.jpg> | low compare <a.jpg> <b.jpg> | low gpu <in.jpg> <out.jpg> (high.mjs) | low read <in.jpg> | low exact <a.jpg> <drawn.f32>. Build: README.md.
use std::{env, ffi::CString, fs, io::{Read, Write}, os::raw::{c_char, c_int}, time::Instant};
mod engine;
use engine::*;
#[repr(C)] struct Source { _p: [u8; 0] }
#[repr(C)] struct Target { _p: [u8; 0] }
extern "C" {
    fn source_open(p: *const c_char, w: *mut c_int, h: *mut c_int, headroom: *mut f32) -> *mut Source; fn source_rewind(s: *mut Source); fn source_rows(s: *mut Source, out: *mut f32, n: c_int); fn source_close(s: *mut Source);
    fn target_open(p: *const c_char, w: c_int, h: c_int, headroom: f32) -> *mut Target; fn target_rows(t: *mut Target, d: *const f32, n: c_int); fn target_close(t: *mut Target);
    fn whole_read(p: *const c_char, rgb: *mut f32, w: c_int, h: c_int); fn whole_write(p: *const c_char, rgb: *const f32, w: c_int, h: c_int);
}
const ROWS: usize = 128;
fn f32s(p: &str) -> Vec<f32> { fs::read(p).unwrap().chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect() }
fn bytes(v: &[f32]) -> &[u8] { unsafe { std::slice::from_raw_parts(v.as_ptr() as *const u8, v.len() * 4) } }
fn path(p: &str) -> CString { CString::new(p).unwrap() }
fn open(p: &str) -> (*mut Source, usize, usize, f32) { let (mut w, mut h, mut r) = (0, 0, 0.0); let s = unsafe { source_open(path(p).as_ptr(), &mut w, &mut h, &mut r) }; (s, w as usize, h as usize, r) }
/// Each strip in turn, in one buffer.
fn each(s: *mut Source, w: usize, h: usize, mut f: impl FnMut(&[f32], usize)) { let mut b = vec![0f32; ROWS * w * 3];
    for y in (0..h).step_by(ROWS) { let n = ROWS.min(h - y); unsafe { source_rows(s, b.as_mut_ptr(), n as c_int) }; f(&b[..n * w * 3], y); } }
fn difference(name: &str, a: &[f32], b: &[f32]) { // steps of a 10-bit PQ-like scale: 1/64 of a stop above a small floor
    let mut d: Vec<f32> = a.iter().zip(b).map(|(x, y)| ((x.max(0.0) + 0.01).log2() - (y.max(0.0) + 0.01).log2()).abs()).collect(); let mean = d.iter().map(|v| *v as f64).sum::<f64>() / d.len() as f64;
    let n = d.len() * 99 / 100; let p99 = *d.select_nth_unstable_by(n, f32::total_cmp).1; println!("{name}: average {mean:.4} stops, 99% under {p99:.4}"); }
fn main() {
    let a: Vec<String> = env::args().collect(); let start = Instant::now();
    match a[1].as_str() {
        "make" => unsafe { whole_write(path(&a[5]).as_ptr(), f32s(&a[2]).as_ptr(), a[3].parse().unwrap(), a[4].parse().unwrap()) },
        "pack" => { let (d, w, h) = (f32s(&a[2]), a[3].parse::<usize>().unwrap(), a[4].parse::<usize>().unwrap()); unsafe { let t = target_open(path(&a[5]).as_ptr(), w as c_int, h as c_int, 8.0); target_rows(t, d.as_ptr(), h as c_int); target_close(t) } }
        // For high.mjs: size and grid, then each strip, go out on stdout; the drawn strip comes back on stdin.
        "gpu" => { let (s, w, h, _) = open(&a[2]); let mut grid = Grid::new(w, h); let mut top = 1f32; each(s, w, h, |b, y| { grid.add(b, y); top = b.iter().fold(top, |m, v| m.max(*v)); }); unsafe { source_rewind(s) };
            let (mut o, mut i) = (std::io::stdout().lock(), std::io::stdin().lock()); let (g, gw, gh) = grid.cells(); for n in [w, h, gw, gh, ROWS] { o.write_all(&(n as u32).to_le_bytes()).unwrap(); } o.write_all(bytes(&g)).unwrap(); o.flush().unwrap();
            let t = unsafe { target_open(path(&a[3]).as_ptr(), w as c_int, h as c_int, (top * 4.0).min(10000.0 / 203.0)) }; let mut back = vec![0f32; ROWS * w * 3];
            each(s, w, h, |b, _| { o.write_all(bytes(b)).unwrap(); o.flush().unwrap(); let r = &mut back[..b.len()]; i.read_exact(unsafe { std::slice::from_raw_parts_mut(r.as_mut_ptr() as *mut u8, r.len() * 4) }).unwrap(); unsafe { target_rows(t, r.as_ptr(), (r.len() / (w * 3)) as c_int) } });
            unsafe { target_close(t); source_close(s) } }
        "exact" => { let (_, w, h, _) = open(&a[2]); let mut got = vec![0f32; w * h * 3]; unsafe { whole_read(path(&a[2]).as_ptr(), got.as_mut_ptr(), w as c_int, h as c_int) }; let want = f32s(&a[3]);
            for (lo, hi) in [(0.0f32, 0.02), (0.02, 0.2), (0.2, 1.0), (1.0, 99.0)] { let (x, y): (Vec<f32>, Vec<f32>) = got.iter().zip(&want).filter(|(_, w)| **w >= lo && **w < hi).map(|(g, w)| (*g, *w)).unzip(); if x.len() > 99 { difference(&format!("light {lo} to {hi}, {} values", x.len()), &x, &y); } } }
        "read" | "compare" => { let (s, w, h, _) = open(&a[2]); let mut one = vec![0f32; w * h * 3]; let mut two = one.clone(); unsafe { whole_read(path(&a[2]).as_ptr(), one.as_mut_ptr(), w as c_int, h as c_int) };
            if a[1] == "read" { each(s, w, h, |b, y| two[y * w * 3..][..b.len()].copy_from_slice(b)); } else { unsafe { whole_read(path(&a[3]).as_ptr(), two.as_mut_ptr(), w as c_int, h as c_int) } }
            difference(&a[1], &one, &two); }
        mode => { let (s, w, h, _) = open(&a[3]); let dir = &a[2];
            let r = Recipe { ev: 0.4, tone: 0.6, amount: 0.8, hal: 0.35, mask: Plane { d: f32s(&format!("{dir}/mask.f32")), w: 512, h: 512 }, lut: f32s(&format!("{dir}/lut.f32")) };
            let mut grid = Grid::new(w, h); let times: usize = env::var("TIMES").map_or(1, |v| v.parse().unwrap()); // repeats the drawing, as high.mjs does
            if mode == "strips" { let mut top = 1f32; each(s, w, h, |b, y| { grid.add(b, y); top = b.iter().fold(top, |m, v| m.max(*v)); }); let e = grid.finish(r); unsafe { source_rewind(s) };
                let t = unsafe { target_open(path(&a[4]).as_ptr(), w as c_int, h as c_int, (top * 4.0).min(10000.0 / 203.0)) }; // room for what the edit can brighten, never past PQ's own peak
                let mut out = vec![0f32; ROWS * w * 3];
                each(s, w, h, |b, y| { let o = &mut out[..b.len()]; for _ in 0..times { e.draw(b, y, true, o); } unsafe { target_rows(t, o.as_ptr(), (o.len() / (w * 3)) as c_int) } }); unsafe { target_close(t) };
            } else { let mut d = vec![0f32; w * h * 3]; unsafe { whole_read(path(&a[3]).as_ptr(), d.as_mut_ptr(), w as c_int, h as c_int) }; grid.add(&d, 0); let mut out = vec![0f32; d.len()]; grid.finish(r).draw(&d, 0, true, &mut out);
                if a.len() > 5 { fs::write(&a[5], unsafe { std::slice::from_raw_parts(out.as_ptr() as *const u8, out.len() * 4) }).unwrap(); }
                unsafe { whole_write(path(&a[4]).as_ptr(), out.as_ptr(), w as c_int, h as c_int) } }
            unsafe { source_close(s) }; println!("{mode} {w}x{h} {:.2}s", start.elapsed().as_secs_f32()); }
    }
}
