uniform sampler2D photo, base, glow, mask, lut; uniform vec2 size; uniform float ev, tone, amount, halation; uniform bool hdr; uniform float top; out vec4 o;
vec3 enc(vec3 v) { return mix(1.055 * pow(max(v, vec3(1e-9)), vec3(1.0 / 2.4)) - 0.055, 12.92 * v, vec3(lessThanEqual(v, vec3(0.0031308)))); }
vec3 dec(vec3 v) { return mix(pow((max(v, vec3(0.0)) + 0.055) / 1.055, vec3(2.4)), v / 12.92, vec3(lessThanEqual(v, vec3(0.04045)))); }
float curve(float v) { float t = clamp(v, 0.0, 1.0) * 1023.0; int i = min(1022, int(t)); return mix(texelFetch(lut, ivec2(i, 0), 0).r, texelFetch(lut, ivec2(i + 1, 0), 0).r, t - float(i)) + max(v - 1.0, 0.0); }
void main() {
  vec2 at = (gl_FragCoord.xy + vec2(0.0, top)) / size; vec3 c = texelFetch(photo, ivec2(gl_FragCoord.xy), 0).rgb;
  const float pivot = -2.473931188; float Y = dot(c, W), l = log2(max(Y, FLOOR)), e0 = Y * exp2(ev); vec2 ab = smooth4(base, at).xy; float B = ab.x * l + ab.y;
  c *= exp2(pivot + (B + ev - pivot) * (1.0 - 0.5 * tone) + (l - B) * (1.0 + 0.3 * tone) - l);
  float weight = amount * smooth4(mask, at).r;
  if (weight > 0.0) { vec3 e = enc(c); c = dec(mix(e, vec3(curve(e.r), curve(e.g), curve(e.b)), weight)); }
  c += halation * max(0.0, smooth4(glow, at).r - smoothstep(0.6, 1.0, e0) * min(e0, 4.0)) * vec3(1.0, 0.25, 0.05);
  o = vec4(hdr ? c : enc(clamp(c, 0.0, 1.0)), 1.0);
}
