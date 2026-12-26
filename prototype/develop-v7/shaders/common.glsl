#version 300 es
precision highp float;
precision highp sampler2D;
const vec3 W = vec3(0.2289746, 0.6917385, 0.0792869);
const float FLOOR = 0.000244140625;
vec4 smooth4(sampler2D t, vec2 at) { // at: 0 to 1; bilinear by hand, so every device rounds the same way
  ivec2 size = textureSize(t, 0);
  vec2 u = clamp(at * vec2(size) - 0.5, vec2(0.0), vec2(size - 1));
  ivec2 i = min(ivec2(floor(u)), max(size - 2, ivec2(0))), j = min(i + 1, size - 1);
  vec2 f = u - vec2(i);
  return mix(mix(texelFetch(t, i, 0), texelFetch(t, ivec2(j.x, i.y), 0), f.x), mix(texelFetch(t, ivec2(i.x, j.y), 0), texelFetch(t, j, 0), f.x), f.y);
}
