import { isServerStrain } from 'src/utils/server-strain.js';

describe('isServerStrain', () => {
  it.each([
    Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }),
    new Error('ffmpeg was killed with signal SIGKILL'),
    new Error('Sharp child closed (SIGKILL)'),
    new Error('ffprobe exited with code null: '),
    new Error('Media process execution deadline exceeded'),
    new Error('Media process stopped making progress'),
    new Error('Job deadline or lease expired'),
    new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
  ])('counts %s', (error) => expect(isServerStrain(error)).toBe(true));

  it.each([
    new Error('Invalid data found when processing input'),
    new Error('Worker stopped'),
    new Error('Input image exceeds pixel limit'),
    undefined,
  ])('does not count %s', (error) => expect(isServerStrain(error)).toBe(false));
});
