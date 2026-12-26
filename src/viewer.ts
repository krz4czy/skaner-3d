import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { STLExporter } from "three/examples/jsm/exporters/STLExporter.js";
import { OBJExporter } from "three/examples/jsm/exporters/OBJExporter.js";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";

export interface ViewerHandle {
  dispose: () => void;
  setMeasureMode: (on: boolean) => void;
  clearMeasure: () => void;
  getMeasureDistance: () => number | null;
  applyScale: (scale: number) => void;
  exportBlob: (kind: "stl" | "obj" | "glb") => Promise<Blob>;
}

export async function mountViewer(host: HTMLElement, url: string): Promise<ViewerHandle> {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x101418);
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  host.appendChild(renderer.domElement);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;

  scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.1));
  const key = new THREE.DirectionalLight(0xffffff, 1.4);
  key.position.set(2, 4, 3);
  scene.add(key);
  const grid = new THREE.GridHelper(2, 20, 0x3d4c5c, 0x24303a);
  scene.add(grid);

  const loader = new GLTFLoader();
  const gltf = await loader.loadAsync(url);
  const root = gltf.scene;
  scene.add(root);

  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3()).length() || 1;
  const center = box.getCenter(new THREE.Vector3());
  controls.target.copy(center);
  camera.position.copy(center).add(new THREE.Vector3(size * 0.7, size * 0.45, size * 0.8));
  camera.near = size / 100;
  camera.far = size * 20;
  camera.updateProjectionMatrix();

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const markers: THREE.Mesh[] = [];
  let measureMode = false;
  let points: THREE.Vector3[] = [];
  let line: THREE.Line | null = null;
  let scale = 1;

  function resize() {
    const w = host.clientWidth || 320;
    const h = host.clientHeight || 320;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }
  resize();
  const observer = new ResizeObserver(resize);
  observer.observe(host);

  function markerAt(point: THREE.Vector3) {
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(size * 0.012, 16, 16),
      new THREE.MeshBasicMaterial({ color: 0xf0b429 }),
    );
    mesh.position.copy(point);
    scene.add(mesh);
    markers.push(mesh);
  }

  function onPointer(event: PointerEvent) {
    if (!measureMode) return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObject(root, true);
    if (!hits.length) return;
    if (points.length >= 2) {
      clearMeasure();
    }
    const point = hits[0].point.clone();
    points.push(point);
    markerAt(point);
    if (points.length === 2) {
      const geometry = new THREE.BufferGeometry().setFromPoints(points);
      line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: 0xf0b429 }));
      scene.add(line);
    }
  }
  renderer.domElement.addEventListener("pointerup", onPointer);

  let frame = 0;
  const tick = () => {
    frame = requestAnimationFrame(tick);
    controls.update();
    renderer.render(scene, camera);
  };
  tick();

  function clearMeasure() {
    points = [];
    markers.splice(0).forEach((mesh) => {
      scene.remove(mesh);
      mesh.geometry.dispose();
    });
    if (line) {
      scene.remove(line);
      line.geometry.dispose();
      line = null;
    }
  }

  return {
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      renderer.domElement.removeEventListener("pointerup", onPointer);
      controls.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
    setMeasureMode(on: boolean) {
      measureMode = on;
      controls.enabled = !on;
    },
    clearMeasure,
    getMeasureDistance() {
      if (points.length < 2) return null;
      return points[0].distanceTo(points[1]);
    },
    applyScale(next: number) {
      scale = next;
      root.scale.setScalar(next);
    },
    async exportBlob(kind) {
      const clone = root.clone(true);
      clone.scale.setScalar(scale);
      clone.updateMatrixWorld(true);
      if (kind === "stl") {
        const data = new STLExporter().parse(clone, { binary: true });
        if (typeof data === "string") return new Blob([data], { type: "model/stl" });
        const copy = new Uint8Array(data.byteLength);
        copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        return new Blob([copy.buffer], { type: "model/stl" });
      }
      if (kind === "obj") {
        const text = new OBJExporter().parse(clone);
        return new Blob([text], { type: "text/plain" });
      }
      const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
        new GLTFExporter().parse(
          clone,
          (result) => {
            if (result instanceof ArrayBuffer) resolve(result);
            else reject(new Error("Eksport GLB nie powiódł się."));
          },
          (error) => reject(error),
          { binary: true },
        );
      });
      return new Blob([buffer], { type: "model/gltf-binary" });
    },
  };
}
