# Sending Email Notifications with Microsoft 365 SMTP

:::info[Microsoft Basic Auth deprecation]
Microsoft is [retiring SMTP Basic Authentication in Exchange Online](https://techcommunity.microsoft.com/blog/exchange/updated-exchange-online-smtp-auth-basic-authentication-deprecation-timeline/4489835). New deployments should consider an alternative transactional SMTP provider rather than relying on Basic Auth app passwords.
:::

## 1. Create a Microsoft App Password

Generate an application-specific password for your mailbox:

- **Personal Microsoft / Outlook.com accounts**: [account.microsoft.com security settings](https://go.microsoft.com/fwlink/?linkid=2274139)
- **Microsoft 365 work or school accounts**: [mysignins.microsoft.com/security-info](https://mysignins.microsoft.com/security-info)

## 2. Enter the SMTP settings in Frameleaf

1. Open **Settings** from the sidebar to access the Command Center, then navigate to **Notifications → Email delivery**.
2. Toggle **Enable email notifications** on.
3. Configure the mail server fields:
   - **Host**: `smtp.office365.com` (Microsoft 365 business) or `smtp-mail.outlook.com` (personal Outlook.com)
   - **Port**: `587`
   - **Username**: your full email address
   - **SMTP password**: click **Replace credential** and paste the app password created above
   - **SMTPS**: off
   - **From address**: sender label and address, such as `Frameleaf <mail@yourdomain.com>`
4. Click **Send test email and save** to validate delivery and persist your settings.
