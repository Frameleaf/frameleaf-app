import * as React from 'react';
import { Section, Text } from 'react-email';
import { ImmichButton } from 'src/emails/components/button.component.js';
import ImmichLayout from 'src/emails/components/immich.layout.js';

/** FL-833: a legacy contact notice (a claim on the owner's library, a reminder, a refusal or a release). */
export type LegacyContactEmailProps = {
  baseUrl?: string;
  showBranding?: boolean;
  heading: string;
  body: string;
  button?: string;
  /** Relative to the server's address; the button shows only when the server has one. */
  path?: string;
};

export const LegacyContactEmail = ({ baseUrl, showBranding, heading, body, button, path }: LegacyContactEmailProps) => (
  <ImmichLayout baseUrl={baseUrl} showBranding={showBranding} preview={heading}>
    <Text style={{ fontSize: 18, fontWeight: 600 }}>{heading}</Text>
    <Text>{body}</Text>
    {baseUrl && button && path && (
      <Section className="my-6">
        <ImmichButton href={`${baseUrl}${path}`}>{button}</ImmichButton>
      </Section>
    )}
  </ImmichLayout>
);

export default LegacyContactEmail;
