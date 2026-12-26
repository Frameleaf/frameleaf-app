uniform sampler2D src; uniform ivec2 dir; out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), size = textureSize(src, 0); vec2 sum = vec2(0.0); float n = 0.0;
  for (int d = -16; d <= 16; d++) { ivec2 q = p + dir * d; if (all(greaterThanEqual(q, ivec2(0))) && all(lessThan(q, size))) { sum += texelFetch(src, q, 0).xy; n += 1.0; } }
  o = vec4(sum / n, 0.0, 1.0);
}
