import { toPlainText } from '@react-email/render';
import * as React from 'react';
import { Link, Section, Text } from 'react-email';
import { FrameleafButton } from 'src/emails/components/button.component.js';
import { EmailMessage, useEmailText } from 'src/emails/components/email-locale.js';
import FrameleafLayout from 'src/emails/components/frameleaf.layout.js';
import { WelcomeEmailProps } from 'src/repositories/email.repository.js';
import { replaceTemplateTags } from 'src/utils/replace-template-tags.js';

export const WelcomeEmail = ({
  baseUrl,
  displayName,
  username,
  password,
  customTemplate,
  showBranding,
}: WelcomeEmailProps) => {
  const translate = useEmailText();
  const templateVars = {
    displayName,
    username,
    password,
    baseUrl: baseUrl ?? '',
  };

  const renderedCustomHtml = customTemplate ? replaceTemplateTags(customTemplate, templateVars) : undefined;
  const previewText = renderedCustomHtml ? toPlainText(renderedCustomHtml) : translate('welcome_preview');

  return (
    <FrameleafLayout baseUrl={baseUrl} showBranding={showBranding} preview={previewText}>
      {renderedCustomHtml ? (
        <Text className="m-0">
          <div dangerouslySetInnerHTML={{ __html: renderedCustomHtml }}></div>
        </Text>
      ) : (
        <>
          <Text className="m-0">
            <EmailMessage id="greeting" values={{ name: <strong>{displayName}</strong> }} />
          </Text>

          <Text>{translate('welcome_body')}</Text>

          <Text>
            <strong>{translate('username')}</strong>: {username}
            {password && (
              <>
                <br />
                <strong>{translate('password')}</strong>: {password}
              </>
            )}
          </Text>
        </>
      )}

      {baseUrl ? (
        <>
          <Section className="flex justify-center my-6">
            <FrameleafButton href={`${baseUrl}/auth/login`}>{translate('login')}</FrameleafButton>
          </Section>

          <Text className="text-xs">
            {translate('welcome_link_help')}
            <br />
            <Link href={baseUrl}>{baseUrl}</Link>
          </Text>
        </>
      ) : (
        <Text>{translate('no_link_sign_in')}</Text>
      )}
    </FrameleafLayout>
  );
};

WelcomeEmail.PreviewProps = {
  baseUrl: 'https://photos.example.com/auth/login',
  displayName: 'Alan Turing',
  username: 'alanturing@example.com',
  password: 'mysuperpassword',
} as WelcomeEmailProps;

export default WelcomeEmail;
