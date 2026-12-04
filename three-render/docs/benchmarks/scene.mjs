// shared scene: spinning torus knot product + floor, deterministic by t
export function buildScene(THREE, w, h) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x101820);
  const camera = new THREE.PerspectiveCamera(35, w / h, 0.1, 100);
  camera.position.set(0, 0, 9);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x223344, 1.2));
  const key = new THREE.DirectionalLight(0xffffff, 2.5); key.position.set(3, 4, 5); scene.add(key);
  const mesh = new THREE.Mesh(new THREE.TorusKnotGeometry(1.6, 0.5, 256, 48), new THREE.MeshStandardMaterial({ color: 0xff5a36, metalness: 0.4, roughness: 0.35 }));
  scene.add(mesh);
  const set = (t) => { mesh.rotation.y = t * 2 * Math.PI * 0.25; mesh.rotation.x = 0.3 * Math.sin(t); };
  return { scene, camera, set };
}
