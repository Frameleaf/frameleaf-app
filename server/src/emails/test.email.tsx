import * as React from 'react';
import { Link, Row, Text } from 'react-email';
import { EmailMessage, useEmailText } from 'src/emails/components/email-locale.js';
import FrameleafLayout from 'src/emails/components/frameleaf.layout.js';
import { TestEmailProps } from 'src/repositories/email.repository.js';

export const TestEmail = ({ baseUrl, displayName, showBranding }: TestEmailProps) => {
  const translate = useEmailText();

  return (
    <FrameleafLayout baseUrl={baseUrl} showBranding={showBranding} preview={translate('test_preview')}>
      <Text className="m-0">
        <EmailMessage id="greeting" values={{ name: <strong>{displayName}</strong> }} />
      </Text>

      <Text>{translate('test_body')}</Text>

      {baseUrl ? (
        <Row>
          <Link href={baseUrl}>{baseUrl}</Link>
        </Row>
      ) : (
        <Text>{translate('no_link_test')}</Text>
      )}
    </FrameleafLayout>
  );
};

TestEmail.PreviewProps = {
  baseUrl: 'https://photos.example.com',
  displayName: 'Alan Turing',
} as TestEmailProps;

export default TestEmail;
