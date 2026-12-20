import * as React from 'react';
import { Text } from 'react-email';
import { FrameleafButton } from 'src/emails/components/button.component.js';
import FrameleafLayout from 'src/emails/components/frameleaf.layout.js';

export type ContractEmailProps = {
  studioName: string;
  color: string;
  heading: string;
  body: string;
  button?: string;
  url?: string;
};
export const PhotographyContractEmail = ({ studioName, color, heading, body, button, url }: ContractEmailProps) => (
  <FrameleafLayout preview={heading} showBranding={false}>
    <Text style={{ color, fontSize: 22, fontWeight: 600 }}>{studioName}</Text>
    <Text style={{ fontSize: 18, fontWeight: 600 }}>{heading}</Text>
    <Text>{body}</Text>
    {button && url && <FrameleafButton href={url}>{button}</FrameleafButton>}
  </FrameleafLayout>
);

export default PhotographyContractEmail;
