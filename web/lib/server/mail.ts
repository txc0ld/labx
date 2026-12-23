import { kindOf, log } from "./http";

/**
 * Mails LABx. Resend sends one mail for each key however often it is asked, for a day, so callers keep no record of what
 * they sent. Without its settings this does nothing. It never throws: no raffle waits for a mail.
 */
export async function mailLabx(mail: { key: string; subject: string; text: string }): Promise<void> {
  const { RESEND_API_KEY: secret, RESEND_FROM: from, LABX_ADMIN_EMAIL: to } = process.env;
  if (!secret || !from || !to) return;
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", "Idempotency-Key": mail.key },
      body: JSON.stringify({ from, to: [to], subject: mail.subject, text: mail.text }),
      signal: AbortSignal.timeout(8_000)
    });
    if (!response.ok) log("mail-failed", { key: mail.key, status: response.status });
  } catch (error) {
    log("mail-failed", { key: mail.key, reason: kindOf(error) });
  }
}
