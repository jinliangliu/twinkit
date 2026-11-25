import { load } from '@loaders.gl/core';
import { GLTFLoader, postProcessGLTF } from '@loaders.gl/gltf';
import { luma } from '@luma.gl/core';
import { AnimationLoop, type AnimationProps, type ScenegraphNode, GroupNode, ModelNode } from '@luma.gl/engine';
import { createScenegraphsFromGLTF } from '@luma.gl/gltf';
import { webgl2Adapter } from '@luma.gl/webgl';
import { Matrix4 } from '@math.gl/core';
import { buildSceneGraph, JointController } from '@twinkit/core';
import type { ControlRequestPayload } from '@twinkit/protocol';
import { TwinRuntime } from '@twinkit/runtime';

import definition from '../valve-assembly/Assembly_Definition.json';

const viewport = document.getElementById('viewport') as HTMLDivElement;
const log = document.getElementById('log') as HTMLPreElement;
const openButton = document.getElementById('open-valve') as HTMLButtonElement;
const autoButton = document.getElementById('auto-rotate') as HTMLButtonElement;

const device = await luma.createDevice({
  adapters: [webgl2Adapter],
  createCanvasContext: { container: viewport, width: 800, height: 560 },
});

const asset = await load('./valve.glb', GLTFLoader);
const gltf = postProcessGLTF(asset);
const scenegraphs = createScenegraphsFromGLTF(device, gltf, { useByteColors: false });

let handwheel: ScenegraphNode | null = null;
for (const scene of scenegraphs.scenes) {
  scene.preorderTraversal((node) => {
    if (node.id === 'valve_handwheel_01') handwheel = node;
  });
}
if (!handwheel) throw new Error('Node valve_handwheel_01 not found in valve.glb.');

const sceneNodes = buildSceneGraph(definition);
const stem = sceneNodes.find((node) => node.id === 'valve_stem_01');
const handwheelState = sceneNodes.find((node) => node.id === 'valve_handwheel_01');
if (!stem || !handwheelState) throw new Error('Reference definition is missing valve nodes.');

const controller = new JointController({
  parent: stem,
  child: handwheelState,
  axis: [0, 1, 0],
  limits: [0, 90],
});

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

const runtime = new TwinRuntime({ definition, onControlRequest: onControlCommand });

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
    log.textContent = `Loaded valve.glb; nodes=${scenegraphs.gltf.nodes?.length ?? 0}; mode=auto`;
  },
  onRender({ device: renderDevice, canvasContext, time, width, height }: AnimationProps) {
    displayedAngle = mode === 'auto'
      ? 45 + 45 * Math.sin(time / 1200)
      : displayedAngle + (commandedAngle - displayedAngle) * 0.08;

    const rotation = controller.updateAngle(displayedAngle);
    handwheel?.setRotation(rotation);
    handwheel?.updateMatrix();

    const viewMatrix = new Matrix4().lookAt({
      eye: [3, 2.4, 4],
      center: [0, 0.5, 0],
      up: [0, 1, 0],
    });
    const projectionMatrix = new Matrix4().perspective({
      fovy: Math.PI / 4,
      aspect: width / Math.max(1, height),
      near: 0.01,
      far: 100,
    });

    for (const scene of scenegraphs.scenes) {
      scene.traverse((node) => {
        if (node instanceof ModelNode) {
          node.model.shaderInputs.setProps({
            projection: {
              viewMatrix,
              projectionMatrix,
              cameraPositionWorld: [3, 2.4, 4],
            },
            lighting,
          });
        }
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
