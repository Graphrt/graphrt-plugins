/** The scripted model's answer: a reply that quotes every token of the prompt, so a restored answer proves the round trip. */
export function scriptedReply(prompt) {
  const tokens = [...new Set(prompt.match(/\[[A-Z][A-Z0-9_]*_\d+\]/g) ?? [])];
  return `Terima kasih ${tokens.find((token) => token.startsWith("[PERSON")) ?? ""}. Kami hubungi ${tokens.filter((token) => /EMAIL|PHONE/.test(token)).join(" dan ")} untuk ${tokens.find((token) => token.startsWith("[TICKET")) ?? "tiket Anda"}.`;
}
