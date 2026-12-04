/**
 * Declarative animation tracks, evaluated at a time in seconds. A frame is a pure function of its time, so a render
 * is the same however fast the machine is (nothing reads a clock).
 *
 * A track is `{property, keyframes: [[seconds, value], ...], easing}` or `{property, spin: turnsPerSecond}`.
 * A negative keyframe time counts from the end of the clip (-0.5 is half a second before it ends) and `"end"` is the
 * last moment of the clip. A keyframe track
 * holds its first value before its first key and its last value after its last key; a spin adds turns on top.
 */
import { invalidInput } from "./errors.mjs";

export const ANIMATABLE_PROPERTIES = Object.freeze([
  "position.x", "position.y", "position.z",
  "rotation.x", "rotation.y", "rotation.z",
  "scale.x", "scale.y", "scale.z", "scale.all",
  "opacity",
]);
const SPINNABLE_PROPERTIES = Object.freeze(["rotation.x", "rotation.y", "rotation.z"]);
const MAX_KEYFRAMES = 64;

const BACK_OVERSHOOT = 1.70158;
export const EASINGS = Object.freeze({
  linear: (progress) => progress,
  easeInQuad: (progress) => progress * progress,
  easeOutQuad: (progress) => 1 - (1 - progress) * (1 - progress),
  easeInOutQuad: (progress) => (progress < 0.5 ? 2 * progress * progress : 1 - ((-2 * progress + 2) ** 2) / 2),
  easeOutCubic: (progress) => 1 - (1 - progress) ** 3,
  easeInOutCubic: (progress) => (progress < 0.5 ? 4 * progress ** 3 : 1 - ((-2 * progress + 2) ** 3) / 2),
  easeOutBack: (progress) => 1 + (BACK_OVERSHOOT + 1) * (progress - 1) ** 3 + BACK_OVERSHOOT * (progress - 1) ** 2,
  easeOutExpo: (progress) => (progress === 1 ? 1 : 1 - 2 ** (-10 * progress)),
});

/**
 * Checks one track and returns it in canonical form (keyframe times resolved against the clip duration, sorted).
 *
 * @param track - Track from a template (object)
 * @param durationSeconds - Clip length (number)
 * @param where - Path for error messages, e.g. `objects[0].animations[1]` (string)
 * @returns `{property, easing, keyframes: [[seconds, value]], spin}` (object)
 * @throws PluginError kind `invalid_input` - When the track is malformed
 */
export function normaliseTrack(track, durationSeconds, where) {
  if (!track || typeof track !== "object" || Array.isArray(track)) throw invalidInput(`${where} must be an object`);
  if (!ANIMATABLE_PROPERTIES.includes(track.property)) throw invalidInput(`${where}.property must be one of ${ANIMATABLE_PROPERTIES.join(", ")}`);
  const hasSpin = track.spin !== undefined;
  const hasKeyframes = track.keyframes !== undefined;
  if (hasSpin === hasKeyframes) throw invalidInput(`${where} needs exactly one of keyframes or spin`);
  if (hasSpin) {
    if (!SPINNABLE_PROPERTIES.includes(track.property)) throw invalidInput(`${where}: spin works on ${SPINNABLE_PROPERTIES.join(", ")} only`);
    if (typeof track.spin !== "number" || !Number.isFinite(track.spin) || Math.abs(track.spin) > 10) throw invalidInput(`${where}.spin must be a number of turns per second between -10 and 10`);
    return { property: track.property, easing: "linear", keyframes: [], spin: track.spin };
  }
  const easing = track.easing ?? "linear";
  if (!Object.hasOwn(EASINGS, easing)) throw invalidInput(`${where}.easing must be one of ${Object.keys(EASINGS).join(", ")}`);
  if (!Array.isArray(track.keyframes) || track.keyframes.length < 1 || track.keyframes.length > MAX_KEYFRAMES) throw invalidInput(`${where}.keyframes must list 1 to ${MAX_KEYFRAMES} [seconds, value] pairs`);
  const keyframes = track.keyframes.map((pair, index) => {
    const [time, value] = Array.isArray(pair) ? pair : [];
    const isEnd = time === "end";
    if (pair?.length !== 2 || (!isEnd && (typeof time !== "number" || !Number.isFinite(time))) || typeof value !== "number" || !Number.isFinite(value)) {
      throw invalidInput(`${where}.keyframes[${index}] must be a [seconds, value] pair of numbers (seconds may be "end")`);
    }
    return [isEnd ? durationSeconds : time < 0 ? durationSeconds + time : time, value];
  });
  keyframes.sort((first, second) => first[0] - second[0]);
  return { property: track.property, easing, keyframes, spin: 0 };
}

/**
 * Value of a canonical track at a time: the eased interpolation of the keyframes, or null for a spin-only track.
 *
 * @param track - From normaliseTrack (object)
 * @param seconds - Time in the clip (number)
 * @returns The value, or null when the track has no keyframes (number | null)
 */
export function sampleKeyframes(track, seconds) {
  const { keyframes, easing } = track;
  if (keyframes.length === 0) return null;
  if (seconds <= keyframes[0][0]) return keyframes[0][1];
  const last = keyframes[keyframes.length - 1];
  if (seconds >= last[0]) return last[1];
  const nextIndex = keyframes.findIndex(([time]) => time > seconds);
  const [fromTime, fromValue] = keyframes[nextIndex - 1];
  const [toTime, toValue] = keyframes[nextIndex];
  const progress = (seconds - fromTime) / (toTime - fromTime);
  return fromValue + (toValue - fromValue) * EASINGS[easing](progress);
}

/**
 * Radians a spin track has added at a time.
 *
 * @param track - From normaliseTrack (object)
 * @param seconds - Time in the clip (number)
 * @returns Radians (number)
 */
export function sampleSpin(track, seconds) {
  return track.spin * seconds * 2 * Math.PI;
}
