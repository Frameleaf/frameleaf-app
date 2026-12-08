import * as React from 'react';
import { Link, Section, Text } from 'react-email';
import { ImmichButton } from 'src/emails/components/button.component.js';
import { useEmailText } from 'src/emails/components/email-locale.js';
import ImmichLayout from 'src/emails/components/immich.layout.js';
import type { AutomationMessageEmailProps } from 'src/repositories/email.repository.js';

/**
 * FL-1972: what an automation's "Email me" step sends its owner: their own title and message, and a way
 * back to Automations to change or turn it off. Without a public address it says where to go instead.
 */
export const AutomationMessageEmail = ({ baseUrl, showBranding, title, message }: AutomationMessageEmailProps) => {
  const t = useEmailText();
  const link = baseUrl ? `${baseUrl}/automations` : undefined;
  return (
    <ImmichLayout baseUrl={baseUrl} showBranding={showBranding} preview={title}>
      <Text className="m-0">
        <strong>{title}</strong>
      </Text>
      {message && <Text style={{ whiteSpace: 'pre-line' }}>{message}</Text>}
      <Text className="text-xs">{t('automation_message_why')}</Text>
      {link ? (
        <>
          <Section className="flex justify-center my-6">
            <ImmichButton href={link}>{t('open_automations')}</ImmichButton>
          </Section>
          <Text className="text-xs">
            {t('link_help')}
            <br />
            <Link href={link}>{link}</Link>
          </Text>
        </>
      ) : (
        <Text>{t('no_link_automation')}</Text>
      )}
    </ImmichLayout>
  );
};

AutomationMessageEmail.PreviewProps = {
  baseUrl: 'https://photos.example.com',
  title: 'Cloud Backup failed',
  message: 'Last night’s backup did not finish.',
} as AutomationMessageEmailProps;

export default AutomationMessageEmail;
