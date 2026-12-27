// rustc -O -C target-cpu=native rust/main.rs -o out; out <data> preview|full [id]: the whole photo in memory, one thread per core.
use std::{env, fs, time::Instant};
mod engine;
use engine::*;
fn f32s(p: String) -> Vec<f32> { fs::read(p).unwrap().chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect() }
fn main() {
    let a: Vec<String> = env::args().collect(); let (dir, kind) = (&a[1], &a[2]);
    for line in fs::read_to_string(format!("{dir}/cases.txt")).unwrap().lines() {
        let c: Vec<&str> = line.split(' ').collect(); if c[1] != kind || (a.len() > 3 && a[3] != c[0]) { continue; }
        let (w, h, hdr): (usize, usize, bool) = (c[2].parse().unwrap(), c[3].parse().unwrap(), c[4] == "1");
        let recipe = Recipe { ev: 0.4, tone: 0.6, amount: 0.8, hal: 0.35, mask: Plane { d: f32s(format!("{dir}/mask.f32")), w: 512, h: 512 }, lut: f32s(format!("{dir}/lut.f32")) };
        let d = f32s(format!("{dir}/{}-{kind}.f32", c[0])); let start = Instant::now();
        let mut grid = Grid::new(w, h); grid.add(&d, 0); let mut out = vec![0f32; d.len()]; grid.finish(recipe).draw(&d, 0, hdr, &mut out);
        println!("rust {} {kind} {w}x{h} {:.2}s", c[0], start.elapsed().as_secs_f32());
        fs::write(format!("{dir}/{}-{kind}.rust.f32", c[0]), unsafe { std::slice::from_raw_parts(out.as_ptr() as *const u8, out.len() * 4) }).unwrap();
    }
}
