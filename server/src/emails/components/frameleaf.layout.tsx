import * as React from 'react';
import {
  Body,
  Container,
  Font,
  Head,
  Hr,
  Html,
  Img,
  Preview,
  Section,
  Tailwind,
  Text,
  pixelBasedPreset,
} from 'react-email';
import { EmailLocaleContext } from 'src/emails/components/email-locale.js';
import { FrameleafFooter } from 'src/emails/components/footer.template.js';
import { getFrameleafEmailLogoUrl } from 'src/emails/components/frameleaf-logo.js';

interface FrameleafLayoutProps {
  children: React.ReactNode;
  preview: string;
  baseUrl?: string;
  showBranding?: boolean;
}

const TAILWIND_THEME_CONFIG = {
  presets: [pixelBasedPreset],
  theme: {
    extend: {
      colors: {
        'frameleaf-primary': '#4250AF',
        'frameleaf-bg': 'white',
        'frameleaf-fg': 'black',
        'frameleaf-gray': '#F6F6F4',
        'frameleaf-footer': '#6A737D',
      },
      fontFamily: {
        sans: ['Overpass', 'sans-serif'],
        mono: ['Overpass Mono', 'monospace'],
      },
    },
  },
};

const OVERPASS_WEB_FONT = {
  url: 'https://fonts.gstatic.com/s/overpass/v13/qFdH35WCmI96Ajtm81GrU9vyww.woff2',
  format: 'woff2' as const,
};

const RTL_EMAIL_LOCALES = new Set(['ar', 'fa', 'ur']);

export const FrameleafLayout = ({ children, preview, baseUrl, showBranding = true }: FrameleafLayoutProps) => {
  const locale = React.useContext(EmailLocaleContext);
  const dir = RTL_EMAIL_LOCALES.has(locale) ? 'rtl' : 'ltr';

  return (
    <Html lang={locale} dir={dir}>
      <Tailwind config={TAILWIND_THEME_CONFIG}>
        <Head>
          <Font
            fontFamily="Overpass"
            fallbackFontFamily="sans-serif"
            webFont={OVERPASS_WEB_FONT}
            fontWeight="100 900"
            fontStyle="normal"
          />
        </Head>
        <Preview>{preview}</Preview>
        <Body dir={dir} className="bg-[#F4F4f4] my-auto mx-auto px-2 font-sans text-base text-gray-800">
          <Container className="my-[40px] mx-auto max-w-[465px]">
            <Section className="my-6 p-12 border border-red-400 rounded-[50px] bg-gray-50">
              {showBranding && (
                <Section className="flex justify-center mb-12">
                  {baseUrl ? (
                    <Img
                      src={getFrameleafEmailLogoUrl(baseUrl)}
                      className="h-12 antialiased rounded-none w-full"
                      alt="Frameleaf"
                    />
                  ) : (
                    <Text className="m-0 text-center text-2xl font-semibold">Frameleaf</Text>
                  )}
                </Section>
              )}

              {children}
            </Section>

            <Hr className="my-2 text-frameleaf-gray" />

            <FrameleafFooter />
          </Container>
        </Body>
      </Tailwind>
    </Html>
  );
};

FrameleafLayout.PreviewProps = {
  preview: 'This is the preview shown on some mail clients',
  baseUrl: 'https://photos.example.com',
  children: <Text>Email body goes here.</Text>,
} as FrameleafLayoutProps;

export default FrameleafLayout;
