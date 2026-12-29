import * as THREE from './tw-three.js';
import { GLTFLoader } from './tw-GLTFLoader.js';
import { OrbitControls } from './tw-OrbitControls.js';

// A single GLB can reuse a material, skeleton, texture or bitmap on many meshes.
function release(root) {
  const resources = new Set(), bitmaps = new Set();
  root.traverse(node => {
    if (node.geometry) resources.add(node.geometry);
    if (node.skeleton) resources.add(node.skeleton);
    if (!node.material) return;
    for (const material of [node.material].flat()) {
      if (resources.has(material)) continue;
      resources.add(material);
      for (const texture of Object.values(material)) {
        if (!texture?.isTexture) continue;
        resources.add(texture);
        if (texture.image?.close) bitmaps.add(texture.image);
      }
    }
  });
  resources.forEach(resource => resource.dispose());
  bitmaps.forEach(bitmap => bitmap.close());
}

export function createStage(container) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('webgl2', { antialias: true, alpha: true });
  if (!context) throw new Error('Enable WebGL 2 in this browser to rotate the model.');
  const renderer = new THREE.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  renderer.setClearColor(0, 0);
  canvas.setAttribute('aria-label', '3D model. Drag to orbit, scroll or pinch to zoom.');
  Object.assign(canvas.style, { width: '100%', height: '100%', display: 'block', cursor: 'grab' });
  container.prepend(canvas);

  const scene = new THREE.Scene();
  // Match the warm key and cool fill in the game portraits, preserving GLB materials.
  scene.add(new THREE.HemisphereLight(0xfff9ed, 0xe8d8c8, 1.75));
  const light = (color, strength, x, y, z) => {
    const source = new THREE.DirectionalLight(color, strength);
    source.position.set(x, y, z);
    scene.add(source);
  };
  light(0xfff4e6, 2.05, -3, 5, 6);
  light(0xe9f3ff, 0.95, 4, 2, 4);
  light(0xfff4db, 1.55, 2, 4, -4);

  const loader = new GLTFLoader();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 40);
  camera.position.set(0, 0, 8);
  const controls = new OrbitControls(camera, canvas);
  controls.autoRotateSpeed = 1.55;
  controls.minZoom = 0.32;
  controls.maxZoom = 8;
  controls.minPolarAngle = 0.04;
  controls.maxPolarAngle = Math.PI - 0.04;
  controls.enableDamping = true;
  controls.dampingFactor = 0.18;
  controls.zoomToCursor = true;

  let gltf, holder, mixer, request, generation = 0;
  let disposed = false, visible = true, playing = true, frame = 0, last = 0;
  let aspect = 1, fitWidth = 2, fitHeight = 2, facing = new THREE.Vector3(0, 0, 1);
  function schedule() {
    if (!frame && !disposed && visible && !document.hidden && holder && !context.isContextLost()) {
      frame = requestAnimationFrame(draw);
    }
  }
  function draw(now) {
    frame = 0;
    if (disposed || !holder || document.hidden || !visible || context.isContextLost()) return;
    const delta = Math.min(Math.max(0, now - last) / 1000, 0.06);
    last = now;
    const changed = controls.update(delta);
    if (playing && mixer) mixer.update(delta);
    renderer.render(scene, camera);
    if (changed || controls.autoRotate || (playing && mixer)) schedule();
  }
  function resume() {
    last = performance.now();
    schedule();
  }
  controls.addEventListener('change', schedule);
  controls.addEventListener('start', () => { canvas.style.cursor = 'grabbing'; });
  controls.addEventListener('end', () => { canvas.style.cursor = 'grab'; });
  document.addEventListener('visibilitychange', resume);
  canvas.addEventListener('webglcontextrestored', resume);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) resume();
  });
  visibility.observe(container);

  function frameCamera() {
    const half = Math.max(fitWidth / aspect, fitHeight) * 0.57;
    camera.top = half;
    camera.bottom = -half;
    camera.right = half * aspect;
    camera.left = -camera.right;
    camera.updateProjectionMatrix();
    schedule();
  }
  function size() {
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h) return;
    aspect = w / h;
    const ratio = Math.min(Math.max(1.5, window.devicePixelRatio || 1), 2.5, Math.sqrt(2400000 / (w * h)));
    renderer.setDrawingBufferSize(w, h, ratio);
    frameCamera();
  }
  const resize = new ResizeObserver(size);
  resize.observe(container);

  function reset() {
    // Flush residual drag velocity so a quick change cannot spin the next file.
    controls.enableDamping = false;
    controls.update(0);
    controls.enableDamping = true;
    controls.target.set(0, 0, 0);
    camera.position.copy(facing).multiplyScalar(8);
    camera.zoom = 1;
    controls.update(0);
    frameCamera();
  }
  function setClip(index) {
    if (!mixer || !gltf.animations[index]) return;
    mixer.stopAllAction();
    mixer.clipAction(gltf.animations[index]).reset().play();
    mixer.update(0);
    resume();
  }
  function clear() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (mixer) {
      mixer.stopAllAction();
      mixer.uncacheRoot(gltf.scene);
    }
    if (holder) scene.remove(holder);
    if (gltf) release(gltf.scene);
    holder = mixer = gltf = null;
    renderer.renderLists.dispose();
    renderer.clear();
  }

  async function load(url, readShared) {
    if (disposed) throw new Error('The model viewer has closed.');
    const token = ++generation;
    request?.abort();
    request = new AbortController();
    clear();
    try {
      let data;
      if (readShared) data = await readShared(url, request.signal);
      else {
        const response = await fetch(url, { signal: request.signal });
        if (!response.ok) throw new Error('The model file could not be loaded.');
        data = await response.arrayBuffer();
      }
      if (token !== generation) return null;
      const parsed = await loader.parseAsync(data, '/');
      // Parsing embedded textures is asynchronous and cannot itself be aborted.
      if (token !== generation) { release(parsed.scene); return null; }
      gltf = parsed;
      const model = gltf.scene;
      holder = new THREE.Group();
      holder.add(model);
      if (gltf.animations.length) {
        mixer = new THREE.AnimationMixer(model);
        setClip(0);
      }
      let triangles = 0;
      const anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
      model.traverse(mesh => {
        if (!mesh.isMesh) return;
        mesh.frustumCulled = false;
        triangles += Math.floor((mesh.geometry.index ?? mesh.geometry.attributes.position).count / 3)
          * (mesh.isInstancedMesh ? mesh.count : 1);
        for (const material of [mesh.material].flat()) {
          if (material.map) material.map.anisotropy = anisotropy;
        }
      });
      // Measure in the posed rig's world space. Only move the outer group so
      // animation tracks on the model can never overwrite the fitted transform.
      model.updateMatrixWorld(true);
      const bounds = new THREE.Box3().setFromObject(model, true);
      const extent = bounds.getSize(new THREE.Vector3());
      const longest = Math.max(extent.x, extent.y, extent.z);
      if (!Number.isFinite(longest) || longest <= 0) throw new Error('This file has no visible model.');
      const scale = 2 / longest;
      holder.scale.setScalar(scale);
      bounds.getCenter(holder.position).multiplyScalar(-scale);
      holder.updateMatrixWorld(true);
      scene.add(holder);
      // A slightly raised frontal view for pets, a higher angle for flat props.
      facing.set(extent.z > 1.6 * extent.x ? .35 : .055, extent.y < longest * .4 ? .65 : .075, 1).normalize();
      reset();
      camera.updateMatrixWorld();
      const projected = bounds.applyMatrix4(holder.matrix).applyMatrix4(camera.matrixWorldInverse);
      const fit = projected.getSize(new THREE.Vector3());
      fitWidth = fit.x;
      fitHeight = fit.y;
      size();
      resume();
      return { clips: gltf.animations.length, triangles, clipNames: gltf.animations.map(c => c.name) };
    } catch (error) {
      if (token !== generation) return null;
      clear();
      throw error;
    }
  }

  return {
    load, reset, setClip,
    setPlay(value) { playing = Boolean(value); resume(); },
    setRotate(value) { controls.autoRotate = Boolean(value); resume(); },
    zoom(factor) {
      camera.zoom = THREE.MathUtils.clamp(camera.zoom * factor, controls.minZoom, controls.maxZoom);
      frameCamera();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      request?.abort();
      clear();
      resize.disconnect();
      visibility.disconnect();
      document.removeEventListener('visibilitychange', resume);
      canvas.removeEventListener('webglcontextrestored', resume);
      controls.removeEventListener('change', schedule);
      controls.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
