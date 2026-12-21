import { SystemConfig, defaults } from 'src/dtos/config.dto.js';
import { SystemMetadataKey } from 'src/enum.js';
import * as emailRepoMod from 'src/repositories/email.repository.js';
import { NotificationAdminService } from 'src/services/notification-admin.service.js';
import { NotificationService } from 'src/services/notification.service.js';
import * as userStubMod from 'test/fixtures/user.stub.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const { EmailTemplate } = emailRepoMod;
const { userStub } = userStubMod;

const smtpTransportFixture = {
  ...defaults.notifications.smtp.transport,
  host: 'localhost',
  port: 587,
  secure: false,
  ignoreCert: false,
  username: 'test',
  password: 'test',
};

const smtpSectionFixture = {
  ...defaults.notifications.smtp,
  enabled: true,
  transport: smtpTransportFixture,
};

const baseSmtpConfig = Object.freeze<SystemConfig>(
  Object.assign({}, defaults, {
    notifications: { ...defaults.notifications, smtp: smtpSectionFixture },
  }),
);

const stubSuccessfulMailDelivery = (deps: ServiceMocks) => {
  deps.user.get.mockResolvedValue(userStub.admin);
  deps.email.verifySmtp.mockResolvedValue(true);
  deps.email.renderEmail.mockResolvedValue({ html: '', text: '' });
  deps.email.sendEmail.mockResolvedValue({ messageId: 'msg-1', response: '' });
};

describe('NotificationService test email delivery', suiteBlock_1);
function suiteBlock_1() {
  let service: NotificationService;
  let deps: ServiceMocks;

  const initHarness = () => {
    const harness = newTestService(NotificationService);
    service = harness.sut;
    deps = harness.mocks;
  };

  beforeEach(initHarness);

  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }

  describe('sending test emails', suiteBlock_3);
  function suiteBlock_3() {
    const smtpCfg = baseSmtpConfig.notifications.smtp;
    function expectedTestRender(baseUrl: string | undefined) {
      const template = EmailTemplate.TEST_EMAIL;
      return { template, data: { locale: 'en', baseUrl, displayName: userStub.admin.name, showBranding: true } };
    }
    it('rejects when the recipient user does not exist', specCase_4);
    async function specCase_4() {
      await expect(service.sendTestEmail('', smtpCfg)).rejects.toThrow('User not found');
    }
    it('rejects when SMTP verification fails', specCase_5);
    async function specCase_5() {
      deps.user.get.mockResolvedValue(userStub.admin);
      deps.email.verifySmtp.mockRejectedValue('');
      const failure = service.sendTestEmail('', smtpCfg);
      await expect(failure).rejects.toThrow('Failed to verify SMTP configuration');
    }
    it('renders without a baseUrl when no public address is configured (FL-190)', specCase_6);
    async function specCase_6() {
      stubSuccessfulMailDelivery(deps);
      await service.sendTestEmail('', smtpCfg);
      expect(deps.email.renderEmail).toHaveBeenCalledWith(expectedTestRender(undefined));
      const sentPayload = deps.email.sendEmail.mock.calls[0][0];
      expect(sentPayload).toMatchObject({ subject: 'Test email from Frameleaf', smtp: smtpCfg.transport });
    }
    it('uses the configured externalDomain as the baseUrl', specCase_7);
    async function specCase_7() {
      stubSuccessfulMailDelivery(deps);
      deps.systemMetadata.get.mockResolvedValue({ server: { externalDomain: 'https://photos.example.com' } });
      await service.sendTestEmail('', smtpCfg);
      expect(deps.email.renderEmail).toHaveBeenCalledWith(expectedTestRender('https://photos.example.com'));
      const sentPayload = deps.email.sendEmail.mock.calls[0][0];
      expect(sentPayload).toMatchObject({ subject: 'Test email from Frameleaf', smtp: smtpCfg.transport });
    }
    const cloudLinkRows: Array<[string, Record<string, unknown>, string | undefined]> = [
      [
        'links to the public URL of a linked Frameleaf Cloud server',
        {
          status: 'linked',
          cloudUrl: 'https://api.frameleaf.cloud',
          instanceId: 'instance-1',
          services: { relayOrigin: 'https://r.k3v9.frameleaf.net', publicUrl: 'https://photos.example.com/' },
        },
        'https://photos.example.com',
      ],
      [
        'never links to the Frameleaf Cloud relay address alone',
        {
          status: 'linked',
          cloudUrl: 'https://api.frameleaf.cloud',
          instanceId: 'instance-1',
          services: { relayOrigin: 'https://r.k3v9.frameleaf.net' },
        },
        undefined,
      ],
      [
        'never links to a Frameleaf Cloud address while unlinked or revoked',
        {
          status: 'revoked',
          cloudUrl: 'https://api.frameleaf.cloud',
          services: { publicUrl: 'https://photos.example.com' },
        },
        undefined,
      ],
    ];
    for (const [label, cloudLink, expectedBaseUrl] of cloudLinkRows) {
      it(`${label} (FL-190)`, runCloudLinkCase);
      async function runCloudLinkCase() {
        const env = mockEnvData({});
        deps.config.getEnv.mockReturnValue({
          ...env,
          frameleafCloud: { ...env.frameleafCloud, url: 'https://api.frameleaf.cloud' },
        });
        stubSuccessfulMailDelivery(deps);
        deps.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve((key === SystemMetadataKey.FrameleafCloudLink ? cloudLink : null) as never),
        );
        await service.sendTestEmail('', baseSmtpConfig.notifications.smtp);
        expect(deps.email.renderEmail).toHaveBeenCalledWith(expectedTestRender(expectedBaseUrl));
      }
    }
    it('forwards replyTo when supplied in SMTP settings', specCase_1);
    async function specCase_1() {
      stubSuccessfulMailDelivery(deps);
      await service.sendTestEmail('', { ...smtpCfg, replyTo: 'demo@example.com' });
      expect(deps.email.renderEmail).toHaveBeenCalledWith(expectedTestRender(undefined));
      const sentPayload = deps.email.sendEmail.mock.calls[0][0];
      const expectedMatch = {
        subject: 'Test email from Frameleaf',
        smtp: smtpCfg.transport,
        replyTo: 'demo@example.com',
      };
      expect(sentPayload).toMatchObject(expectedMatch);
    }
  }
}

describe('NotificationAdminService write-only SMTP password handling (FL-67)', () => {
  let service: NotificationAdminService;
  let deps: ServiceMocks;

  const savedTransport = baseSmtpConfig.notifications.smtp.transport;
  const blankPasswordDraft = {
    ...baseSmtpConfig.notifications.smtp,
    transport: { ...savedTransport, password: '' },
  };

  beforeEach(() => {
    const harness = newTestService(NotificationAdminService);
    service = harness.sut;
    deps = harness.mocks;
    stubSuccessfulMailDelivery(deps);
    deps.systemMetadata.get.mockResolvedValue({ notifications: { smtp: { transport: savedTransport } } });
  });

  it('reuses the stored password when host, account, and security match the saved transport', async () => {
    await service.sendTestEmail('', blankPasswordDraft);

    expect(deps.email.verifySmtp).toHaveBeenCalledWith(expect.objectContaining({ password: 'test' }));
    expect(deps.email.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ smtp: expect.objectContaining({ password: 'test' }) }),
    );
  });

  it('omits the stored password when the draft targets a different host', async () => {
    await service.sendTestEmail('', {
      ...blankPasswordDraft,
      transport: { ...blankPasswordDraft.transport, host: 'elsewhere' },
    });

    expect(deps.email.verifySmtp).toHaveBeenCalledWith(expect.objectContaining({ host: 'elsewhere', password: '' }));
  });

  it('omits the stored password when username or TLS certificate verification changes', async () => {
    await service.sendTestEmail('', {
      ...blankPasswordDraft,
      transport: { ...blankPasswordDraft.transport, username: 'other' },
    });
    await service.sendTestEmail('', {
      ...blankPasswordDraft,
      transport: { ...blankPasswordDraft.transport, ignoreCert: true },
    });

    for (const [transport] of deps.email.verifySmtp.mock.calls) {
      expect(transport.password).toBe('');
    }
  });

  it('uses an explicitly typed draft password verbatim', async () => {
    await service.sendTestEmail('', {
      ...blankPasswordDraft,
      transport: { ...blankPasswordDraft.transport, password: 'typed' },
    });

    expect(deps.email.verifySmtp).toHaveBeenCalledWith(expect.objectContaining({ password: 'typed' }));
  });
});

describe('NotificationAdminService email template previews', () => {
  it.each([
    { template: EmailTemplate.WELCOME, saved: 'welcome-template' },
    { template: EmailTemplate.ALBUM_INVITE, saved: 'invite-template' },
    { template: EmailTemplate.ALBUM_UPDATE, saved: 'update-template' },
  ])('renders saved template or draft override for $template without sending email', async ({ template, saved }) => {
    const { sut: service, mocks: deps } = newTestService(NotificationAdminService);
    deps.systemMetadata.get.mockResolvedValue({
      templates: {
        email: {
          welcomeTemplate: 'welcome-template',
          albumInviteTemplate: 'invite-template',
          albumUpdateTemplate: 'update-template',
        },
      },
    });
    deps.email.renderEmail.mockResolvedValue({ html: 'rendered-preview', text: '' });

    for (const draft of ['', 'draft-template']) {
      await expect(service.getTemplate(template, draft)).resolves.toEqual({ name: template, html: 'rendered-preview' });
      expect(deps.email.renderEmail).toHaveBeenLastCalledWith(
        expect.objectContaining({ template, customTemplate: draft || saved }),
      );
    }
    expect(deps.email.sendEmail).not.toHaveBeenCalled();
  });

  it('applies saved invitation first line and branding toggle in previews (FL-426)', async () => {
    const { sut: service, mocks: deps } = newTestService(NotificationAdminService);
    deps.systemMetadata.get.mockResolvedValue({
      templates: { email: { invitationFirstLine: 'Hi {recipientName}!', showBranding: false } },
    });
    deps.email.renderEmail.mockResolvedValue({ html: 'rendered-preview', text: '' });

    await service.getTemplate(EmailTemplate.ALBUM_INVITE, '');
    expect(deps.email.renderEmail).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ firstLine: 'Hi {recipientName}!', showBranding: false }),
      }),
    );

    await service.getTemplate(EmailTemplate.WELCOME, '');
    expect(deps.email.renderEmail).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ showBranding: false }) }),
    );
  });
});
