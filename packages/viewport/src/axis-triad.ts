/**
 * Orientation triad for the sub view.
 *
 * The window has its own camera and no floor grid, so a part floating in it
 * gives no clue which way it faces. Three lines and three letters say that in
 * 48 px. Orthographic on purpose: this is a diagram of the camera's basis, not
 * a perspective view of the model, and it must stay readable at any zoom.
 */
export interface Axis2 {
  /** Screen offset, -1..1, x to the right. */
  x: number;
  /** Screen offset, -1..1, y downwards (SVG). */
  y: number;
}

export interface AxisTriad {
  x: Axis2;
  y: Axis2;
  z: Axis2;
}

/** The triad for a camera at `yaw`/`pitch` degrees, in the orbit convention. */
export function axisTriad(yawDeg: number, pitchDeg: number): AxisTriad {
  const rad = Math.PI / 180;
  const yaw = yawDeg * rad;
  const pitch = pitchDeg * rad;
  const cosYaw = Math.cos(yaw);
  const sinYaw = Math.sin(yaw);
  const cosPitch = Math.cos(pitch);
  const sinPitch = Math.sin(pitch);

  // Same basis `OrbitCamera.eye()` implies.
  const forward: [number, number, number] = [-sinYaw * cosPitch, -sinPitch, -cosYaw * cosPitch];
  const right: [number, number, number] = [cosYaw, 0, -sinYaw];
  const up: [number, number, number] = [
    right[1] * forward[2] - right[2] * forward[1],
    right[2] * forward[0] - right[0] * forward[2],
    right[0] * forward[1] - right[1] * forward[0],
  ];

  const project = (vector: readonly [number, number, number]): Axis2 => {
    const sx = vector[0] * right[0] + vector[1] * right[1] + vector[2] * right[2];
    const sy = vector[0] * up[0] + vector[1] * up[1] + vector[2] * up[2];
    return { x: sx, y: -sy };
  };

  return {
    x: project([1, 0, 0]),
    y: project([0, 1, 0]),
    z: project([0, 0, 1]),
  };
}
