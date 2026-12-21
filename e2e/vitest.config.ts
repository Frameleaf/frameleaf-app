import { serverTestConfig } from './vitest.server-config';

const suiteName = 'e2e:server';
const suitePattern = 'src/specs/server/**/*.e2e-spec.ts';

export default await serverTestConfig(suiteName, suitePattern);
