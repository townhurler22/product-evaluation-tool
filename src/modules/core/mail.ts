// Outgoing email through Resend (magic links, alerts). Without RESEND_API_KEY nothing is sent: callers decide
// what to log instead. Never logs the body (it can hold a sign-in link).
export const mailConfigured = () => Boolean(process.env.RESEND_API_KEY);

export async function sendEmail(to: string, subject: string, text: string): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return false;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.MAIL_FROM ?? 'Product Evaluation Tool <onboarding@resend.dev>',
      to: [to], subject, text,
    }),
  });
  return res.ok;
}
