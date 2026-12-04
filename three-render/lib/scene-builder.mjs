/**
 * Builds a three.js scene from a resolved scene (scene-spec.mjs) and poses it at any time.
 *
 * Nothing here touches WebGL, a file or a clock: three.js, the text classes, the typeface and the decoded pictures are
 * passed in, so the poses can be tested without a renderer and a frame depends on its time only.
 *
 * This file targets three.js r162, the last release that still runs on WebGL 1 (headless-gl is WebGL 1). From r163
 * on, `TextGeometry` calls its thickness `depth` instead of `height`.
 */
import { sampleKeyframes, sampleSpin } from "./animation.mjs";

const TEXT_BEVEL_THICKNESS = 0.02;
const TEXT_BEVEL_SIZE = 0.015;
const MIN_TEXT_THICKNESS = 0.001;

/**
 * @param dependencies - `{THREE, TextGeometry, Font, fontData, images}`; `images` maps a picture path to `{width, height, data}` (RGBA, top row flipped to the bottom already) (object)
 * @param resolved - From resolveScene (object)
 * @returns `{scene, camera, objects, pose}`; `pose(seconds)` moves everything to that time (object)
 */
export function buildThreeScene(dependencies, resolved) {
  const { THREE } = dependencies;
  const scene = new THREE.Scene();
  if (resolved.background !== "transparent") scene.background = new THREE.Color(resolved.background);
  const camera = new THREE.PerspectiveCamera(resolved.camera.fov, resolved.width / resolved.height, 0.1, 400);
  for (const light of resolved.lights) scene.add(buildLight(THREE, light));
  const objects = new Map();
  for (const spec of resolved.objects) {
    const built = buildObject(dependencies, spec);
    scene.add(built.object);
    objects.set(spec.id, built);
  }
  const pose = (seconds) => {
    for (const built of objects.values()) poseObject(built, seconds);
    poseCamera(camera, resolved.camera, seconds);
  };
  pose(0);
  return { scene, camera, objects, pose };
}

function buildLight(THREE, light) {
  switch (light.type) {
    case "ambient": return new THREE.AmbientLight(light.color, light.intensity);
    case "hemisphere": return new THREE.HemisphereLight(light.color, light.groundColor, light.intensity);
    case "directional": {
      const directional = new THREE.DirectionalLight(light.color, light.intensity);
      directional.position.set(...light.position);
      return directional;
    }
    default: {
      const point = new THREE.PointLight(light.color, light.intensity, 0, 2);
      point.position.set(...light.position);
      return point;
    }
  }
}

function buildObject(dependencies, spec) {
  const { THREE } = dependencies;
  const hasOpacityTrack = spec.animations.some((track) => track.property === "opacity");
  const isImage = spec.type === "image-plane" || spec.type === "image-box";
  const texture = isImage ? buildTexture(dependencies, spec.image) : null;
  const material = buildMaterial(THREE, spec.material, { texture, transparent: hasOpacityTrack || isImage });
  const geometry = buildGeometry(dependencies, spec, texture);
  const object = new THREE.Mesh(geometry.geometry, material);
  const base = {
    position: [...spec.position], rotation: [...spec.rotation],
    scale: spec.scale.map((component) => component * geometry.fit), opacity: spec.material.opacity,
  };
  return { object, spec, base, material };
}

function buildGeometry({ THREE, TextGeometry, Font, fontData }, spec, texture) {
  switch (spec.type) {
    case "text": {
      const geometry = new TextGeometry(spec.text, {
        font: new Font(fontData), size: spec.size, height: Math.max(spec.depth, MIN_TEXT_THICKNESS), curveSegments: 8,
        bevelEnabled: spec.bevel, bevelThickness: spec.size * TEXT_BEVEL_THICKNESS, bevelSize: spec.size * TEXT_BEVEL_SIZE, bevelSegments: 3,
      });
      geometry.center();
      geometry.computeBoundingBox();
      const width = geometry.boundingBox.max.x - geometry.boundingBox.min.x;
      return { geometry, fit: spec.fitWidth && width > spec.fitWidth ? spec.fitWidth / width : 1 };
    }
    case "box": return { geometry: new THREE.BoxGeometry(...spec.size), fit: 1 };
    case "sphere": return { geometry: new THREE.SphereGeometry(spec.radius, 48, 32), fit: 1 };
    case "torus-knot": return { geometry: new THREE.TorusKnotGeometry(spec.radius, spec.tube, 256, 48), fit: 1 };
    case "torus": return { geometry: new THREE.TorusGeometry(spec.radius, spec.tube, 24, 128), fit: 1 };
    case "plane": return { geometry: new THREE.PlaneGeometry(...spec.size), fit: 1 };
    case "cylinder": return { geometry: new THREE.CylinderGeometry(spec.radius, spec.radius, spec.height, 64), fit: 1 };
    case "image-plane": return { geometry: new THREE.PlaneGeometry(spec.height * aspectOf(texture), spec.height), fit: 1 };
    default: return { geometry: new THREE.BoxGeometry(spec.height * aspectOf(texture), spec.height, spec.depth), fit: 1 };
  }
}

function aspectOf(texture) {
  return texture.image.width / texture.image.height;
}

function buildTexture({ THREE, images }, imagePath) {
  const decoded = images.get(imagePath);
  if (!decoded) throw new Error(`picture ${imagePath} was not decoded`);
  const texture = new THREE.DataTexture(decoded.data, decoded.width, decoded.height, THREE.RGBAFormat);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

function buildMaterial(THREE, spec, { texture, transparent }) {
  const common = {
    color: spec.color, opacity: spec.opacity, transparent: transparent || spec.opacity < 1,
    side: spec.doubleSided ? THREE.DoubleSide : THREE.FrontSide, ...(texture ? { map: texture } : {}),
  };
  if (spec.type === "basic") return new THREE.MeshBasicMaterial(common);
  return new THREE.MeshStandardMaterial({
    ...common, metalness: spec.metalness, roughness: spec.roughness,
    ...(spec.emissive ? { emissive: spec.emissive, emissiveIntensity: spec.emissiveIntensity } : {}),
  });
}

/** Moves one object to a time: its base pose, then keyframe tracks (they set), then spins (they add). */
function poseObject({ object, spec, base, material }, seconds) {
  const position = [...base.position];
  const rotation = [...base.rotation];
  const scale = [...base.scale];
  let uniformScale = 1;
  let opacity = base.opacity;
  for (const track of spec.animations) {
    const value = sampleKeyframes(track, seconds);
    if (value === null) continue;
    const [group, axis] = track.property.split(".");
    if (track.property === "opacity") opacity = value;
    else if (track.property === "scale.all") uniformScale = value;
    else if (group === "position") position[AXES[axis]] = value;
    else if (group === "rotation") rotation[AXES[axis]] = value;
    else scale[AXES[axis]] = base.scale[AXES[axis]] * value;
  }
  for (const track of spec.animations) if (track.spin) rotation[AXES[track.property.split(".")[1]]] += sampleSpin(track, seconds);
  object.position.set(...position);
  object.rotation.set(...rotation);
  object.scale.set(scale[0] * uniformScale, scale[1] * uniformScale, scale[2] * uniformScale);
  material.opacity = opacity;
}

function poseCamera(camera, spec, seconds) {
  const position = [...spec.position];
  for (const track of spec.animations) {
    const value = sampleKeyframes(track, seconds);
    if (value !== null) position[AXES[track.property.split(".")[1]]] = value;
  }
  camera.position.set(...position);
  camera.lookAt(...spec.lookAt);
}

const AXES = Object.freeze({ x: 0, y: 1, z: 2 });
