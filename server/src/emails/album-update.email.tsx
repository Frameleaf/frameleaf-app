import { toPlainText } from '@react-email/render';
import * as React from 'react';
import { Img, Link, Section, Text } from 'react-email';
import { FrameleafButton } from 'src/emails/components/button.component.js';
import { EmailMessage, useEmailText } from 'src/emails/components/email-locale.js';
import FrameleafLayout from 'src/emails/components/frameleaf.layout.js';
import { AlbumUpdateEmailProps } from 'src/repositories/email.repository.js';
import { replaceTemplateTags } from 'src/utils/replace-template-tags.js';

const THUMBNAIL_SHADOW: React.CSSProperties = {
  boxShadow: 'rgba(50, 50, 93, 0.25) 0px 13px 27px -5px, rgba(0, 0, 0, 0.3) 0px 8px 16px -8px',
};

export const AlbumUpdateEmail = ({
  baseUrl,
  albumName,
  recipientName,
  albumId,
  cid,
  customTemplate,
  showBranding,
}: AlbumUpdateEmailProps) => {
  const translate = useEmailText();
  const templateVars = {
    albumName,
    recipientName,
    albumId,
    baseUrl: baseUrl ?? '',
  };

  const renderedCustomHtml = customTemplate ? replaceTemplateTags(customTemplate, templateVars) : undefined;
  const previewText = renderedCustomHtml ? toPlainText(renderedCustomHtml) : translate('album_update_preview');
  const albumUrl = baseUrl ? `${baseUrl}/albums/${albumId}` : undefined;

  return (
    <FrameleafLayout baseUrl={baseUrl} showBranding={showBranding} preview={previewText}>
      {renderedCustomHtml ? (
        <Text className="m-0">
          <div dangerouslySetInnerHTML={{ __html: renderedCustomHtml }}></div>
        </Text>
      ) : (
        <>
          <Text className="m-0">
            <EmailMessage id="greeting" values={{ name: <strong>{recipientName}</strong> }} />
          </Text>

          <Text>
            <EmailMessage
              id="album_update_body"
              values={{ albumName: <strong>{albumName}</strong>, lineBreak: <br /> }}
            />
          </Text>
        </>
      )}

      {cid && (
        <Section className="flex justify-center my-0">
          <Img className="max-w-[300px] w-full rounded-lg" src={`cid:${cid}`} style={THUMBNAIL_SHADOW} />
        </Section>
      )}

      {albumUrl ? (
        <>
          <Section className="flex justify-center my-6">
            <FrameleafButton href={albumUrl}>{translate('view_album')}</FrameleafButton>
          </Section>

          <Text className="text-xs">
            {translate('album_link_help')}
            <br />
            <Link href={albumUrl}>{albumUrl}</Link>
          </Text>
        </>
      ) : (
        <Text>{translate('no_link_album')}</Text>
      )}
    </FrameleafLayout>
  );
};

AlbumUpdateEmail.PreviewProps = {
  baseUrl: 'https://photos.example.com',
  albumName: 'Trip to Europe',
  albumId: 'b63f6dae-e1c9-401b-9a85-9dbbf5612539',
  recipientName: 'Alan Turing',
  cid: '',
  customTemplate: '',
} as AlbumUpdateEmailProps;

export default AlbumUpdateEmail;
