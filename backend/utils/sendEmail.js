const nodemailer = require('nodemailer');

/**
 * One pooled SMTP connection, reused by every email. A burst of emails (an alert to every admin, then a
 * security code) logs in once instead of once per email, so Gmail doesn't refuse with "try again later".
 * Created on first use, after backend/.env and admin-saved integration credentials have been loaded.
 */
let smtp = null;
let smtpKey = '';
function smtpTransport(config) {
  // rebuilt when the settings in use change (a backup restore, or another server saving new credentials)
  const key = JSON.stringify([config.EMAIL_HOST, config.EMAIL_PORT, config.EMAIL_USER, config.EMAIL_PASS]);
  if (smtp && smtpKey !== key) {
    smtp.close();
    smtp = null;
  }
  if (!smtp) {
    smtpKey = key;
    const port = Number(config.EMAIL_PORT || 587);
    smtp = nodemailer.createTransport({
      pool: true,
      maxConnections: 3,
      host: config.EMAIL_HOST,
      port,
      secure: port === 465,
      auth: {
        user: config.EMAIL_USER,
        pass: config.EMAIL_PASS,
      },
      connectionTimeout: 15000, // give up on an unreachable server in seconds, not nodemailer's 2 minutes
      greetingTimeout: 15000,
      socketTimeout: 60000,     // a connection idle for a minute is closed
    });
  }
  return smtp;
}

/**
 * Sends an email. Uses Resend (RESEND_API_KEY) when set, otherwise SMTP (EMAIL_HOST/PORT/USER/PASS).
 * Used for password reset links (UF-103), admin security codes and alerts, and, when switched on, booking emails.
 * attachments: [{ filename, content (string or Buffer), contentType }]
 */
const sendEmail = async ({ to, subject, html, attachments }) => {
  const config = await require('./integrations').credentialValues('email');
  const from = config.EMAIL_FROM || config.EMAIL_USER;

  if (config.RESEND_API_KEY) {
    const r = await fetch(config.RESEND_API_URL || 'https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: from || "MAKI's PickleBall Court <onboarding@resend.dev>",
        to: [to], subject, html,
        attachments: (attachments || []).map((a) => ({
          filename: a.filename,
          content: Buffer.from(a.content).toString('base64'),
          content_type: a.contentType,
        })),
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      throw new Error(`Resend ${r.status}: ${detail.slice(0, 200)}`);
    }
    return;
  }

  await smtpTransport(config).sendMail({ from, to, subject, html, attachments });
};

sendEmail.forgetTransport = () => {
  if (smtp) smtp.close();
  smtp = null;
  smtpKey = '';
};

module.exports = sendEmail;
