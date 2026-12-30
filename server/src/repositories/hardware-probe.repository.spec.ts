import { HardwareProbeRepository, parseCpuInfoModel } from 'src/repositories/hardware-probe.repository.js';

describe(HardwareProbeRepository.name, () => {
  describe('parseCpuInfoModel', () => {
    it('extracts x86 model name and collapses extra whitespace', () => {
      const cpuinfo = [
        'processor\t: 0',
        'vendor_id\t: GenuineIntel',
        'model name\t: Intel(R)   Celeron(R)  J4125 CPU @ 2.00GHz  ',
        'cpu MHz\t\t: 2000.000',
      ].join('\n');
      expect(parseCpuInfoModel(cpuinfo)).toBe('Intel(R) Celeron(R) J4125 CPU @ 2.00GHz');
    });

    it('extracts ARM Model when x86 model name is absent', () => {
      const cpuinfo = ['processor\t: 0', 'BogoMIPS\t: 108.00', 'Model\t\t: Raspberry Pi 5 Model B Rev 1.0'].join('\n');
      expect(parseCpuInfoModel(cpuinfo)).toBe('Raspberry Pi 5 Model B Rev 1.0');
    });

    it('falls back to Hardware when neither model name nor Model is present', () => {
      const cpuinfo = ['processor\t: 0', 'Hardware\t: Rockchip RK3588'].join('\n');
      expect(parseCpuInfoModel(cpuinfo)).toBe('Rockchip RK3588');
    });

    it('returns null for empty or unrecognized cpuinfo', () => {
      expect(parseCpuInfoModel('')).toBeNull();
      expect(parseCpuInfoModel('processor\t: 0\nBogoMIPS\t: 108.00\n')).toBeNull();
    });
  });

  describe('readHostCpuAndMemory', () => {
    it('reads non-empty processor name and positive memory size on the running host', async () => {
      const repo = new HardwareProbeRepository();
      const result = await repo.readHostCpuAndMemory();
      expect(typeof result.memoryBytes).toBe('number');
      expect(result.memoryBytes).toBeGreaterThan(0);
      expect(Number.isSafeInteger(result.memoryBytes)).toBe(true);
      expect(result.cpuModel === null || (typeof result.cpuModel === 'string' && result.cpuModel.length > 0)).toBe(
        true,
      );
    });
  });
});
