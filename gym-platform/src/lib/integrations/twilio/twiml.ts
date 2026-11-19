/** Minimal TwiML builders. Everything interpolated is XML-escaped. */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]!));

export const twimlEmpty = () => `<?xml version="1.0" encoding="UTF-8"?><Response/>`;

/** Ring the gym's real phone; when it ends, Twilio posts DialCallStatus to `action`. */
export const twimlForward = (to: string, timeoutSeconds: number, action: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="${Math.round(timeoutSeconds)}" action="${esc(action)}" method="POST"><Number>${esc(to)}</Number></Dial></Response>`;

export const twimlSayAndHangUp = (text: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${esc(text)}</Say><Hangup/></Response>`;

/** Dial outcomes Twilio reports. Only these mean someone picked up. */
export const isAnsweredDialStatus = (s: string | undefined) => s === "completed" || s === "answered";
