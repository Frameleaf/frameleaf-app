import * as React from 'react';
import { Section, Text } from 'react-email';
import { ImmichButton } from 'src/emails/components/button.component.js';
import { type EmailMessageKey, useEmailText } from 'src/emails/components/email-locale.js';
import ImmichLayout from 'src/emails/components/immich.layout.js';

/** FL-833: a legacy contact email (a claim on the owner's library, a reminder, a refusal or a release). */
export type LegacyContactEmailProps = {
  baseUrl?: string;
  showBranding?: boolean;
  title: EmailMessageKey;
  body: EmailMessageKey;
  button: EmailMessageKey;
  values: Record<string, string>;
  /** Relative to the server's address; the button shows only when the server has one. */
  path: string;
};

export const LegacyContactEmail = ({
  baseUrl,
  showBranding,
  title,
  body,
  button,
  values,
  path,
}: LegacyContactEmailProps) => {
  const t = useEmailText();
  const heading = t(title, values);
  return (
    <ImmichLayout baseUrl={baseUrl} showBranding={showBranding} preview={heading}>
      <Text style={{ fontSize: 18, fontWeight: 600 }}>{heading}</Text>
      <Text>{t(body, values)}</Text>
      {baseUrl && (
        <Section className="my-6">
          <ImmichButton href={`${baseUrl}${path}`}>{t(button)}</ImmichButton>
        </Section>
      )}
    </ImmichLayout>
  );
};

export default LegacyContactEmail;
