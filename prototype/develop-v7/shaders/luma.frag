uniform sampler2D grid; uniform float ev; out vec4 o;
void main() {
  float Y = dot(texelFetch(grid, ivec2(gl_FragCoord.xy), 0).rgb, W), l = log2(max(Y, FLOOR)), e = Y * exp2(ev);
  o = vec4(l, l * l, smoothstep(0.6, 1.0, e) * min(e, 4.0), 1.0);
}
