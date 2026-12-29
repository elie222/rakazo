import { IMAGE_MARK_COLOR, IMAGE_MARK_EDGE_COLOR } from "@rakazo/contracts";
import type { Material, Object3D } from "three";
import {
  DirectionalLight,
  DoubleSide,
  HemisphereLight,
  MeshStandardMaterial,
  PerspectiveCamera,
  Plane,
  Raycaster,
  Scene,
  Sphere,
  Texture,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { ViewHelper } from "three/addons/helpers/ViewHelper.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import type { ModelCut } from "./model-file";
import {
  cutOutline,
  cutPlane,
  fitLights,
  hitModel,
  isShape,
  modelBounds,
  modelParts,
  readModel,
  shapesByKind,
} from "./model-file";

const FIELD_OF_VIEW = 40;
const HALF_VIEW = (FIELD_OF_VIEW * Math.PI) / 360;
/** Past these a graphics card can no longer tell the points of a model apart. */
const SMALLEST = 1e-18;
const LARGEST = 1e18;
const NEAR_CLICK = 6;
/** Room the zoom, cut and reset buttons take below the axes. */
const AXES_BOTTOM = 160;
const PIN_RADIUS = 12;
/** An arrow key turns the model as dragging it that way does, or moves it with Shift. */
const KEY_TURN = Math.PI / 36;
const KEY_MOVE = 30;
const ARROWS: Record<string, [number, number] | undefined> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

export type ModelView = Awaited<ReturnType<typeof openModelView>>;

/** Milliseconds the page may be busy with pictures before it answers. */
const LONGEST_WAIT = 500;
/** So many programs are built fast enough while the whole model is first drawn. */
const FEW_KINDS = 8;

/**
 * Hands the graphics card a model bit by bit: each picture, then a shape of each kind, drawn one pixel
 * large, for the card builds a program when it is first used. Without a card this takes a while, so
 * the page answers in between and the viewer can be closed.
 */
async function prepare(
  renderer: WebGLRenderer,
  model: Object3D,
  scene: Scene,
  camera: PerspectiveCamera,
  frame: HTMLElement,
) {
  await renderer.compileAsync(scene, camera);
  const shapes: Object3D[] = [];
  // Textures of one picture share what the card is given.
  const pictures = new Map<unknown, Texture>();
  model.traverse((part) => {
    if (!isShape(part)) return;
    shapes.push(part);
    for (const value of Object.values(part.material))
      if (value instanceof Texture) pictures.set(value.source, value);
  });
  const kinds = shapesByKind(model);
  // What stands behind glass is drawn once more, with programs of its own.
  const glass = kinds.filter(({ material }) => "transmission" in material && material.transmission);
  const gl = renderer.getContext();
  const answer = async () => {
    // Asking for a pixel waits until the graphics card is done.
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    await new Promise((resolve) => setTimeout(resolve));
  };
  let answered = performance.now();
  for (const picture of pictures.values()) {
    if (!frame.isConnected) return;
    renderer.initTexture(picture);
    if (performance.now() - answered < LONGEST_WAIT) continue;
    await answer();
    answered = performance.now();
  }
  if (kinds.length <= FEW_KINDS) return;
  renderer.setSize(1, 1, false);
  for (const shape of shapes) shape.layers.disable(0);
  for (const kind of kinds) {
    if (!frame.isConnected) break;
    const shown = [kind, ...glass.slice(0, 1)];
    for (const shape of shown) shape.layers.enable(0);
    renderer.render(scene, camera);
    for (const shape of shown) shape.layers.disable(0);
    await answer();
  }
  for (const shape of shapes) shape.layers.enable(0);
}

/** Draws a model file in `frame`, to turn and zoom; rejects a file that cannot be shown. */
export async function openModelView(frame: HTMLElement, bytes: Uint8Array, mimeType: string) {
  const model = await readModel(bytes, mimeType);
  const parts = modelParts(model);
  const bounds = modelBounds(model, parts);
  const ball = bounds.getBoundingSphere(new Sphere());
  const { center, radius } = ball;
  if (!(radius > SMALLEST && radius < LARGEST)) throw new Error("Model has no size to show");
  fitLights(model, ball);

  const renderer = new WebGLRenderer({ antialias: true, alpha: true });
  const canvas = renderer.domElement;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.localClippingEnabled = true;
  renderer.autoClear = false;
  // Until its first drawing three.js clears to black, whatever `alpha` says.
  renderer.setClearAlpha(0);
  canvas.tabIndex = 0;
  canvas.setAttribute("role", "application");
  canvas.className =
    "absolute inset-0 size-full focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";
  frame.append(canvas);

  const camera = new PerspectiveCamera(FIELD_OF_VIEW, 1, radius / 100, radius * 20);
  // Aimed from the camera, above and to its left, so each visible side of a box is lit differently.
  const light = new DirectionalLight(0xffffff, 2.4);
  light.position.set(-0.25, 1, 1);
  camera.add(light, light.target);
  const outline = new LineSegments2(
    new LineSegmentsGeometry(),
    new LineMaterial({ color: 0xe08a2e, linewidth: 2.5 }),
  );
  outline.visible = false;
  outline.position.copy(center);
  const scene = new Scene().add(
    model,
    camera,
    outline,
    new HemisphereLight(0xffffff, 0x8088a0, 0.8),
  );

  // Seen through the cut, the inside of a closed surface is what a solid's cut face covers, so
  // painting it flat fills the face without building one.
  const cutting = { value: false };
  // Without a cut this stands far off, so that the first cut needs no programs of its own.
  const nowhere = new Plane(new Vector3(0, 0, 1), radius * 1000);
  const knife = nowhere.clone();
  const materials = new Set<Material>();
  model.traverse((part) => {
    const { material = [] } = part as { material?: Material | Material[] };
    for (const one of [material].flat()) materials.add(one);
  });
  for (const material of materials) {
    material.side = DoubleSide;
    material.clippingPlanes = [knife];
    // Bare metal is black without surroundings to reflect.
    if (material instanceof MeshStandardMaterial) material.metalness = 0;
    material.onBeforeCompile = (shader) => {
      shader.uniforms.cutting = cutting;
      shader.fragmentShader = `uniform bool cutting;\n${shader.fragmentShader.replace(
        "#include <dithering_fragment>",
        "#include <dithering_fragment>\nif (cutting && !gl_FrontFacing) gl_FragColor = vec4(0.76, 0.8, 0.88, 1.0);",
      )}`;
    };
  }

  const axes = new ViewHelper(camera, canvas);
  axes.location.bottom = AXES_BOTTOM;
  axes.setLabels("X", "Y", "Z");
  // A surface lying on the cut would be half drawn, so the cut keeps a hair more than it says, and
  // the slider goes a little past the model to take all of it away.
  const hair = radius / 50_000;
  let cut: ModelCut | null = null;
  let onDraw: (() => void) | null = null;
  const paintView = () => {
    renderer.clear();
    renderer.render(scene, camera);
    axes.render(renderer);
  };
  const draw = () => {
    paintView();
    onDraw?.();
  };
  const drawn = { width: 0, height: 0 };
  const resize = () => {
    const { clientWidth: width, clientHeight: height } = frame;
    if (!width || !height || (width === drawn.width && height === drawn.height)) return;
    Object.assign(drawn, { width, height });
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    draw();
  };

  const fit = radius / Math.sin(HALF_VIEW);
  const controls = new OrbitControls(camera, canvas);
  const resetView = () => {
    const narrow = Math.min(1, frame.clientWidth / (frame.clientHeight || 1)) || 1;
    camera.position
      .set(1, 0.8, 1.6)
      .setLength((fit * 1.1) / narrow)
      .add(center);
    controls.target.copy(center);
    controls.update();
  };
  controls.minDistance = radius / 20;
  controls.maxDistance = radius * 15;
  canvas.addEventListener("keydown", (event) => {
    const [x, y] = ARROWS[event.key] ?? [];
    if (x === undefined || y === undefined) return;
    event.preventDefault();
    if (event.shiftKey) return controls.pan(x * KEY_MOVE, y * KEY_MOVE);
    controls.rotateLeft(x * KEY_TURN);
    controls.rotateUp(y * KEY_TURN);
  });
  resetView();
  await prepare(renderer, model, scene, camera, frame);
  controls.addEventListener("change", draw);
  const resized = new ResizeObserver(resize);
  resized.observe(frame);
  resize();

  const size = bounds.getSize(new Vector3());
  const digits = Math.max(0, 4 - Math.ceil(Math.log10(Math.max(size.x, size.y, size.z))));
  const project = (point: Vector3) => {
    const { x, y } = point.clone().project(camera);
    return [((x + 1) / 2) * canvas.clientWidth, ((1 - y) / 2) * canvas.clientHeight] as const;
  };

  return {
    canvas,
    bounds: bounds.clone().expandByScalar(2 * hair),
    // Adding zero turns a rounded -0 into 0.
    format: (value: number) => (Number(value.toFixed(digits)) + 0).toFixed(digits),
    zoom: (nearer: boolean) => (nearer ? controls.dollyIn(0.8) : controls.dollyOut(0.8)),
    resetView,
    setCut(next: ModelCut | null) {
      if (!next && !cut) return;
      cut = next && { ...next, at: next.at + (next.above ? -hair : hair) };
      cutting.value = Boolean(cut);
      knife.copy(cut ? cutPlane(cut) : nowhere);
      const lines = cut ? cutOutline(parts, cut) : [];
      outline.visible = lines.length > 0;
      if (lines.length) {
        outline.geometry.dispose();
        for (let at = 0; at < lines.length; at += 1) lines[at]! -= center.getComponent(at % 3);
        outline.geometry = new LineSegmentsGeometry().setPositions(lines);
      }
      draw();
    },
    /** The visible spot at a place on the canvas, in pixels from its top left corner. */
    hit(x: number, y: number) {
      const caster = new Raycaster();
      const place = new Vector2(
        (x / canvas.clientWidth) * 2 - 1,
        1 - (y / canvas.clientHeight) * 2,
      );
      caster.setFromCamera(place, camera);
      // Lines and points are too thin to hit, so a click a few pixels away counts.
      const across = 2 * camera.position.distanceTo(controls.target) * Math.tan(HALF_VIEW);
      const near = (NEAR_CLICK * across) / canvas.clientHeight;
      caster.params.Line.threshold = near;
      caster.params.Points.threshold = near;
      return hitModel(model, caster, cut && cutPlane(cut));
    },
    /**
     * Tells `moved` where `point` is on the canvas and whether the cut took it away, now and
     * whenever the view changes.
     */
    follow(point: Vector3, moved: (x: number, y: number, cutAway: boolean) => void) {
      onDraw = () =>
        moved(...project(point), cut !== null && cutPlane(cut).distanceToPoint(point) < -hair / 2);
      onDraw();
      return () => {
        onDraw = null;
      };
    },
    /** The view as shown, with the numbered pin at `point`. */
    async picture(point: Vector3): Promise<Blob> {
      paintView();
      const copy = document.createElement("canvas");
      copy.width = canvas.width;
      copy.height = canvas.height;
      const paint = copy.getContext("2d")!;
      paint.fillStyle = getComputedStyle(frame).backgroundColor;
      paint.fillRect(0, 0, copy.width, copy.height);
      paint.drawImage(canvas, 0, 0);
      paint.scale(renderer.getPixelRatio(), renderer.getPixelRatio());
      const [x, y] = project(point);
      paint.beginPath();
      paint.arc(x, y, PIN_RADIUS, 0, Math.PI * 2);
      paint.fillStyle = IMAGE_MARK_COLOR;
      paint.fill();
      paint.lineWidth = 2;
      paint.strokeStyle = IMAGE_MARK_EDGE_COLOR;
      paint.stroke();
      paint.fillStyle = IMAGE_MARK_EDGE_COLOR;
      paint.font = "600 13px sans-serif";
      paint.textAlign = "center";
      paint.textBaseline = "middle";
      paint.fillText("1", x, y);
      return new Promise((resolve, reject) =>
        copy.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error("No picture"))),
          "image/png",
        ),
      );
    },
    dispose() {
      resized.disconnect();
      controls.dispose();
      axes.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
