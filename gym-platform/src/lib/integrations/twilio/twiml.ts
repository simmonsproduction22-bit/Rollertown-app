/** Minimal TwiML builders. Everything interpolated is XML-escaped. */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]!));

export const twimlEmpty = () => `<?xml version="1.0" encoding="UTF-8"?><Response/>`;

/** Ring the gym's real phone; when it ends, Twilio posts DialCallStatus to `action`. */
export const twimlForward = (to: string, timeoutSeconds: number, action: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="${Math.round(timeoutSeconds)}" action="${esc(action)}" method="POST"><Number>${esc(to)}</Number></Dial></Response>`;

export const twimlSayAndHangUp = (text: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${esc(text)}</Say><Hangup/></Response>`;

/**
 * Apologise, then record a voicemail. Twilio posts the recording to `action`
 * (RecordingUrl, RecordingDuration); with silence it skips that and carries on
 * to the goodbye.
 */
export const twimlVoicemail = (text: string, action: string, maxSeconds = 120) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${esc(text)}</Say><Record action="${esc(action)}" method="POST" maxLength="${Math.round(maxSeconds)}" playBeep="true" finishOnKey="#"/><Say>We didn&apos;t get a message. Goodbye.</Say><Hangup/></Response>`;

/** Dial outcomes Twilio reports. Only these mean someone picked up. */
export const isAnsweredDialStatus = (s: string | undefined) => s === "completed" || s === "answered";
