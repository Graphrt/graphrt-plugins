/**
 * Turns a request's `scene` (template id, parameters, colours, size, time) plus the template file into one fully
 * resolved scene: every `{{parameter}}` and `$colour` substituted, every value checked and bounded, objects that
 * a template switches off with `if` removed. The result is plain data the render worker builds a three.js scene from;
 * nothing in a template or request is ever executed.
 *
 * Template strings: `"{{name}}"` (the whole string) becomes the typed value of parameter `name`; `"$name"` becomes
 * the hex colour `name` (a colour the template declares, which the request may override).
 */
import { normaliseColour } from "./colors.mjs";
import { normaliseTrack } from "./animation.mjs";
import { invalidInput } from "./errors.mjs";

export const LIMITS = Object.freeze({
  maxDurationSeconds: 30,
  maxFps: 60,
  minSize: 64,
  maxSize: 4096,
  maxRenderedPixels: 4096 * 4096,
  maxObjects: 40,
  maxLights: 8,
  maxTextLength: 80,
});
const SCENE_KEYS = ["template", "params", "colors", "duration", "fps", "width", "height", "background"];
const OBJECT_TYPES = ["text", "box", "sphere", "torus-knot", "torus", "plane", "cylinder", "image-plane", "image-box"];
const LIGHT_TYPES = ["ambient", "hemisphere", "directional", "point"];
const MATERIAL_TYPES = ["standard", "basic"];
const PARAMETER_TYPES = ["string", "number", "integer", "boolean", "color", "image"];
const TOKEN_PATTERN = /^\{\{([a-z][a-z0-9_]{0,31})\}\}$/;
const COLOUR_TOKEN_PATTERN = /^\$([a-z][a-z0-9_]{0,31})$/;
const MAX_PARAMETER_STRING_LENGTH = 300;

/**
 * Checks the `scene` argument's shape and keys.
 *
 * @param scene - The argument (unknown)
 * @returns The same scene object (object)
 * @throws PluginError kind `invalid_input` - When it is not an object with known keys and a template id
 */
export function parseSceneArgument(scene) {
  if (!scene || typeof scene !== "object" || Array.isArray(scene)) throw invalidInput("scene must be a JSON object");
  for (const key of Object.keys(scene)) {
    if (!SCENE_KEYS.includes(key)) throw invalidInput(`scene.${key} is not a known field (use ${SCENE_KEYS.join(", ")})`);
  }
  if (typeof scene.template !== "string" || !scene.template) throw invalidInput("scene.template is required (see list_templates)");
  return scene;
}

/**
 * Resolves a scene against its template.
 *
 * @param template - A validated template (object)
 * @param scene - From parseSceneArgument (object)
 * @returns `{template, width, height, fps, duration, frames, background, camera, lights, objects, images}` (object)
 * @throws PluginError kind `invalid_input` - On any invalid or out-of-bounds value
 */
export function resolveScene(template, scene) {
  const parameters = resolveParameters(template, scene.params ?? {});
  const colours = resolveColours(template, scene.colors ?? {});
  const defaults = template.defaults ?? {};
  const size = {
    width: boundedInteger(scene.width ?? defaults.width ?? 1080, "scene.width", LIMITS.minSize, LIMITS.maxSize),
    height: boundedInteger(scene.height ?? defaults.height ?? 1920, "scene.height", LIMITS.minSize, LIMITS.maxSize),
  };
  const fps = boundedInteger(scene.fps ?? defaults.fps ?? 30, "scene.fps", 1, LIMITS.maxFps);
  const duration = boundedNumber(scene.duration ?? defaults.duration ?? 4, "scene.duration", 0.1, LIMITS.maxDurationSeconds);
  const context = { parameters, colours };
  const background = resolveBackground(scene.background ?? template.background ?? (Object.hasOwn(colours, "background") ? "$background" : "#000000"), context);
  const camera = resolveCamera(substitute(template.camera ?? {}, context), duration);
  const lights = resolveLights(substitute(template.lights ?? [], context));
  const objects = resolveObjects(template.objects ?? [], context, duration);
  const images = objects.filter((sceneObject) => sceneObject.image).map((sceneObject) => sceneObject.image);
  return {
    template: template.id, ...size, fps, duration, frames: Math.max(1, Math.round(duration * fps)),
    background, camera, lights, objects, images: [...new Set(images)],
  };
}

function resolveParameters(template, given) {
  if (!given || typeof given !== "object" || Array.isArray(given)) throw invalidInput("scene.params must be an object");
  const declared = template.parameters ?? {};
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(declared, name)) throw invalidInput(`scene.params.${name} is not a parameter of template ${template.id} (it has: ${Object.keys(declared).join(", ") || "none"})`);
  }
  return Object.fromEntries(Object.entries(declared).map(([name, definition]) => {
    const rawValue = given[name] === undefined || given[name] === "" ? definition.default : given[name];
    return [name, coerceParameter(rawValue, definition, `scene.params.${name}`)];
  }));
}

function coerceParameter(rawValue, definition, where) {
  switch (definition.type) {
    case "string": {
      if (typeof rawValue !== "string") throw invalidInput(`${where} must be text`);
      const maxLength = Math.min(definition.maxLength ?? LIMITS.maxTextLength, MAX_PARAMETER_STRING_LENGTH);
      if (rawValue.length > maxLength) throw invalidInput(`${where} must be at most ${maxLength} characters`);
      if (/[\u0000-\u001f]/u.test(rawValue)) throw invalidInput(`${where} must not contain control characters`);
      if (definition.enum && !definition.enum.includes(rawValue)) throw invalidInput(`${where} must be one of ${definition.enum.join(", ")}`);
      return rawValue;
    }
    case "number":
      return boundedNumber(rawValue, where, definition.minimum ?? -1000, definition.maximum ?? 1000);
    case "integer":
      return boundedInteger(rawValue, where, definition.minimum ?? -1000, definition.maximum ?? 1000);
    case "boolean":
      if (rawValue === true || rawValue === "true") return true;
      if (rawValue === false || rawValue === "false") return false;
      throw invalidInput(`${where} must be true or false`);
    case "color":
      return normaliseColour(rawValue, where);
    case "image":
      if (typeof rawValue !== "string" || rawValue.length > 1024) throw invalidInput(`${where} must be a file path in the input folders, or empty`);
      return rawValue;
    default:
      throw invalidInput(`${where}: unknown parameter type ${definition.type}`);
  }
}

function resolveColours(template, given) {
  if (!given || typeof given !== "object" || Array.isArray(given)) throw invalidInput("scene.colors must be an object");
  const declared = template.colors ?? {};
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(declared, name)) throw invalidInput(`scene.colors.${name} is not a colour of template ${template.id} (it has: ${Object.keys(declared).join(", ") || "none"})`);
  }
  return Object.fromEntries(Object.entries(declared).map(([name, fallback]) => [name, normaliseColour(given[name] ?? fallback, `scene.colors.${name}`)]));
}

function resolveBackground(value, context) {
  const resolved = substitute(value, context);
  return resolved === "transparent" ? "transparent" : normaliseColour(resolved, "scene.background");
}

/** Replaces `{{parameter}}` and `$colour` strings, anywhere in a template value. */
function substitute(value, context) {
  if (typeof value === "string") {
    const parameterName = TOKEN_PATTERN.exec(value)?.[1];
    if (parameterName) {
      if (!Object.hasOwn(context.parameters, parameterName)) throw invalidInput(`template uses unknown parameter {{${parameterName}}}`);
      return context.parameters[parameterName];
    }
    const colourName = COLOUR_TOKEN_PATTERN.exec(value)?.[1];
    if (colourName) {
      if (!Object.hasOwn(context.colours, colourName)) throw invalidInput(`template uses unknown colour $${colourName}`);
      return context.colours[colourName];
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => substitute(entry, context));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substitute(entry, context)]));
  return value;
}

function isEnabled(condition, parameters) {
  if (condition === undefined) return true;
  const negated = typeof condition === "string" && condition.startsWith("!");
  const name = negated ? condition.slice(1) : condition;
  if (typeof name !== "string" || !Object.hasOwn(parameters, name)) throw invalidInput(`template \`if\` names unknown parameter ${JSON.stringify(condition)}`);
  return Boolean(parameters[name]) !== negated;
}

function resolveObjects(templateObjects, context, duration) {
  if (!Array.isArray(templateObjects)) throw invalidInput("template objects must be a list");
  const enabled = templateObjects.filter((entry) => isEnabled(entry?.if, context.parameters));
  if (enabled.length > LIMITS.maxObjects) throw invalidInput(`a scene has at most ${LIMITS.maxObjects} objects`);
  const identifiers = new Set();
  return enabled.map((entry, index) => {
    const where = `objects[${index}]`;
    const sceneObject = substitute(Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "if")), context);
    if (!OBJECT_TYPES.includes(sceneObject.type)) throw invalidInput(`${where}.type must be one of ${OBJECT_TYPES.join(", ")}`);
    if (typeof sceneObject.id !== "string" || identifiers.has(sceneObject.id)) throw invalidInput(`${where}.id must be a unique text`);
    identifiers.add(sceneObject.id);
    return {
      id: sceneObject.id,
      type: sceneObject.type,
      ...resolveGeometry(sceneObject, where),
      position: vector(sceneObject.position ?? [0, 0, 0], `${where}.position`, 100),
      rotation: vector(sceneObject.rotation ?? [0, 0, 0], `${where}.rotation`, 100),
      scale: scaleVector(sceneObject.scale ?? 1, `${where}.scale`),
      material: resolveMaterial(sceneObject.material ?? {}, `${where}.material`),
      animations: resolveAnimations(sceneObject.animations ?? [], duration, `${where}.animations`),
    };
  });
}

function resolveGeometry(sceneObject, where) {
  const number = (name, fallback, minimum, maximum) => boundedNumber(sceneObject[name] ?? fallback, `${where}.${name}`, minimum, maximum);
  switch (sceneObject.type) {
    case "text": {
      if (typeof sceneObject.text !== "string" || sceneObject.text.trim() === "") throw invalidInput(`${where}.text must be non-empty text`);
      if (sceneObject.text.length > LIMITS.maxTextLength) throw invalidInput(`${where}.text must be at most ${LIMITS.maxTextLength} characters`);
      return {
        text: sceneObject.text, size: number("size", 1, 0.1, 10), depth: number("depth", 0.3, 0, 5),
        bevel: sceneObject.bevel !== false, fitWidth: sceneObject.fit_width === undefined ? null : number("fit_width", 6, 0.5, 40),
      };
    }
    case "box": return { size: vector(sceneObject.size ?? [1, 1, 1], `${where}.size`, 100, { positive: true }) };
    case "sphere": return { radius: number("radius", 1, 0.01, 50) };
    case "torus-knot": return { radius: number("radius", 1.6, 0.01, 50), tube: number("tube", 0.5, 0.01, 20) };
    case "torus": return { radius: number("radius", 1.6, 0.01, 50), tube: number("tube", 0.4, 0.01, 20) };
    case "plane": return { size: vector(sceneObject.size ?? [1, 1], `${where}.size`, 100, { length: 2, positive: true }) };
    case "cylinder": return { radius: number("radius", 1, 0.01, 50), height: number("height", 1, 0.01, 50) };
    case "image-plane":
    case "image-box": {
      if (typeof sceneObject.image !== "string" || sceneObject.image === "") throw invalidInput(`${where}.image must be a file path (guard the object with \`if\` so it is skipped without an image)`);
      return { image: sceneObject.image, height: number("height", 2, 0.1, 40), depth: number("depth", 0.2, 0.01, 10) };
    }
    default: throw invalidInput(`${where}.type is unknown`);
  }
}

function resolveMaterial(material, where) {
  if (!material || typeof material !== "object" || Array.isArray(material)) throw invalidInput(`${where} must be an object`);
  const type = material.type ?? "standard";
  if (!MATERIAL_TYPES.includes(type)) throw invalidInput(`${where}.type must be one of ${MATERIAL_TYPES.join(", ")}`);
  return {
    type,
    color: normaliseColour(material.color ?? "#ffffff", `${where}.color`),
    emissive: material.emissive === undefined ? null : normaliseColour(material.emissive, `${where}.emissive`),
    emissiveIntensity: boundedNumber(material.emissive_intensity ?? 1, `${where}.emissive_intensity`, 0, 20),
    metalness: boundedNumber(material.metalness ?? 0.2, `${where}.metalness`, 0, 1),
    roughness: boundedNumber(material.roughness ?? 0.5, `${where}.roughness`, 0, 1),
    opacity: boundedNumber(material.opacity ?? 1, `${where}.opacity`, 0, 1),
    doubleSided: material.double_sided === true,
  };
}

function resolveAnimations(animations, duration, where) {
  if (!Array.isArray(animations)) throw invalidInput(`${where} must be a list`);
  if (animations.length > 12) throw invalidInput(`${where} has at most 12 tracks`);
  return animations.map((track, index) => normaliseTrack(track, duration, `${where}[${index}]`));
}

function resolveCamera(camera, duration) {
  return {
    fov: boundedNumber(camera.fov ?? 35, "camera.fov", 10, 90),
    position: vector(camera.position ?? [0, 0, 9], "camera.position", 200),
    lookAt: vector(camera.look_at ?? [0, 0, 0], "camera.look_at", 200),
    animations: resolveAnimations(camera.animations ?? [], duration, "camera.animations").map((track) => {
      if (!/^position\.[xyz]$/.test(track.property)) throw invalidInput("camera.animations can animate position.x, position.y and position.z only");
      return track;
    }),
  };
}

function resolveLights(lights) {
  if (!Array.isArray(lights)) throw invalidInput("template lights must be a list");
  if (lights.length > LIMITS.maxLights) throw invalidInput(`a scene has at most ${LIMITS.maxLights} lights`);
  return lights.map((light, index) => {
    const where = `lights[${index}]`;
    if (!LIGHT_TYPES.includes(light?.type)) throw invalidInput(`${where}.type must be one of ${LIGHT_TYPES.join(", ")}`);
    return {
      type: light.type,
      color: normaliseColour(light.color ?? "#ffffff", `${where}.color`),
      groundColor: normaliseColour(light.ground_color ?? "#333333", `${where}.ground_color`),
      intensity: boundedNumber(light.intensity ?? 1, `${where}.intensity`, 0, 500),
      position: vector(light.position ?? [0, 5, 5], `${where}.position`, 200),
    };
  });
}

function vector(value, where, limit, { length = 3, positive = false } = {}) {
  if (!Array.isArray(value) || value.length !== length) throw invalidInput(`${where} must be a list of ${length} numbers`);
  return value.map((entry, index) => {
    const number = boundedNumber(entry, `${where}[${index}]`, positive ? 0.001 : -limit, limit);
    return number;
  });
}

function scaleVector(value, where) {
  return Array.isArray(value) ? vector(value, where, 100, { positive: true }) : Array(3).fill(boundedNumber(value, where, 0.001, 100));
}

function boundedNumber(value, where, minimum, maximum) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number < minimum || number > maximum) {
    throw invalidInput(`${where} must be a number from ${minimum} to ${maximum}, got ${JSON.stringify(value)}`);
  }
  return number;
}

function boundedInteger(value, where, minimum, maximum) {
  const number = boundedNumber(value, where, minimum, maximum);
  if (!Number.isInteger(number)) throw invalidInput(`${where} must be a whole number, got ${JSON.stringify(value)}`);
  return number;
}

/**
 * Checks the pixel budget of a render: the size times the supersampling squared.
 *
 * @param resolved - From resolveScene (object)
 * @param supersample - 1 or 2 (number)
 * @throws PluginError kind `invalid_input` - When the render would draw too many pixels
 */
export function assertRenderBudget(resolved, supersample) {
  if (resolved.width * resolved.height * supersample ** 2 > LIMITS.maxRenderedPixels) {
    throw invalidInput(`${resolved.width}x${resolved.height} with supersample ${supersample} draws more than ${LIMITS.maxRenderedPixels} pixels per frame; lower the size or the supersampling`);
  }
}

export { PARAMETER_TYPES, OBJECT_TYPES };
