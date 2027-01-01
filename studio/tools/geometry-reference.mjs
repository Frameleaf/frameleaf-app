// Independent pinned coordinates and premultiplied bilinear light; no production imports.
export const HDR_GEOMETRY = ['gpu-twirl', 'gpu-wave', 'gpu-bulge', 'gpu-kaleidoscope', 'gpu-mirror', 'gpu-droste'];

/**
 * WGSL lets atan2 err by 4096 ulp (and log and exp by less), which moves a tap, or turns a fold or a wrap the other
 * way at its seam. These [log radius, angle] nudges span that error for the two polar remaps; a conforming result
 * lies between the extremes of the nudged references.
 */
const POLAR_ERROR = 4096 * 2 ** -23;
export const polarNudges = (type) => (type === 'gpu-kaleidoscope' || type === 'gpu-droste'
  ? [-1, 0, 1].flatMap((log) => [-1, 0, 1].map((angle) => [log * POLAR_ERROR, angle * POLAR_ERROR])) : [[0, 0]]);

export function geometryReference(values, width, height, type, params, coordinates, nudge = [0, 0]) {
  if (coordinates && (coordinates.length !== width * height || coordinates.some(pair => ![2,4].includes(pair.length) || !pair.every(Number.isFinite)))) throw Error('INVALID_CALIBRATED_COORDINATES');
  return Array.from({ length: width * height }, (_, i) => {
    let u = (i % width + .5) / width, v = (Math.floor(i / width) + .5) / height;
    if (coordinates) [u,v] = coordinates[i];
    else if (type === 'gpu-wave') {
      v += Math.sin(u * params.frequencyX * 2 * Math.PI) * params.amplitudeX;
      u += Math.sin(v * params.frequencyY * 2 * Math.PI) * params.amplitudeY;
    } else if (type === 'gpu-mirror') {
      if (params.horizontal && u > .5) u = 1 - u;
      if (params.vertical && v > .5) v = 1 - v;
    } else if (type === 'gpu-kaleidoscope') {
      const wedge = 2 * Math.PI / params.segments, turns = (Math.atan2(v - .5, u - .5) + nudge[1] + params.rotation) / wedge;
      const angle = (turns - Math.floor(turns)) * wedge, folded = angle > wedge / 2 ? wedge - angle : angle;
      const radius = Math.hypot(u - .5, v - .5);
      u = Math.cos(folded) * radius + .5;
      v = Math.sin(folded) * radius + .5;
    } else if (type === 'gpu-droste') {
      const aspect = width / height, band = Math.log(Math.max(params.scale, 1.0001));
      const shear = Math.atan2(band, 2 * Math.PI) * Math.max(0, Math.min(2, params.strength));
      const co = Math.max(Math.cos(shear), .001), si = Math.sin(shear);
      const px = (u - params.centerX) * aspect, py = v - params.centerY;
      const log = Math.log(Math.max(Math.hypot(px, py), .0001)) + nudge[0], theta = Math.atan2(py, px) + nudge[1];
      const zx = (log * co - theta * si) / co, angle = (log * si + theta * co) / co + params.spin;
      const radius = Math.exp(zx - band * Math.floor(zx / band));
      u = params.centerX + Math.cos(angle) * radius / aspect;
      v = params.centerY + Math.sin(angle) * radius;
      u -= Math.floor(u);
      v -= Math.floor(v);
    } else {
      const dx = u - params.centerX, dy = v - params.centerY, distance = Math.hypot(dx, dy);
      if (distance < params.radius) {
        if (type === 'gpu-twirl') {
          const factor = 1 - Math.min(distance / Math.max(params.radius, .0001), 1);
          const angle = params.amount * factor * factor;
          u = params.centerX + dx * Math.cos(angle) - dy * Math.sin(angle);
          v = params.centerY + dx * Math.sin(angle) + dy * Math.cos(angle);
        } else if (distance > 0) {
          const safe = Math.max(distance, .0001), next = (safe / params.radius) ** params.amount * params.radius;
          u = params.centerX + dx / safe * next;
          v = params.centerY + dy / safe * next;
        }
      }
    }
    const x = coordinates?.[i].length === 4 ? coordinates[i][2] : u * width - .5, y = coordinates?.[i].length === 4 ? coordinates[i][3] : v * height - .5;
    const left = Math.floor(x), top = Math.floor(y), fx = x - left, fy = y - top;
    const sum = [0, 0, 0, 0];
    for (const [dx, dy, weight] of [[0,0,(1-fx)*(1-fy)], [1,0,fx*(1-fy)], [0,1,(1-fx)*fy], [1,1,fx*fy]]) {
      const at = (Math.max(0, Math.min(height-1, top+dy)) * width + Math.max(0, Math.min(width-1, left+dx))) * 4;
      const alpha = values[at+3];
      sum[3] += alpha * weight;
      for (let c = 0; c < 3; c++) sum[c] += values[at+c] * alpha * weight;
    }
    const coverage = new Float16Array([Math.max(0, Math.min(1, sum[3]))])[0];
    return coverage > 0 ? [...sum.slice(0,3).map(value => Math.max(-65504, Math.min(65504, value/sum[3]))), coverage] : [0,0,0,0];
  }).flat();
}
