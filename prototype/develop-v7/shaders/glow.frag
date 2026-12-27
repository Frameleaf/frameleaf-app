uniform sampler2D src; uniform ivec2 dir; uniform int channel; out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy), last = textureSize(src, 0) - 1; float sum = 0.0, n = 0.0;
  for (int d = -18; d <= 18; d++) { float w = exp(-float(d * d) / 72.0); sum += texelFetch(src, clamp(p + dir * d, ivec2(0), last), 0)[channel] * w; n += w; }
  o = vec4(sum / n, 0.0, 0.0, 1.0);
}
