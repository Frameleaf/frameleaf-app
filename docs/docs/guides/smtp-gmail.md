# Sending Email Notifications with Gmail SMTP

Follow these steps to configure Frameleaf's outbound email delivery using a Gmail account and a Google App Password.

## 1. Generate a Google App Password

In your Google Account security settings:

1. Enable [2-Step Verification](https://support.google.com/accounts/answer/185839) if it is not already turned on.
2. Open [Google App Passwords](https://myaccount.google.com/apppasswords) and generate a dedicated password for Frameleaf.
3. Copy the 16-character app password—you will paste it into Frameleaf's SMTP credential field below.

<img src={require('./img/google-app-password.webp').default} alt="Generated Google app password" />

## 2. Configure Gmail SMTP in Frameleaf

1. Select **Settings** in the sidebar to open the Command Center, then go to **Notifications → Email delivery**.
2. Switch **Enable email notifications** on.
3. Fill in the connection parameters:
   - **Host**: `smtp.gmail.com`
   - **Port**: `587`
   - **Username**: your complete Gmail address
   - **SMTP password**: click **Replace credential** and paste your generated App Password
   - **SMTPS**: off (port `587` negotiates STARTTLS)
   - **Ignore certificate errors**: off
   - **From address**: a display name and your Gmail address, such as `Frameleaf <you@gmail.com>`
4. Click **Send test email and save**—when the test succeeds, your SMTP configuration is saved automatically.
