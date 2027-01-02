type Point = { x: number; y: number };

/**
 * The CSS transform that puts a box of `width` by `height` on four corners of a picture (top left, top right, bottom
 * right, bottom left, as shares of it) shown at `shown`. Its transform origin is its top left corner.
 */
export function cornerMatrix(
  width: number,
  height: number,
  corners: Point[],
  shown: { width: number; height: number },
) {
  const [a, b, c, d] = corners.map(({ x, y }) => ({ x: x * shown.width, y: y * shown.height }));
  const sum = { x: a.x - b.x + c.x - d.x, y: a.y - b.y + c.y - d.y };
  const right = { x: b.x - c.x, y: b.y - c.y };
  const left = { x: d.x - c.x, y: d.y - c.y };
  const by = right.x * left.y - left.x * right.y || 1;
  const g = (sum.x * left.y - left.x * sum.y) / by;
  const h = (right.x * sum.y - sum.x * right.y) / by;
  const column = (to: Point, k: number, size: number) => [
    (to.x - a.x + k * to.x) / size,
    (to.y - a.y + k * to.y) / size,
    0,
    k / size,
  ];
  return `matrix3d(${[...column(b, g, width), ...column(d, h, height), 0, 0, 1, 0, a.x, a.y, 0, 1].join(',')})`;
}
