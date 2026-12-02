/**
 * The macro/micro coordinate contract.
 *
 * A global engine keeps its camera in ECEF; TwinKit keeps every node, joint
 * axis and anchor in a scene-local frame. ARCHITECTURE.md calls the handoff
 * "a coordinate-frame problem, not a model conversion problem", so this module
 * is the frame: it converts a WGS84 site into the matrix a host multiplies the
 * scene root by, and back. Nothing here renders, and nothing here reads a
 * document — the origin is deployment configuration, which keeps definitions
 * location-free and every document authored before a survey still valid.
 *
 * Three frames meet here, each with its own convention:
 *
 * - **Geodetic (WGS84)** — latitude, longitude, height above the ellipsoid.
 *   What a surveyor or a GIS hands over, and the only one a human reads.
 * - **ECEF** — Earth-centred, Earth-fixed, metres. Its origin is the centre of
 *   the planet, so coordinates are ~6.4e6 and single-precision maths must never
 *   touch them.
 * - **Scene local** — metres, Y up, -Z forward, right handed. Every transform
 *   in `Assembly_Definition.json` is written in it.
 *
 * ENU (east-north-up) is the hinge: it is the only frame that states which way
 * is up and which way is north in its name rather than assuming them.
 *
 * `heading` is a **bearing**, not a mathematical angle: the direction the
 * scene's -Z axis faces, clockwise from true north. 0 is north, 90 is east, so
 * a compass reads the same number.
 */

/** Metres, WGS84 semi-major axis. */
const WGS84_A = 6378137;
/** WGS84 flattening: the ellipsoid is 1/298.257223563 shorter at the poles. */
const WGS84_F = 1 / 298.257223563;
/** First eccentricity squared, `f(2-f)`. */
const WGS84_E2 = WGS84_F * (2 - WGS84_F);

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

export type Vec3 = readonly [number, number, number];

/** Where an assembly sits on the Earth. Supplied by deployment, never by a document. */
export interface GeodeticOrigin {
  latitude: number;
  longitude: number;
  /** Metres above the ellipsoid, not above mean sea level. */
  height: number;
  /** Bearing the scene's -Z axis faces, clockwise from true north. Defaults to 0. */
  heading?: number;
}

/** A geodetic position without the heading — the part the ECEF conversion needs. */
export type Geodetic = Pick<GeodeticOrigin, 'latitude' | 'longitude' | 'height'>;

/** Wrap a longitude into [-180, 180). 190° and -170° are the same meridian. */
export function normalizeLongitude(degrees: number): number {
  // Values already in range come back untouched: the modulo round-trip adds a
  // 1e-14 tail (121.4737 becomes 121.47370000000001), and a configuration
  // echo that does not match what the operator wrote reads like a bug.
  if (degrees >= -180 && degrees < 180) return degrees;
  return ((degrees + 180) % 360 + 360) % 360 - 180;
}

/** Wrap a bearing into [0, 360). */
export function normalizeHeading(degrees: number): number {
  if (degrees >= 0 && degrees < 360) return degrees;
  const wrapped = degrees % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/** Geodetic → Earth-centred Earth-fixed, metres. */
export function geodeticToEcef(site: Geodetic): Vec3 {
  const lat = site.latitude * RAD;
  const lon = site.longitude * RAD;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  // Radius of curvature in the prime vertical: the ellipsoid's local radius at
  // this latitude, which is what `height` is measured against.
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return [
    (n + site.height) * cosLat * Math.cos(lon),
    (n + site.height) * cosLat * Math.sin(lon),
    (n * (1 - WGS84_E2) + site.height) * sinLat,
  ];
}

/**
 * Earth-centred Earth-fixed → geodetic.
 *
 * Iterates the latitude instead of using a closed form: the closed forms are
 * either approximate at the poles or need a special case there, and this loop
 * reaches sub-millimetre agreement in four passes for any point on or near the
 * surface.
 */
export function ecefToGeodetic(ecef: Vec3): Geodetic {
  const [x, y, z] = ecef;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new RangeError('ECEF coordinates must be finite metres.');
  }
  const lon = Math.atan2(y, x);
  const p = Math.hypot(x, y);
  // At a pole `p` is zero and `atan2(z, p)` is exactly ±90°, which is the right
  // answer; below it the iteration would divide by zero, so it is skipped.
  if (p < 1e-9) {
    return {
      latitude: z >= 0 ? 90 : -90,
      longitude: 0,
      height: Math.abs(z) - WGS84_A * (1 - WGS84_F),
    };
  }

  let lat = Math.atan2(z, p * (1 - WGS84_E2));
  for (let pass = 0; pass < 10; pass += 1) {
    const sinLat = Math.sin(lat);
    const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    const next = Math.atan2(z + WGS84_E2 * n * sinLat, p);
    const settled = Math.abs(next - lat) < 1e-13;
    lat = next;
    if (settled) break;
  }

  // Height from the dot product form, not `p / cos(lat) - N`: within a degree
  // of the pole the cosine is ~0.017 and dividing by it turns a nanometre of
  // `p` into a millimetre of height.
  const sinLat = Math.sin(lat);
  const height = p * Math.cos(lat) + z * sinLat - WGS84_A * Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return { latitude: lat * DEG, longitude: lon * DEG, height };
}

/**
 * The ENU basis at a site, as three unit vectors in ECEF.
 *
 * North is the meridian tangent and up is the surface normal, which makes this
 * a *geodetic* frame rather than a geocentric one. The difference is up to
 * 0.19° of tilt — about 3 m of drift over a kilometre — so taking it from the
 * ellipsoid is the whole point.
 */
export function enuBasis(site: Geodetic): { east: Vec3; north: Vec3; up: Vec3 } {
  const lat = site.latitude * RAD;
  const lon = site.longitude * RAD;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);
  return {
    east: [-sinLon, cosLon, 0],
    north: [-sinLat * cosLon, -sinLat * sinLon, cosLat],
    up: [cosLat * cosLon, cosLat * sinLon, sinLat],
  };
}

/**
 * ENU → ECEF as a column-major 4×4, ready for `Matrix4.fromArray`.
 *
 * math.gl and glTF both store matrices column-major, so the first four numbers
 * are the east axis and the last four are the translation. Writing rows here
 * would be a silent transpose that looks like a model in the wrong place.
 */
export function enuToEcefMatrix(site: Geodetic): number[] {
  const { east, north, up } = enuBasis(site);
  const origin = geodeticToEcef(site);
  return [
    east[0], east[1], east[2], 0,
    north[0], north[1], north[2], 0,
    up[0], up[1], up[2], 0,
    origin[0], origin[1], origin[2], 1,
  ];
}

/**
 * Scene local → ENU.
 *
 * Two fixed rotations and no scale: Y-up becomes Z-up, then the scene turns
 * about up so its -Z lands on the site's heading. With `heading = 0` the
 * scene's +X points east and +Y points at the sky. The columns are the images
 * of the three scene axes written in ENU, which is why they read as they do.
 */
export function sceneToEnuMatrix(heading = 0): number[] {
  const h = normalizeHeading(heading) * RAD;
  const sinH = Math.sin(h);
  const cosH = Math.cos(h);
  return [
    cosH, -sinH, 0, 0,
    0, 0, 1, 0,
    -sinH, -cosH, 0, 0,
    0, 0, 0, 1,
  ];
}

/** Scene local → ECEF: the matrix that puts the assembly on the planet. */
export function sceneToEcefMatrix(origin: GeodeticOrigin): number[] {
  return multiplyMatrices(enuToEcefMatrix(origin), sceneToEnuMatrix(origin.heading ?? 0));
}

/** ECEF → scene local. The inverse of `sceneToEcefMatrix`, not a transpose. */
export function ecefToSceneMatrix(origin: GeodeticOrigin): number[] {
  return invertRigid(sceneToEcefMatrix(origin));
}

/** One scene-local point, placed in ECEF. */
export function localToEcef(origin: GeodeticOrigin, point: Vec3): Vec3 {
  const m = sceneToEcefMatrix(origin);
  const [x, y, z] = point;
  return [
    (m[0] as number) * x + (m[4] as number) * y + (m[8] as number) * z + (m[12] as number),
    (m[1] as number) * x + (m[5] as number) * y + (m[9] as number) * z + (m[13] as number),
    (m[2] as number) * x + (m[6] as number) * y + (m[10] as number) * z + (m[14] as number),
  ];
}

/** One ECEF point, expressed in a site's scene-local frame. */
export function ecefToLocal(origin: GeodeticOrigin, point: Vec3): Vec3 {
  const m = ecefToSceneMatrix(origin);
  const [x, y, z] = point;
  return [
    (m[0] as number) * x + (m[4] as number) * y + (m[8] as number) * z + (m[12] as number),
    (m[1] as number) * x + (m[5] as number) * y + (m[9] as number) * z + (m[13] as number),
    (m[2] as number) * x + (m[6] as number) * y + (m[10] as number) * z + (m[14] as number),
  ];
}

/**
 * Validate an origin read from untrusted deployment configuration.
 *
 * Returns a normalised copy: longitude and heading are wrapped rather than
 * rejected, because 190° is a real meridian and refusing it would make a
 * correct survey look like a typo. A latitude of 91 is rejected, because 90
 * exists and looks like a successful edit.
 */
export function parseGeodeticOrigin(value: unknown): GeodeticOrigin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Geodetic origin must be an object with latitude, longitude and height.');
  }
  const record = value as Record<string, unknown>;
  const latitude = finiteField(record, 'latitude');
  const longitude = finiteField(record, 'longitude');
  const height = finiteField(record, 'height');
  if (latitude < -90 || latitude > 90) {
    throw new RangeError('Geodetic origin latitude must be between -90 and 90 degrees.');
  }
  const heading = record.heading === undefined ? 0 : finiteField(record, 'heading');
  return {
    latitude,
    longitude: normalizeLongitude(longitude),
    height,
    heading: normalizeHeading(heading),
  };
}

function finiteField(record: Record<string, unknown>, field: string): number {
  const value = record[field];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`Geodetic origin ${field} must be a finite number.`);
  }
  return value;
}

/** Column-major 4×4 product, `a · b`, in the same layout. */
function multiplyMatrices(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) {
        sum += (a[k * 4 + row] as number) * (b[column * 4 + k] as number);
      }
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

/**
 * Inverse of a rigid transform: transpose the rotation, negate and rotate the
 * translation. Cheaper and better conditioned than a general inverse, and it
 * cannot produce the tiny shear that inverting a matrix built from sines and
 * cosines would (which makes a round-trip look like a scale).
 */
function invertRigid(m: readonly number[]): number[] {
  const r00 = m[0] as number;
  const r10 = m[1] as number;
  const r20 = m[2] as number;
  const r01 = m[4] as number;
  const r11 = m[5] as number;
  const r21 = m[6] as number;
  const r02 = m[8] as number;
  const r12 = m[9] as number;
  const r22 = m[10] as number;
  const tx = m[12] as number;
  const ty = m[13] as number;
  const tz = m[14] as number;
  return [
    r00, r01, r02, 0,
    r10, r11, r12, 0,
    r20, r21, r22, 0,
    -(r00 * tx + r10 * ty + r20 * tz),
    -(r01 * tx + r11 * ty + r21 * tz),
    -(r02 * tx + r12 * ty + r22 * tz),
    1,
  ];
}
