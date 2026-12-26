// README.md's definition for iPhone. Compiled from source by metal.swift.
#include <metal_stdlib>
using namespace metal;
typedef texture2d<float, access::read> In;
typedef texture2d<float, access::write> Out;
struct Recipe { float ev, tone, amount, halation; uint hdr; };
constant float3 W = float3(0.2289746, 0.6917385, 0.0792869);
constant float FLOOR = 0.000244140625;
static float4 smooth4(In t, float2 at) {
  int2 size = int2(t.get_width(), t.get_height());
  float2 u = clamp(at * float2(size) - 0.5, float2(0), float2(size - 1));
  int2 i = min(int2(floor(u)), max(size - 2, int2(0))), j = min(i + 1, size - 1);
  float2 f = u - float2(i);
  return mix(mix(t.read(uint2(i)), t.read(uint2(j.x, i.y)), f.x), mix(t.read(uint2(i.x, j.y)), t.read(uint2(j)), f.x), f.y);
}
kernel void luma(In grid [[texture(0)]], Out o [[texture(1)]], constant Recipe &r [[buffer(0)]], uint2 p [[thread_position_in_grid]]) {
  float Y = dot(grid.read(p).rgb, W), l = log2(max(Y, FLOOR)), e = Y * exp2(r.ev);
  o.write(float4(l, l * l, smoothstep(0.6, 1.0, e) * min(e, 4.0), 1), p);
}
kernel void box(In src [[texture(0)]], Out o [[texture(1)]], constant int2 &dir [[buffer(0)]], uint2 p [[thread_position_in_grid]]) {
  int2 size = int2(src.get_width(), src.get_height()); float2 sum = 0; float n = 0;
  for (int d = -16; d <= 16; d++) { int2 q = int2(p) + dir * d; if (all(q >= 0) && all(q < size)) { sum += src.read(uint2(q)).xy; n += 1; } }
  o.write(float4(sum / n, 0, 1), p);
}
kernel void coef(In src [[texture(0)]], Out o [[texture(1)]], uint2 p [[thread_position_in_grid]]) {
  float2 m = src.read(p).xy; float v = max(0.0, m.y - m.x * m.x), a = v / (v + 0.16); o.write(float4(a, m.x * (1 - a), 0, 1), p);
}
struct Glow { int2 dir; int channel; };
kernel void glow(In src [[texture(0)]], Out o [[texture(1)]], constant Glow &g [[buffer(0)]], uint2 p [[thread_position_in_grid]]) {
  int2 last = int2(src.get_width(), src.get_height()) - 1; float sum = 0, n = 0;
  for (int d = -18; d <= 18; d++) { float w = exp(-float(d * d) / 72.0); sum += src.read(uint2(clamp(int2(p) + g.dir * d, int2(0), last)))[g.channel] * w; n += w; }
  o.write(float4(sum / n, 0, 0, 1), p);
}
static float3 enc(float3 v) { return select(1.055 * pow(max(v, 1e-9), 1.0 / 2.4) - 0.055, 12.92 * v, v <= 0.0031308); }
static float3 dec(float3 v) { return select(pow((max(v, 0.0) + 0.055) / 1.055, 2.4), v / 12.92, v <= 0.04045); }
static float curve(In lut, float v) { float t = clamp(v, 0.0, 1.0) * 1023; int i = min(1022, int(t)); return mix(lut.read(uint2(i, 0)).r, lut.read(uint2(i + 1, 0)).r, t - float(i)) + max(v - 1, 0.0); }
kernel void final(In photo [[texture(0)]], Out o [[texture(1)]], In base [[texture(2)]], In halo [[texture(3)]], In mask [[texture(4)]], In lut [[texture(5)]],
                  constant Recipe &r [[buffer(0)]], uint2 p [[thread_position_in_grid]]) {
  float2 at = (float2(p) + 0.5) / float2(o.get_width(), o.get_height()); float3 c = photo.read(p).rgb;
  const float pivot = -2.473931188; float Y = dot(c, W), l = log2(max(Y, FLOOR)), e0 = Y * exp2(r.ev); float2 ab = smooth4(base, at).xy; float B = ab.x * l + ab.y;
  c *= exp2(pivot + (B + r.ev - pivot) * (1 - 0.5 * r.tone) + (l - B) * (1 + 0.3 * r.tone) - l);
  float weight = r.amount * smooth4(mask, at).r;
  if (weight > 0) { float3 e = enc(c); c = dec(mix(e, float3(curve(lut, e.r), curve(lut, e.g), curve(lut, e.b)), weight)); }
  c += r.halation * max(0.0, smooth4(halo, at).r - smoothstep(0.6, 1.0, e0) * min(e0, 4.0)) * float3(1, 0.25, 0.05);
  o.write(float4(r.hdr ? c : enc(clamp(c, 0.0, 1.0)), 1), p);
}
