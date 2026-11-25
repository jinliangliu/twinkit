import { load } from '@loaders.gl/core';
import { GLTFLoader, postProcessGLTF } from '@loaders.gl/gltf';
import { luma } from '@luma.gl/core';
import { AnimationLoop, type AnimationProps, type ScenegraphNode, GroupNode, ModelNode } from '@luma.gl/engine';
import { createScenegraphsFromGLTF } from '@luma.gl/gltf';
import { webgl2Adapter } from '@luma.gl/webgl';
import { Matrix4 } from '@math.gl/core';
import { boundsCenter, boundsRadius, composeLocalMatrix, JointController } from '@twinkit/core';
import type { ControlRequestPayload } from '@twinkit/protocol';
import { TwinRuntime } from '@twinkit/runtime';

import definition from '../valve-assembly/Assembly_Definition.json';
// Bundled as a hashed asset so both `vite dev` and `vite preview` resolve it.
import glbUrl from './valve.glb?url';
import assetManifest from './valve.asset.json';

const viewport = document.getElementById('viewport') as HTMLDivElement;
const log = document.getElementById('log') as HTMLPreElement;
const openButton = document.getElementById('open-valve') as HTMLButtonElement;
const autoButton = document.getElementById('auto-rotate') as HTMLButtonElement;

/**
 * Injected control callback. This is a mock backend adapter: it logs the
 * simplified operator command and the protocol request. A production adapter
 * must POST the request to the business backend over an authenticated channel.
 */
const onControlCommand = (request: ControlRequestPayload): void => {
  const operatorCommand = { command: 'OPEN', target: 'valve_01' };
  console.log('control command', operatorCommand);
  console.log('protocol request', request);
  log.textContent = `control command: ${JSON.stringify(operatorCommand)}\nprotocol: ${JSON.stringify(request)}`;
};

const runtime = new TwinRuntime({ definition, assets: [assetManifest], onControlRequest: onControlCommand });
runtime.assertAssetsResolved();

const device = await luma.createDevice({
  adapters: [webgl2Adapter],
  createCanvasContext: { container: viewport, width: 800, height: 560 },
});

const asset = await load(glbUrl, GLTFLoader);
const gltf = postProcessGLTF(asset);
const scenegraphs = createScenegraphsFromGLTF(device, gltf, { useByteColors: false });

/** luma.gl node ids are the glTF node names, so the manifest name is enough. */
function findNode(name: string): ScenegraphNode {
  let found: ScenegraphNode | null = null;
  for (const scene of scenegraphs.scenes) {
    scene.preorderTraversal((node) => {
      if (node.id === name) found = node;
    });
  }
  if (!found) throw new Error(`Asset node "${name}" not found in valve.glb.`);
  return found;
}

// Placement comes from the definition, not from the GLB: the same asset can be
// instantiated several times with different transforms.
for (const node of runtime.definition.nodes) {
  const target = findNode(runtime.assetNodeName(node.id) ?? node.id);
  target.setMatrix(new Matrix4(composeLocalMatrix(node.transform.position, node.transform.rotation)));
}

const handwheel = findNode(runtime.assetNodeName('valve_handwheel_01') ?? 'valve_handwheel_01');
const sceneNodes = runtime.scene;
const stem = sceneNodes.find((node) => node.id === 'valve_stem_01');
const handwheelState = sceneNodes.find((node) => node.id === 'valve_handwheel_01');
if (!stem || !handwheelState) throw new Error('Reference definition is missing valve nodes.');

const controller = new JointController({
  parent: stem,
  child: handwheelState,
  axis: [0, 1, 0],
});

// Frame the camera from the asset bounds instead of hardcoded coordinates.
const bounds = runtime.bounds;
const center = bounds ? boundsCenter(bounds) : [0, 0.6, 0];
const radius = bounds ? boundsRadius(bounds) : 1.6;
const direction = [1, 0.75, 1.35];
const directionLength = Math.hypot(...direction);
const distance = (radius / Math.tan(Math.PI / 8)) * 1.15;
const eye = [
  center[0] + (direction[0] / directionLength) * distance,
  center[1] + (direction[1] / directionLength) * distance,
  center[2] + (direction[2] / directionLength) * distance,
];

let mode: 'auto' | 'button' = 'auto';
let commandedAngle = 90;
let displayedAngle = 0;

openButton.addEventListener('click', () => {
  runtime.requestControl({
    type: 'control.request',
    nodeId: 'valve_handwheel_01',
    command: 'setAngle',
    value: 90,
    nonce: crypto.randomUUID(),
  });
  mode = 'button';
  commandedAngle = 90;
});

autoButton.addEventListener('click', () => {
  mode = 'auto';
  log.textContent = 'Auto oscillation: 0–90 degrees.';
});

const lighting = {
  lights: [
    { type: 'ambient' as const, color: [255, 255, 255], intensity: 0.75 },
    { type: 'directional' as const, direction: [0.5, -1, 0.3], color: [255, 255, 255], intensity: 1.2 },
  ],
};

const loop = new AnimationLoop({
  device,
  async onInitialize() {
    const resolution = runtime.assetResolution;
    log.textContent = [
      `asset ${assetManifest.assetId} v${assetManifest.version}: ${resolution.triangleCount} triangles`,
      `bindings ${resolution.bindings.length}/${runtime.definition.nodes.length}, unresolved ${resolution.unresolved.length}`,
      `bounds ${bounds ? bounds.min.map((value) => value.toFixed(2)).join(',') : 'n/a'} .. ${bounds ? bounds.max.map((value) => value.toFixed(2)).join(',') : 'n/a'}`,
      'mode=auto',
    ].join('\n');
  },
  onRender({ device: renderDevice, canvasContext, time, width, height }: AnimationProps) {
    displayedAngle = mode === 'auto'
      ? 45 + 45 * Math.sin(time / 1200)
      : displayedAngle + (commandedAngle - displayedAngle) * 0.08;

    controller.updateAngle(displayedAngle);
    // The controller writes the child's local matrix, so the quaternion never
    // has to be converted back into Euler angles for the scenegraph node.
    if (handwheelState.localMatrix) handwheel.setMatrix(new Matrix4(handwheelState.localMatrix));

    const viewMatrix = new Matrix4().lookAt({
      eye,
      center,
      up: [0, 1, 0],
    });
    const projectionMatrix = new Matrix4().perspective({
      fovy: Math.PI / 4,
      aspect: width / Math.max(1, height),
      near: Math.max(0.01, distance / 1000),
      far: distance * 100,
    });
    const viewProjection = projectionMatrix.clone().multiplyRight(viewMatrix);

    for (const scene of scenegraphs.scenes) {
      // glTF materials read `pbrProjection`, including the world matrix that
      // the scene graph accumulates for nested nodes such as the handwheel.
      scene.traverse((node, { worldMatrix }) => {
        if (!(node instanceof ModelNode)) return;
        const modelViewProjectionMatrix = viewProjection.clone().multiplyRight(worldMatrix);
        const normalMatrix = worldMatrix.clone().invert().transpose().toArray();
        normalMatrix[12] = 0;
        normalMatrix[13] = 0;
        normalMatrix[14] = 0;
        node.model.shaderInputs.setProps({
          pbrProjection: {
            modelViewProjectionMatrix,
            modelMatrix: worldMatrix,
            normalMatrix,
            camera: eye,
          },
          lighting,
        });
      });
    }

    const framebuffer = canvasContext.getCurrentFramebuffer({ depthStencilFormat: 'depth24plus' });
    const renderPass = renderDevice.beginRenderPass({ framebuffer, clearColor: [0.06, 0.08, 0.1, 1] });
    for (const scene of scenegraphs.scenes) {
      if (scene instanceof GroupNode) {
        scene.traverse((node) => {
          if (node instanceof ModelNode) node.draw(renderPass);
        });
      }
    }
    renderPass.end();
  },
  onFinalize() {
    scenegraphs.destroy();
  },
  onError(error) {
    log.textContent = `Render error: ${error.message}`;
  },
});

await loop.start();
