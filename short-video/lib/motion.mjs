/**
 * The motion layer of a video as an ASS subtitle document, drawn by ffmpeg's libass over an animated gradient:
 * opening title, one card per scene (counter, keyword chip, headline, moving shapes), an end card, a progress bar,
 * drifting particles and word-by-word captions. Everything is code: colours and style come from the niche, the
 * layout from the script and the timing from the voice. The same input always gives the same document.
 *
 * Layout keeps to the platforms' safe area for 1080x1920: nothing important above y=250 (status bar, tabs) or
 * below y=1500 (caption, buttons and description of TikTok, Reels and Shorts).
 */

export const WIDTH = 1080;
export const HEIGHT = 1920;
export const FONT_NAME = "Inter SemiBold";
const CAPTION_Y = 1430;
const HEADLINE_Y = 900;
const CHIP_Y = 640;

/**
 * Builds the ASS document.
 *
 * @param plan - `{niche, script, parts: [{start, end}], captionLines, totalSeconds}`; parts are hook, scenes, call to
 *   action in order (the call to action part may be missing when the script has none) (object)
 * @returns ASS text (string)
 */
export function buildMotionDocument({ niche, script, parts, captionLines, totalSeconds }) {
  const colours = paletteColours(niche.visual);
  const random = seededRandom(script.title);
  const events = [];
  const add = (layer, start, end, style, position, text) => {
    const clampedEnd = Math.min(end, totalSeconds);
    if (clampedEnd - start < 0.05) return;
    events.push(`Dialogue: ${layer},${assTime(start)},${assTime(clampedEnd)},${style},,0,0,0,,${position}${text}`);
  };
  addParticles(add, colours, random, totalSeconds);
  addProgressBar(add, colours, totalSeconds);
  if (niche.visual.handle) add(9, 0, totalSeconds, "Small", `{\\an8\\pos(540,268)\\alpha&H40&}`, escapeText(niche.visual.handle));

  const [hookPart, ...rest] = parts;
  const scenePartsList = rest.slice(0, script.scenes.length);
  const ctaPart = rest[script.scenes.length];
  addTitleCard(add, { text: script.hook, label: niche.name, part: hookPart, colours, style: niche.visual.style });
  script.scenes.forEach((scene, index) => {
    const part = scenePartsList[index];
    if (part) addSceneCard(add, { scene, index, count: script.scenes.length, part, colours, random, style: niche.visual.style });
  });
  if (ctaPart) addEndCard(add, { text: script.call_to_action, handle: niche.visual.handle, part: ctaPart, colours });
  addCaptions(add, captionLines, colours, totalSeconds);
  return [buildHeader(colours), ...events, ""].join("\n");
}

function buildHeader(colours) {
  const style = (name, size, primary, outline, outlineWidth, shadow, alignment, marginV) =>
    `Style: ${name},${FONT_NAME},${size},${primary},${primary},${outline},&H64000000,-1,0,0,0,100,100,0,0,1,${outlineWidth},${shadow},${alignment},60,60,${marginV},1`;
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${WIDTH}`,
    `PlayResY: ${HEIGHT}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "YCbCr Matrix: TV.709",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    style("Headline", 120, colours.text, "&H00101010", 0, 6, 5, 0),
    style("Hook", 100, colours.text, "&H00101010", 0, 6, 5, 0),
    style("Caption", 92, colours.text, "&H00000000", 7, 0, 5, 0),
    style("Chip", 46, colours.chipText, "&H00000000", 0, 0, 5, 0),
    style("Small", 40, colours.text, "&H00000000", 0, 0, 5, 0),
    style("Shape", 20, colours.accent, "&H00000000", 0, 0, 7, 0),
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ].join("\n");
}

function addParticles(add, colours, random, totalSeconds) {
  for (let index = 0; index < 14; index += 1) {
    const x = Math.round(60 + random() * 960);
    const startY = Math.round(1500 + random() * 400);
    const endY = Math.round(-100 - random() * 300);
    const radius = Math.round(4 + random() * 10);
    const colour = index % 3 === 0 ? colours.accent : colours.soft;
    const alpha = index % 3 === 0 ? "&HA0&" : "&HC0&";
    // Each particle crosses the screen in 8-16 s and starts again, staggered.
    const travel = 8 + random() * 8;
    const endX = x + Math.round((random() - 0.5) * 160);
    for (let start = -random() * travel; start < totalSeconds; start += travel) {
      // The first pass starts part-way: begin from where the particle would be by now.
      const visibleStart = Math.max(0, start);
      const doneShare = (visibleStart - start) / travel;
      const fromX = Math.round(x + (endX - x) * doneShare);
      const fromY = Math.round(startY + (endY - startY) * doneShare);
      const remainingMs = Math.round((start + travel - visibleStart) * 1000);
      add(0, visibleStart, start + travel, "Shape", `{\\an7\\move(${fromX},${fromY},${endX},${endY},0,${remainingMs})\\1c${colour}\\alpha${alpha}\\bord0\\shad0\\p1}`, circlePath(radius));
    }
  }
}

function addProgressBar(add, colours, totalSeconds) {
  add(8, 0, totalSeconds, "Shape", `{\\an7\\pos(0,232)\\1c${colours.soft}\\alpha&HB0&\\bord0\\shad0\\p1}`, rectanglePath(WIDTH, 10));
  add(9, 0, totalSeconds, "Shape", `{\\an7\\pos(0,232)\\1c${colours.accent}\\bord0\\shad0\\clip(0,0,0,${HEIGHT})\\t(0,${Math.round(totalSeconds * 1000)},\\clip(0,0,${WIDTH},${HEIGHT}))\\p1}`, rectanglePath(WIDTH, 10));
}

function addTitleCard(add, { text, label, part, colours, style }) {
  const { start, end } = part;
  const lines = wrapText(text, 16);
  const size = fitSize(100, lines.length, 4);
  const entrance = style === "pop"
    ? `\\fscx70\\fscy70\\frz-3\\t(0,260,\\fscx104\\fscy104\\frz0)\\t(260,380,\\fscx100\\fscy100)`
    : `\\fad(250,0)\\move(540,${HEADLINE_Y + 60},540,${HEADLINE_Y},0,350)`;
  const position = style === "pop" ? `\\pos(540,${HEADLINE_Y})` : "";
  add(5, start, end, "Hook", `{\\an5${position}${entrance}\\fs${size}}`, lines.map(escapeText).join("\\N"));
  add(4, start + 0.15, end, "Shape", `{\\an7\\pos(240,${HEADLINE_Y + lines.length * size * 0.62 + 40})\\1c${colours.accent}\\bord0\\shad0\\fscx0\\t(0,400,\\fscx100)\\p1}`, roundedRectanglePath(600, 16, 8));
  add(5, start, end, "Chip", `{\\an5\\pos(540,${CHIP_Y})\\fad(200,0)\\1c${colours.text}\\alpha&H30&}`, escapeText(label.toLocaleUpperCase()));
}

function addSceneCard(add, { scene, index, count, part, colours, random, style }) {
  const { start, end } = part;
  const exitMs = Math.max(0, Math.round((end - start) * 1000) - 180);
  // A big ring behind the text, in a different place for every scene, turning slowly.
  const ringX = Math.round(140 + random() * 800);
  const ringY = Math.round(560 + random() * 700);
  const ringSize = Math.round(220 + random() * 160);
  add(1, start, end, "Shape", `{\\an5\\pos(${ringX},${ringY})\\1c${colours.soft}\\alpha&HC8&\\bord0\\shad0\\fad(300,200)\\frz0\\t(0,${Math.round((end - start) * 1000)},\\frz${random() > 0.5 ? 40 : -40})\\p1}`, ringPath(ringSize, 26));
  add(2, start, end, "Shape", `{\\an5\\pos(${WIDTH - ringX},${Math.min(1350, ringY + 300)})\\1c${colours.accent}\\alpha&HB0&\\bord0\\shad0\\fad(300,200)\\fscx0\\fscy0\\t(0,500,\\fscx100\\fscy100)\\p1}`, circlePath(Math.round(40 + random() * 40)));

  const counter = `${String(index + 1).padStart(2, "0")}/${String(count).padStart(2, "0")}`;
  add(6, start, end, "Small", `{\\an7\\pos(90,320)\\fad(200,150)\\1c${colours.accent}}`, counter);

  if (scene.keyword) {
    const keyword = escapeText(scene.keyword.toLocaleUpperCase());
    const chipWidth = Math.min(900, Math.round(keyword.length * 30 + 90));
    const chipMove = style === "pop" ? `\\move(${-chipWidth},${CHIP_Y},540,${CHIP_Y},0,320)` : `\\pos(540,${CHIP_Y})\\fad(250,0)`;
    add(5, start, end, "Shape", `{\\an5${chipMove}\\1c${colours.accent}\\bord0\\shad0\\p1}`, roundedRectanglePath(chipWidth, 84, 42));
    add(6, start, end, "Chip", `{\\an5${chipMove}}`, keyword);
  }
  const lines = wrapText(scene.headline, 13);
  const size = fitSize(120, lines.length, 3);
  const entrance = style === "pop"
    ? `\\pos(540,${HEADLINE_Y})\\fscx60\\fscy60\\t(80,320,\\fscx106\\fscy106)\\t(320,440,\\fscx100\\fscy100)`
    : `\\move(540,${HEADLINE_Y + 70},540,${HEADLINE_Y},0,380)\\fad(280,0)`;
  add(6, start, end, "Headline", `{\\an5${entrance}\\fs${size}\\t(${exitMs},${exitMs + 180},\\alpha&HFF&)}`, lines.map(escapeText).join("\\N"));
}

function addEndCard(add, { text, handle, part, colours }) {
  const { start, end } = part;
  const lines = wrapText(text, 16);
  const size = fitSize(88, lines.length, 4);
  add(5, start, end, "Hook", `{\\an5\\pos(540,${HEADLINE_Y - 40})\\fad(250,0)\\fs${size}}`, lines.map(escapeText).join("\\N"));
  if (handle) {
    const handleWidth = Math.min(900, Math.round(handle.length * 28 + 120));
    add(5, start + 0.2, end, "Shape", `{\\an5\\pos(540,${HEADLINE_Y + 220})\\1c${colours.accent}\\bord0\\shad0\\fscx0\\t(0,300,\\fscx100)\\p1}`, roundedRectanglePath(handleWidth, 90, 45));
    add(6, start + 0.35, end, "Chip", `{\\an5\\pos(540,${HEADLINE_Y + 220})\\fad(150,0)}`, escapeText(handle));
  }
  // A small arrow that bounces, pointing at the follow button area.
  const bounce = [0, 1, 2, 3, 4, 5].map((step) => `\\t(${step * 500},${step * 500 + 250},\\fscy115)\\t(${step * 500 + 250},${step * 500 + 500},\\fscy100)`).join("");
  add(4, start + 0.3, end, "Shape", `{\\an5\\pos(540,${HEADLINE_Y + 380})\\1c${colours.text}\\alpha&H40&\\bord0\\shad0${bounce}\\p1}`, "m -40 0 l 40 0 l 0 50");
}

function addCaptions(add, captionLines, colours, totalSeconds) {
  for (const line of captionLines) {
    const lineEnd = Math.min(line.end, totalSeconds);
    line.words.forEach((word, wordIndex) => {
      const wordStart = wordIndex === 0 ? line.start : word.start;
      const wordEnd = wordIndex + 1 < line.words.length ? line.words[wordIndex + 1].start : lineEnd;
      if (wordEnd <= wordStart) return;
      const text = line.words.map((other, otherIndex) => (otherIndex === wordIndex
        ? `{\\1c${colours.accent}\\fscx112\\fscy112}${escapeText(other.text)}{\\1c${colours.text}\\fscx100\\fscy100}`
        : escapeText(other.text))).join(" ");
      const entrance = wordIndex === 0 ? "\\fscx90\\fscy90\\t(0,90,\\fscx100\\fscy100)" : "";
      add(7, wordStart, wordEnd, "Caption", `{\\an5\\pos(540,${CAPTION_Y})${entrance}}`, text);
    });
  }
}

/**
 * The niche's colours as ASS colour codes.
 *
 * @param visual - The niche's `visual` (object)
 * @returns `{text, accent, soft, chipText}` (object)
 */
export function paletteColours(visual) {
  const lastPaletteColour = visual.palette[visual.palette.length - 1];
  return {
    text: assColour(visual.text_color),
    accent: assColour(visual.accent),
    soft: assColour(lastPaletteColour),
    chipText: assColour(isLight(visual.accent) ? "#111111" : "#FFFFFF"),
  };
}

/**
 * `#RRGGBB` as ASS `&HBBGGRR&`.
 *
 * @param hex - Colour (string)
 * @returns ASS colour (string)
 */
export function assColour(hex) {
  const red = hex.slice(1, 3);
  const green = hex.slice(3, 5);
  const blue = hex.slice(5, 7);
  return `&H${blue}${green}${red}&`.toUpperCase();
}

function isLight(hex) {
  const [red, green, blue] = [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
  return 0.299 * red + 0.587 * green + 0.114 * blue > 150;
}

/**
 * Seconds as an ASS time `H:MM:SS.cc`.
 *
 * @param seconds - Time (number)
 * @returns Text (string)
 */
export function assTime(seconds) {
  const centiseconds = Math.max(0, Math.round(seconds * 100));
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor((centiseconds % 360000) / 6000);
  const secs = Math.floor((centiseconds % 6000) / 100);
  const rest = centiseconds % 100;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(rest).padStart(2, "0")}`;
}

/**
 * Makes text safe inside an ASS event: no override blocks, no escapes, no line breaks.
 *
 * @param text - Text (string)
 * @returns Safe text (string)
 */
export function escapeText(text) {
  return String(text).replace(/[\r\n]+/g, " ").replace(/\\/g, "/").replace(/\{/g, "(").replace(/\}/g, ")");
}

/**
 * Breaks text into lines of at most `maxCharacters` (a longer word gets its own line).
 *
 * @param text - Text (string)
 * @param maxCharacters - Line length (number)
 * @returns Lines (string[])
 */
export function wrapText(text, maxCharacters) {
  const lines = [];
  let current = "";
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (current && current.length + 1 + word.length > maxCharacters) {
      lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function fitSize(baseSize, lineCount, comfortableLines) {
  return lineCount <= comfortableLines ? baseSize : Math.round(baseSize * (comfortableLines / lineCount) ** 0.6);
}

function circlePath(radius) {
  const control = Math.round(radius * 0.5523);
  return `m 0 ${-radius} b ${control} ${-radius} ${radius} ${-control} ${radius} 0 b ${radius} ${control} ${control} ${radius} 0 ${radius} b ${-control} ${radius} ${-radius} ${control} ${-radius} 0 b ${-radius} ${-control} ${-control} ${-radius} 0 ${-radius}`;
}

// A ring: the outer circle clockwise, the inner one counter-clockwise, so the middle stays empty.
function ringPath(radius, thickness) {
  const inner = radius - thickness;
  const outerControl = Math.round(radius * 0.5523);
  const innerControl = Math.round(inner * 0.5523);
  const outer = circlePath(radius);
  const hole = `m 0 ${-inner} b ${-innerControl} ${-inner} ${-inner} ${-innerControl} ${-inner} 0 b ${-inner} ${innerControl} ${-innerControl} ${inner} 0 ${inner} b ${innerControl} ${inner} ${inner} ${innerControl} ${inner} 0 b ${inner} ${-innerControl} ${innerControl} ${-inner} 0 ${-inner}`;
  return outerControl > 0 ? `${outer} ${hole}` : outer;
}

function rectanglePath(width, height) {
  return `m 0 0 l ${width} 0 l ${width} ${height} l 0 ${height}`;
}

function roundedRectanglePath(width, height, radius) {
  const r = Math.min(radius, Math.floor(height / 2), Math.floor(width / 2));
  const k = Math.round(r * 0.5523);
  return [
    `m ${r} 0 l ${width - r} 0`,
    `b ${width - r + k} 0 ${width} ${r - k} ${width} ${r}`,
    `l ${width} ${height - r}`,
    `b ${width} ${height - r + k} ${width - r + k} ${height} ${width - r} ${height}`,
    `l ${r} ${height}`,
    `b ${r - k} ${height} 0 ${height - r + k} 0 ${height - r}`,
    `l 0 ${r}`,
    `b 0 ${r - k} ${r - k} 0 ${r} 0`,
  ].join(" ");
}

/**
 * A small deterministic random number generator (mulberry32) seeded from text.
 *
 * @param seedText - Seed (string)
 * @returns `() => number` in [0, 1) (function)
 */
export function seededRandom(seedText) {
  let state = 2166136261;
  for (const character of String(seedText)) state = Math.imul(state ^ character.codePointAt(0), 16777619) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}
