import type { ReactElement } from 'react';
import { Redirect } from '@docusaurus/router';

export default function DocsIndexRedirect(): ReactElement {
  return <Redirect to="/overview/quick-start" />;
}
