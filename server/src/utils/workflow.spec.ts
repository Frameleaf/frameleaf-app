import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { expect, suite, test } from 'vitest';
import { WorkflowType as WfType } from 'src/enum.js';
import { isMethodCompatible as checkCompatibility } from 'src/utils/workflow.js';

suite('isMethodCompatible', () => {
  const compatibilityMatrix: Array<{ trigger: WorkflowTrigger; types: WfType[]; compatible: boolean }> = [
    { trigger: WorkflowTrigger.AssetCreate, types: [WfType.AssetV1], compatible: true },
  ];
  test.each(compatibilityMatrix)(
    'evaluates trigger $trigger against types $types as $compatible',
    ({ trigger, types, compatible }) => expect(checkCompatibility({ types }, trigger)).toBe(compatible),
  );
});
