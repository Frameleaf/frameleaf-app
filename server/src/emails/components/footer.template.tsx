import * as React from 'react';
import { Text } from 'react-email';
import { useEmailText } from 'src/emails/components/email-locale.js';

export const FrameleafFooter = () => {
  const translate = useEmailText();
  return <Text className="text-center text-sm text-frameleaf-footer">{translate('footer')}</Text>;
};
