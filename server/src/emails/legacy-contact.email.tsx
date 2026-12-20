import * as React from 'react';
import { Text } from 'react-email';
import { type EmailMessageKey, useEmailText } from 'src/emails/components/email-locale.js';
import FrameleafLayout from 'src/emails/components/frameleaf.layout.js';

/** FL-833: a legacy contact email (a claim on the owner's library, a reminder, a refusal or a release). */
export type LegacyContactEmailProps = {
  baseUrl?: string;
  showBranding?: boolean;
  title: EmailMessageKey;
  body: EmailMessageKey;
  values: Record<string, string>;
};

export const LegacyContactEmail = ({ baseUrl, showBranding, title, body, values }: LegacyContactEmailProps) => {
  const t = useEmailText();
  const heading = t(title, values);
  return (
    <FrameleafLayout baseUrl={baseUrl} showBranding={showBranding} preview={heading}>
      <Text style={{ fontSize: 18, fontWeight: 600 }}>{heading}</Text>
      {/* ponytail: no button until FL-851 adds the legacy contact page it would open */}
      <Text>{t(body, values)}</Text>
    </FrameleafLayout>
  );
};

export default LegacyContactEmail;
