import { cornerMatrix } from './product-picture';

describe('cornerMatrix', () => {
  it('puts every corner of the design where the picture has it', () => {
    const corners = [
      { x: 0.1, y: 0.2 },
      { x: 0.8, y: 0.1 },
      { x: 0.9, y: 0.9 },
      { x: 0.2, y: 0.7 },
    ];
    const m = cornerMatrix(300, 200, corners, { width: 1000, height: 500 }).slice(9, -1).split(',').map(Number);
    const at = (x: number, y: number) => {
      const w = m[3] * x + m[7] * y + m[15];
      return [(m[0] * x + m[4] * y + m[12]) / w, (m[1] * x + m[5] * y + m[13]) / w];
    };
    for (const [index, [x, y]] of [
      [0, 0],
      [300, 0],
      [300, 200],
      [0, 200],
    ].entries()) {
      const [left, top] = at(x, y);
      expect(left).toBeCloseTo(corners[index].x * 1000);
      expect(top).toBeCloseTo(corners[index].y * 500);
    }
  });
});
