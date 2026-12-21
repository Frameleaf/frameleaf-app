import { serverTestConfig } from './vitest.server-config';

const suiteName = 'e2e:maintenance';
const suitePattern = 'src/specs/maintenance/server/**/*.e2e-spec.ts';

export default await serverTestConfig(suiteName, suitePattern);
