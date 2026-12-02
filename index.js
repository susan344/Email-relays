import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import nodemailer from 'nodemailer';

const PORT = Number(process.env.PORT) || 3000;

const protonTransporter = nodemailer.createTransport({
  host: process.env.PROTON_SMTP_HOST || 'smtp.protonmail.ch',
  port: Number(process.env.PROTON_SMTP_PORT) || 587,
  secure: false,
  auth: {
    user: process.env.PROTON_SMTP_USER,
    pass: process.env.PROTON_SMTP_PASS,
  },
});
const PROTON_FROM = process.env.PROTON_FROM || process.env.PROTON_SMTP_USER;

const app = express();
// The cart page calls /sendemail straight from the browser.
app.use(cors());
// PDF attachments arrive base64-encoded in the JSON body.
app.use(express.json({ limit: '25mb' }));

const maskEmail = (email) => String(email || '').replace(/^(.).*(@.*)$/, '$1***$2');

const toList = (value) => (Array.isArray(value) ? value : [value])
  .map((email) => String(email || '').trim())
  .filter(Boolean);

/**
 * Accepts every attachment shape the Wix app sends:
 * { filename, content, encoding: 'base64' } and { filename, contentBase64 }.
 */
const normalizeAttachments = (attachments) => {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((attachment) => attachment?.filename && (attachment.content || attachment.contentBase64))
    .map((attachment) => ({
      filename: attachment.filename,
      content: attachment.contentBase64 || attachment.content,
      encoding: attachment.contentBase64 ? 'base64' : attachment.encoding || 'base64',
      contentType: attachment.contentType || 'application/octet-stream',
    }));
};

const getHtml = (data) => (typeof data === 'string' ? data : data?.html || data?.emailTemplate || '');

const createCustomTransporter = (body) => {
  const port = Number(body.smtpPort) || 587;
  return nodemailer.createTransport({
    host: String(body.smtpHost).trim(),
    port,
    // Port 465 is implicit TLS; a site that left "secure" unticked would otherwise hang.
    secure: body.secure === true || body.secure === 'true' || port === 465,
    auth: { user: String(body.smtpUser).trim(), pass: body.smtpPass },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
};

/** Turns nodemailer error codes into messages a site owner can act on. */
const describeSmtpError = (error) => {
  switch (error?.code) {
    case 'EAUTH':
      return 'SMTP login failed. Check the username and password (some providers need an app password).';
    case 'ETIMEDOUT':
    case 'ECONNECTION':
    case 'ESOCKET':
      return 'Could not connect to the SMTP server. Check the host, port and secure (SSL) setting.';
    case 'EDNS':
      return 'SMTP host not found. Check the host name.';
    case 'EENVELOPE':
      return 'The SMTP server rejected the sender or recipient address.';
    default:
      return error?.message || String(error);
  }
};

const hasCustomSmtp = (body) => Boolean(body.smtpHost && body.smtpUser && body.smtpPass);

const sendFailure = (res, route, error, status = 500) => {
  console.error(`[${route}] Send failed:`, error?.code || '', error?.message || error);
  res.status(status).json({
    success: false,
    error: describeSmtpError(error),
    code: error?.code,
  });
};

app.get('/health', (_req, res) => res.json({ ok: true }));

// Owner PDF emails (PROTON_EMAIL_URL in the Wix app).
app.post('/proton', async (req, res) => {
  const { email: recipient, subject, data, attachments: topLevelAttachments } = req.body || {};
  if (!recipient || !subject) {
    return res.status(400).json({ success: false, error: 'email and subject are required' });
  }
  try {
    const info = await protonTransporter.sendMail({
      from: PROTON_FROM,
      to: recipient,
      subject,
      html: data?.emailTemplate,
      attachments: normalizeAttachments(data?.attachments || topLevelAttachments || []),
    });
    console.info(`[proton] Sent to ${maskEmail(recipient)} (messageId: ${info.messageId})`);
    res.json({ success: true, messageId: info.messageId });
  } catch (error) {
    sendFailure(res, 'proton', error);
  }
});

// Simple email endpoint compatible with Email-sender's /api/v1/email payload.
const sendSimpleEmail = async (req, res) => {
  const { email, subject, data } = req.body || {};
  const html = data?.emailTemplate;
  if (!email || !subject || !html) {
    return res.status(400).json({
      success: false,
      error: 'email, subject and data.emailTemplate are required',
    });
  }

  try {
    const info = await protonTransporter.sendMail({
      from: PROTON_FROM,
      to: email,
      subject,
      html,
    });
    console.info(`[api/v1/email] Sent to ${maskEmail(email)} (messageId: ${info.messageId})`);
    return res.status(200).json({ success: true, message: 'Email sent!' });
  } catch (error) {
    return sendFailure(res, 'api/v1/email', error);
  }
};

app.post('/api/v1/email', sendSimpleEmail);

// Customer quote emails (QUOTE_EMAIL_SEND_URL). Uses the site's SMTP when configured.
app.post('/sendemail', async (req, res) => {
  const body = req.body || {};
  const to = toList(body.recipient || body.email);
  if (!to.length || !body.subject) {
    return res.status(400).json({ success: false, error: 'recipient and subject are required' });
  }
  const custom = hasCustomSmtp(body);
  try {
    const info = await (custom ? createCustomTransporter(body) : protonTransporter).sendMail({
      from: custom ? body.from || body.smtpUser : PROTON_FROM,
      to,
      cc: toList(body.cc || []),
      subject: body.subject,
      html: getHtml(body.data),
      attachments: normalizeAttachments(body.attachments || body.data?.attachments),
    });
    console.info(`[sendemail] Sent to ${to.map(maskEmail).join(', ')} via ${custom ? 'custom smtp' : 'proton'}`);
    res.json({ success: true, messageId: info.messageId, message: 'Email sent' });
  } catch (error) {
    sendFailure(res, 'sendemail', error);
  }
});

// Sends through the site owner's own SMTP server (SMTP_RELAY_SEND_ENDPOINT).
app.post('/smtpSend', async (req, res) => {
  const body = req.body || {};
  const to = toList(body.to);
  if (!hasCustomSmtp(body) || !to.length || !body.subject) {
    return res.status(400).json({ success: false, error: 'SMTP settings, to and subject are required' });
  }
  try {
    const info = await createCustomTransporter(body).sendMail({
      from: body.from || body.smtpUser,
      to,
      cc: toList(body.cc || []),
      bcc: toList(body.bcc || []),
      replyTo: body.replyTo || undefined,
      subject: body.subject,
      html: body.html,
      text: body.text || undefined,
      attachments: normalizeAttachments(body.attachments),
    });
    console.info(`[smtpSend] Sent to ${to.map(maskEmail).join(', ')} via ${body.smtpHost}`);
    res.json({
      success: true,
      messageId: info.messageId,
      accepted: info.accepted,
      rejected: info.rejected,
    });
  } catch (error) {
    sendFailure(res, 'smtpSend', error);
  }
});

// "Test SMTP" button in the app settings (SMTP_TEST_ENDPOINT).
app.post('/smtpTest', async (req, res) => {
  const body = req.body || {};
  if (!hasCustomSmtp(body)) {
    return res.status(400).json({ success: false, error: 'smtpHost, smtpUser and smtpPass are required' });
  }
  try {
    await createCustomTransporter(body).verify();
    res.json({ success: true, message: 'SMTP connection verified' });
  } catch (error) {
    sendFailure(res, 'smtpTest', error, 400);
  }
});

app.listen(PORT, () => {
  console.info(`Email relay listening on port ${PORT}`);
});
