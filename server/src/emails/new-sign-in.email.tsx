import * as React from 'react';
import { Section, Text } from 'react-email';
import type { NewSignInEmailProps } from 'src/repositories/email.repository.js';
import { FrameleafButton } from 'src/emails/components/button.component.js';
import { useEmailText } from 'src/emails/components/email-locale.js';
import FrameleafLayout from 'src/emails/components/frameleaf.layout.js';
import { SIGN_IN_SECURITY_URL } from 'src/utils/sign-in-security.js';

export const NewSignInEmail = ({ baseUrl, showBranding, ...data }: NewSignInEmailProps) => {
  const t = useEmailText();
  return (
    <FrameleafLayout
      baseUrl={baseUrl}
      showBranding={showBranding}
      preview={t(data.kind === 'new-device' ? 'new_sign_in_title' : 'sign_in_failure_title')}
    >
      {data.kind === 'new-device' ? (
        <>
          <Text>{t('new_sign_in_body')}</Text>
          <Text>
            {t('device', { device: data.device })}
            <br />
            {t('place', { place: data.place })}
            <br />
            {t('time', { time: data.time })}
          </Text>
        </>
      ) : (
        <Text>{t('sign_in_attempts_body')}</Text>
      )}
      <Text>{t('sign_in_warning')}</Text>
      {baseUrl && (
        <Section className="my-6">
          <FrameleafButton href={`${baseUrl}${SIGN_IN_SECURITY_URL}`}>{t('this_wasnt_me')}</FrameleafButton>
        </Section>
      )}
    </FrameleafLayout>
  );
};
