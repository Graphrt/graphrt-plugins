/**
 * Timing from the voice: when each part of the script is spoken (from Whisper's word timestamps), and the caption
 * lines with the moment each word is said.
 *
 * Whisper's words seldom match the script one to one ("16" for "enam belas"), so parts are placed by their share
 * of the script's words, which is close enough for scene changes. Captions use Whisper's own words (what was
 * really said), with the punctuation of its transcript put back so lines can break at sentence ends.
 */

const SENTENCE_END = /[.!?…]$/;
const CLAUSE_END = /[,;:]$/;
const PAUSE_BREAK_SECONDS = 0.45;
const MAX_LINE_CHARACTERS = 18;

/**
 * Puts the punctuation of the transcript text back onto the timed words.
 *
 * @param words - `[{word, start, end}]` from the transcription (Array<object>)
 * @param transcriptText - The transcription's `text`, with punctuation (string)
 * @returns `[{word, start, end}]` where `word` carries its trailing punctuation when found (Array<object>)
 */
export function restorePunctuation(words, transcriptText) {
  const tokens = String(transcriptText ?? "").split(/\s+/).filter(Boolean);
  let tokenIndex = 0;
  return words.map((entry) => {
    const bare = normaliseWord(entry.word);
    for (let look = tokenIndex; look < Math.min(tokens.length, tokenIndex + 4); look += 1) {
      if (normaliseWord(tokens[look]) === bare) {
        tokenIndex = look + 1;
        const trailing = /[.,!?;:…]+$/.exec(tokens[look])?.[0] ?? "";
        return { word: `${entry.word.trim().replace(/[.,!?;:…]+$/, "")}${trailing}`, start: entry.start, end: entry.end };
      }
    }
    return { word: entry.word.trim(), start: entry.start, end: entry.end };
  });
}

function normaliseWord(word) {
  return String(word).toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * When each part (hook, scenes, call to action) starts and ends.
 *
 * @param partTexts - The spoken text of each part, in order (string[])
 * @param words - Timed words (Array<object>)
 * @param totalSeconds - Length of the video (number)
 * @returns `[{start, end}]`, one per part, covering 0 to totalSeconds without gaps (Array<object>)
 */
export function placeParts(partTexts, words, totalSeconds) {
  const wordCounts = partTexts.map((text) => Math.max(1, text.split(/\s+/).filter(Boolean).length));
  const totalWords = wordCounts.reduce((sum, count) => sum + count, 0);
  const starts = [0];
  let cumulative = 0;
  for (let index = 0; index < wordCounts.length - 1; index += 1) {
    cumulative += wordCounts[index];
    const wordIndex = Math.min(words.length - 1, Math.round((cumulative / totalWords) * words.length));
    const start = words[wordIndex]?.start ?? (cumulative / totalWords) * totalSeconds;
    // Each part gets at least a moment on screen, even when the voice runs two parts together.
    starts.push(Math.min(totalSeconds - 0.1, Math.max(start, starts[starts.length - 1] + 0.4)));
  }
  return starts.map((start, index) => ({ start, end: index + 1 < starts.length ? starts[index + 1] : totalSeconds }));
}

/**
 * Groups the timed words into caption lines.
 *
 * @param words - Timed words with punctuation (Array<object>)
 * @param options - `{wordsPerLine, uppercase}` (object)
 * @returns `[{start, end, words: [{text, start, end}]}]` (Array<object>)
 */
export function buildCaptionLines(words, { wordsPerLine, uppercase }) {
  const lines = [];
  let current = [];
  const flush = () => {
    if (current.length === 0) return;
    lines.push({ start: current[0].start, end: current[current.length - 1].end, words: current });
    current = [];
  };
  words.forEach((entry, index) => {
    const text = uppercase ? entry.word.toLocaleUpperCase() : entry.word;
    const lineLength = current.reduce((length, word) => length + word.text.length + 1, 0);
    if (current.length > 0 && lineLength + text.length > MAX_LINE_CHARACTERS) flush();
    current.push({ text, start: entry.start, end: entry.end });
    const next = words[index + 1];
    const pauseFollows = next && next.start - entry.end > PAUSE_BREAK_SECONDS;
    if (current.length >= wordsPerLine || SENTENCE_END.test(entry.word) || CLAUSE_END.test(entry.word) || pauseFollows) flush();
  });
  flush();
  // A line stays up until the next one starts (short gaps), so captions do not flicker.
  return lines.map((line, index) => {
    const next = lines[index + 1];
    const holdUntil = next && next.start - line.end < 0.6 ? next.start : line.end + 0.25;
    return { ...line, end: Math.max(line.end, holdUntil) };
  });
}
