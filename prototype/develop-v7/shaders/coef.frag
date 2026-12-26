uniform sampler2D src; out vec4 o;
void main() { vec2 m = texelFetch(src, ivec2(gl_FragCoord.xy), 0).xy; float v = max(0.0, m.y - m.x * m.x), a = v / (v + 0.16); o = vec4(a, m.x * (1.0 - a), 0.0, 1.0); }
