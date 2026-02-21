"use client";

import {
  Component,
  useRef,
  useMemo,
} from "react";
import type { ReactNode, ErrorInfo, MutableRefObject } from "react";
import { Canvas, useFrame } from "@react-three/fiber";
import { Text, OrbitControls } from "@react-three/drei";
import type { AsciiPoint } from "@/lib/types";
import {
  NoToneMapping,
  CanvasTexture,
  NearestFilter,
  LinearFilter,
  PlaneGeometry,
  ShaderMaterial,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  DoubleSide,
  Color,
} from "three";
import type { Group, InstancedMesh as InstancedMeshType } from "three";

class RendererErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; errorMsg: string }
> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMsg: "" };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, errorMsg: error.message };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("3D Renderer error:", error.message, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="webgl-fallback">
          <div className="webgl-fallback-icon">▦</div>
          <div className="webgl-fallback-title">Renderer Error</div>
          <div className="webgl-fallback-msg">{this.state.errorMsg}</div>
        </div>
      );
    }
    return this.props.children;
  }
}

const DIM_GREEN = "#005a15";
const FONT_URL = "/fonts/JetBrainsMono-Regular.ttf";

// --- Texture Atlas ---
// 16 chars baked into a 4x4 grid on a 256x256 canvas (64px per cell)
const ATLAS_CHARS = ["@", "#", "*", ".", "|", "-", "+", "~", ":", ";", "=", "O", "o", "0", "x", "X"];
const ATLAS_SIZE = 256;
const ATLAS_COLS = 4;
const ATLAS_CELL = ATLAS_SIZE / ATLAS_COLS; // 64px

const charToIndex = new Map<string, number>();
ATLAS_CHARS.forEach((c, i) => charToIndex.set(c, i));

function buildAtlasTexture(): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = ATLAS_SIZE;
  canvas.height = ATLAS_SIZE;
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);

  ctx.fillStyle = "#ffffff";
  ctx.font = `bold ${ATLAS_CELL * 0.7}px monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  for (let i = 0; i < ATLAS_CHARS.length; i++) {
    const col = i % ATLAS_COLS;
    const row = Math.floor(i / ATLAS_COLS);
    const cx = col * ATLAS_CELL + ATLAS_CELL / 2;
    const cy = row * ATLAS_CELL + ATLAS_CELL / 2;
    ctx.fillText(ATLAS_CHARS[i], cx, cy);
  }

  const texture = new CanvasTexture(canvas);
  texture.minFilter = LinearFilter;
  texture.magFilter = NearestFilter;
  texture.flipY = false;
  return texture;
}

// --- Shaders ---
const MAX_INSTANCES = 120_000;

const vertexShader = /* glsl */ `
  attribute vec3 basePosition;
  attribute float charIndex;

  uniform float uTime;
  uniform float uAtlasCols;

  varying vec2 vUv;

  void main() {
    // Compute atlas UV for this char
    float col = mod(charIndex, uAtlasCols);
    float row = floor(charIndex / uAtlasCols);
    float cellSize = 1.0 / uAtlasCols;

    // Map quad UV (0-1) to atlas cell
    vUv = vec2(
      (col + uv.x) * cellSize,
      (row + (1.0 - uv.y)) * cellSize
    );

    // Sine-wave animation on Y
    float animY = basePosition.y + sin(uTime * 0.5 + basePosition.x * 0.1) * 0.15;
    vec3 pos = vec3(basePosition.x, animY, basePosition.z);

    // Billboard: align quad to face camera
    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    mvPosition.xy += position.xy * 0.9; // position is the quad vertex (-0.5 to 0.5)

    gl_Position = projectionMatrix * mvPosition;
  }
`;

const fragmentShader = /* glsl */ `
  uniform sampler2D uAtlas;
  uniform vec3 uColor;

  varying vec2 vUv;

  void main() {
    vec4 texel = texture2D(uAtlas, vUv);
    if (texel.a < 0.1) discard;

    gl_FragColor = vec4(uColor * texel.rgb, texel.a);
  }
`;

// --- GPU resource factory (called once per component lifetime via useMemo) ---
function createGpuResources() {
  const basePositionArr = new Float32Array(MAX_INSTANCES * 3);
  const charIndexArr = new Float32Array(MAX_INSTANCES);
  const atlas = buildAtlasTexture();

  const plane = new PlaneGeometry(1, 1);
  const geometry = new InstancedBufferGeometry();
  geometry.index = plane.index;
  geometry.attributes.position = plane.attributes.position;
  geometry.attributes.uv = plane.attributes.uv;

  const basePosAttr = new InstancedBufferAttribute(basePositionArr, 3);
  basePosAttr.setUsage(35048); // DynamicDrawUsage
  geometry.setAttribute("basePosition", basePosAttr);

  const charIdxAttr = new InstancedBufferAttribute(charIndexArr, 1);
  charIdxAttr.setUsage(35048);
  geometry.setAttribute("charIndex", charIdxAttr);

  geometry.instanceCount = 0;

  const material = new ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: {
      uAtlas: { value: atlas },
      uTime: { value: 0 },
      uColor: { value: new Color("#00ff41") },
      uAtlasCols: { value: ATLAS_COLS },
    },
    transparent: true,
    depthWrite: true,
    side: DoubleSide,
  });

  return { basePositionArr, charIndexArr, geometry, material };
}

// --- InstancedMesh Point Cloud ---
function InstancedPointCloud({
  pointsRef,
}: {
  pointsRef: MutableRefObject<AsciiPoint[]>;
}) {
  const meshRef = useRef<InstancedMeshType>(null);
  const prevCountRef = useRef(0);

  // useMemo for render-visible values (geometry, material as JSX props)
  const gpu = useMemo(() => createGpuResources(), []);

  useFrame((state) => {
    const mesh = meshRef.current;
    if (!mesh) return;

    // Access GPU objects through the mesh ref for mutations — not through useMemo'd values
    const geom = mesh.geometry as InstancedBufferGeometry;
    const mat = mesh.material as ShaderMaterial;

    mat.uniforms.uTime.value = state.clock.elapsedTime;

    const points = pointsRef.current;
    const currentCount = points.length;
    const prev = prevCountRef.current;

    // Reset when points array is emptied (new generation started)
    if (currentCount === 0 && prev > 0) {
      prevCountRef.current = 0;
      geom.instanceCount = 0;
      return;
    }

    if (currentCount > prev) {
      // Write only the delta to GPU buffers
      const basePosAttr = geom.getAttribute("basePosition") as InstancedBufferAttribute;
      const charIdxAttr = geom.getAttribute("charIndex") as InstancedBufferAttribute;
      const bpa = basePosAttr.array as Float32Array;
      const cia = charIdxAttr.array as Float32Array;

      for (let i = prev; i < Math.min(currentCount, MAX_INSTANCES); i++) {
        const p = points[i];
        const i3 = i * 3;
        bpa[i3] = p.x;
        bpa[i3 + 1] = p.y;
        bpa[i3 + 2] = p.z;
        cia[i] = charToIndex.get(p.char) ?? 1; // default to '#'
      }

      basePosAttr.needsUpdate = true;
      charIdxAttr.needsUpdate = true;

      const writeCount = Math.min(currentCount, MAX_INSTANCES);
      geom.instanceCount = writeCount;
      prevCountRef.current = writeCount;
    }
  });

  return (
    <mesh
      ref={meshRef as React.RefObject<InstancedMeshType>}
      geometry={gpu.geometry}
      material={gpu.material}
      frustumCulled={false}
    />
  );
}

function IdleCube() {
  const ref = useRef<Group>(null);

  useFrame((state) => {
    if (!ref.current) return;
    ref.current.rotation.x = state.clock.elapsedTime * 0.3;
    ref.current.rotation.y = state.clock.elapsedTime * 0.5;
  });

  const cubeChars = useMemo(() => {
    const chars: { pos: [number, number, number]; char: string }[] = [];
    const size = 4;
    const step = 2;

    for (let x = -size; x <= size; x += step) {
      for (let y = -size; y <= size; y += step) {
        for (let z = -size; z <= size; z += step) {
          const onEdge =
            [
              x === -size || x === size,
              y === -size || y === size,
              z === -size || z === size,
            ].filter(Boolean).length >= 2;
          if (onEdge) {
            chars.push({
              pos: [x, y, z],
              char: x === -size || x === size ? "|" : "-",
            });
          }
        }
      }
    }
    return chars;
  }, []);

  return (
    <group ref={ref}>
      {cubeChars.map(({ pos, char }, i) => (
        <Text
          key={i}
          font={FONT_URL}
          fontSize={1.2}
          color={DIM_GREEN}
          position={pos}
          anchorX="center"
          anchorY="middle"
        >
          {char}
        </Text>
      ))}
    </group>
  );
}

function EmptyHint() {
  const ref = useRef<Group>(null);

  useFrame((state) => {
    if (!ref.current) return;
    ref.current.position.y = Math.sin(state.clock.elapsedTime * 0.8) * 0.5;
  });

  return (
    <group ref={ref}>
      <Text
        font={FONT_URL}
        fontSize={1.8}
        color={DIM_GREEN}
        anchorX="center"
        anchorY="middle"
        position={[0, 2, 0]}
      >
        {"[ TYPE A SUBJECT ]"}
      </Text>
      <Text
        font={FONT_URL}
        fontSize={1}
        color={DIM_GREEN}
        anchorX="center"
        anchorY="middle"
        position={[0, -1, 0]}
        fillOpacity={0.5}
      >
        {"lion · skull · spaceship · guitar"}
      </Text>
    </group>
  );
}

function Scene({
  pointsRef,
  pointCount,
  loading,
}: {
  pointsRef: MutableRefObject<AsciiPoint[]>;
  pointCount: number;
  loading: boolean;
}) {
  return (
    <>
      <ambientLight intensity={0.1} />
      <OrbitControls
        autoRotate
        autoRotateSpeed={0.8}
        enableDamping
        dampingFactor={0.05}
        minDistance={10}
        maxDistance={150}
      />
      {loading && pointCount === 0 && <IdleCube />}
      {pointCount > 0 && <InstancedPointCloud pointsRef={pointsRef} />}
      {!loading && pointCount === 0 && <EmptyHint />}
    </>
  );
}

export default function AsciiViewer({
  pointsRef,
  pointCount,
  loading,
}: {
  pointsRef: MutableRefObject<AsciiPoint[]>;
  pointCount: number;
  loading: boolean;
}) {
  return (
    <div className="ascii-viewer">
      <RendererErrorBoundary>
        <Canvas
          camera={{ position: [0, 0, 55], fov: 60 }}
          gl={{ antialias: true, alpha: false, toneMapping: NoToneMapping }}
          onCreated={({ gl }) => {
            gl.setClearColor("#050505");
            const { width, height } = gl.domElement;
            if (width < 100 || height < 100) {
              console.warn(
                `[AsciiViewer] Canvas is very small (${width}x${height}). ` +
                  "Check that the container has explicit dimensions."
              );
            }
          }}
          style={{ background: "#050505" }}
          fallback={
            <div className="webgl-fallback">
              <div className="webgl-fallback-icon">▦</div>
              <div className="webgl-fallback-title">WebGL Unavailable</div>
              <div className="webgl-fallback-msg">
                3D rendering requires WebGL support.
              </div>
            </div>
          }
        >
          <Scene pointsRef={pointsRef} pointCount={pointCount} loading={loading} />
        </Canvas>
      </RendererErrorBoundary>
      <div className="glow-overlay" />
    </div>
  );
}
