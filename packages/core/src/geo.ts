/**
 * Where an assembly sits on the Earth.
 *
 * ARCHITECTURE.md calls the macro/micro handoff "a coordinate-frame problem,
 * not a model conversion problem": both engines draw the same definitions, only
 * the frame changes. This module is that frame. Nothing here renders — it turns
 * a geodetic site into the 4×4 a host multiplies the scene root by, and back.
 *
 * Three frames meet here, and each has its own convention:
 *
 * - **Geodetic (WGS84)** — latitude, longitude, height above the ellipsoid.
 *   What a surveyor or a GIS hands over, and the only one a human reads.
 * - **ECEF** — Earth-centred, Earth-fixed, metres. What a global engine keeps
 *   its camera in, CesiumJS included. Its origin is the centre of the planet,
 *   so numbers here are ~6.4e6 and single-precision maths must never touch it.
 * - **Scene local** — TwinKit's own frame: metres, Y up, -Z forward, right
 *   handed. Every node transform and every joint axis in a document is written
 *   in it, and no document field says where on Earth it is.
 *
 * ENU (east-north-up) is the hinge. It is the only frame that both a geodetic
 * site and a scene local can be written in without a convention clash, because
 * "which way is up" and "which way is north" are stated in its name rather than
 * assumed. A site is therefore an ENU frame plus a heading, and the scene is
 * pinned into it by a fixed rotation.
 *
 * The one convention worth stating twice: `heading` is a **bearing**, not a
 * mathematical angle. It is the direction the scene's -Z axis points, measured
 * clockwise from true north, so 0 is north and 90 is east. A compass reads the
 * same number, which is what makes it checkable on site with a phone.
 */
import type { Site, Vec3 } from '@twinkit/protocol';

/** WGS84 semi-major axis, metres. */
const WGS84_A = 6378137;
/** WGS84 flattening: the ellipsoid is 1/298.257223563 shorter at the poles. */
const WGS84_F = 1 / 298.257223563;
/** First eccentricity squared, `f(2-f)`. */
const WGS84_E2 = WGS84_F * (2 - WGS84_F);

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

/** A geodetic position without the heading — the part ECEF conversion needs. */
export type Geodetic = Pick<Site, 'latitude' | 'longitude' | 'height'>;

/** Wrap a longitude into (-180, 180]; 190° and -170° are the same meridian. */
export function normalizeLongitude(degrees: number): number {
  const wrapped = ((degrees + 180) % 360 + 360) % 360 - 180;
  // A longitude of exactly 180 belongs at the top of the range, not its bottom.
  return wrapped === -180 ? 180 : wrapped;
}

/** Wrap a bearing into [0, 360). */
export function normalizeHeading(degrees: number): number {
  const wrapped = degrees % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/** Geodetic → Earth-centred Earth-fixed, metres. */
export function geodeticToEcef(site: Geodetic): Vec3 {
  const lat = site.latitude * RAD;
  const lon = site.longitude * RAD;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  // Radius of curvature in the prime vertical: the ellipsoid's local "sea
  // level" radius at this latitude, which is what height is measured against.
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
 * reaches sub-millimetre agreement in four passes for every point on or near
 * the surface. A height of -1000 km to +10 000 km costs a couple more passes.
 */
export function ecefToGeodetic(ecef: Vec3): Geodetic {
  const [x, y, z] = ecef;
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
    // The classical fixed-point step: move the latitude by the ellipsoid's
    // pull on the height, which converges quadratically near the surface.
    const next = Math.atan2(z + WGS84_E2 * n * sinLat, p);
    const settled = Math.abs(next - lat) < 1e-13;
    lat = next;
    if (settled) break;
  }

  // Height from the dot product form, not from `p / cos(lat) - N`: within a
  // degree of the pole the cosine is ~0.017 and dividing by it turns a
  // nanometre of `p` into a millimetre of height.
  const sinLat = Math.sin(lat);
  const height =
    p * Math.cos(lat) + z * sinLat - WGS84_A * Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);

  return { latitude: lat * DEG, longitude: lon * DEG, height };
}

/**
 * The ENU basis at a site, as three unit vectors in ECEF.
 *
 * North is the ellipsoid's meridian tangent and up is its surface normal, which
 * is what makes this a *geodetic* frame rather than a geocentric one. The
 * difference is up to 0.19° of tilt — about 3 m of drift over a kilometre — so
 * getting it from the ellipsoid rather than from the centre of the Earth is the
 * whole point.
 */
export function siteEnuBasis(site: Geodetic): { east: Vec3; north: Vec3; up: Vec3 } {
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
 * instead is a silent transpose that looks like a model in the wrong place.
 */
export function enuToEcefMatrix(site: Geodetic): number[] {
  const { east, north, up } = siteEnuBasis(site);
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
 * Two fixed rotations and no scale. First Y-up becomes Z-up (the scene's up is
 * +Y, ENU's is +Z), then the whole thing turns about up so that the scene's -Z
 * lands on the site's heading. With `heading = 0` the scene's +X points east
 * and its +Y points at the sky; the columns below are the images of the three
 * scene axes written in ENU, which is why they read as they do.
 */
export function sceneToEnuMatrix(heading: number): number[] {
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

/**
 * Scene local → ECEF: the matrix that puts the assembly on the planet.
 *
 * Multiply the scene root by this and every node, joint axis and anchor inside
 * it is already in Earth coordinates, which is what lets a global engine draw a
 * proxy for the same equipment without a second model.
 */
export function siteWorldMatrix(site: Site): number[] {
  return multiplyMatrices(enuToEcefMatrix(site), sceneToEnuMatrix(site.heading));
}

/** ECEF → scene local. The inverse of `siteWorldMatrix`, not a transpose. */
export function worldToSiteMatrix(site: Site): number[] {
  return invertRigid(siteWorldMatrix(site));
}

/** One scene-local point, placed in ECEF. */
export function localToEcef(site: Site, point: Vec3): Vec3 {
  const m = siteWorldMatrix(site);
  const [x, y, z] = point;
  return [
    (m[0] as number) * x + (m[4] as number) * y + (m[8] as number) * z + (m[12] as number),
    (m[1] as number) * x + (m[5] as number) * y + (m[9] as number) * z + (m[13] as number),
    (m[2] as number) * x + (m[6] as number) * y + (m[10] as number) * z + (m[14] as number),
  ];
}

/** One ECEF point, expressed in a site's scene-local frame. */
export function ecefToLocal(site: Site, point: Vec3): Vec3 {
  const m = worldToSiteMatrix(site);
  const [x, y, z] = point;
  return [
    (m[0] as number) * x + (m[4] as number) * y + (m[8] as number) * z + (m[12] as number),
    (m[1] as number) * x + (m[5] as number) * y + (m[9] as number) * z + (m[13] as number),
    (m[2] as number) * x + (m[6] as number) * y + (m[10] as number) * z + (m[14] as number),
  ];
}

/**
 * Where true north points, in the scene's own frame.
 *
 * The one thing a renderer needs from a site: a unit vector it can draw a
 * needle along and a label at the end of. Deriving it here rather than in the
 * viewport keeps the transpose honest — a renderer that computes `-sin(heading)`
 * inline gets the sign right by luck for half the circle and wrong for the rest.
 *
 * The scene-to-ENU matrix is a pure rotation, so its transpose is its inverse,
 * and the components of ENU north in scene space are the y components of its
 * three basis columns.
 */
export function northInScene(heading: number): Vec3 {
  const m = sceneToEnuMatrix(heading);
  return [m[1] as number, m[5] as number, m[9] as number];
}

/** Two sites, on the ground: how far apart, and which way. */
export interface SiteOffset {
  /** Ground distance in metres, ignoring height. */
  distance: number;
  /** True bearing from `from` to `to`, degrees clockwise from north in [0, 360). */
  bearing: number;
  /** Height difference, metres; positive means `to` is higher. */
  rise: number;
}

/**
 * Distance and bearing from one site to another.
 *
 * Computed in the *starting* site's ENU frame rather than with a great-circle
 * formula, because that is the frame a map of one plant is drawn in: a bearing
 * read off this is the same bearing a total station would report, and the
 * distance is the one an operator would pace out. Over a few kilometres the
 * curvature difference is under a millimetre, and a plant is a few kilometres.
 */
export function siteOffset(from: Geodetic, to: Geodetic): SiteOffset {
  const a = geodeticToEcef(from);
  const b = geodeticToEcef(to);
  const { east, north, up } = siteEnuBasis(from);
  const dx = (b[0] as number) - (a[0] as number);
  const dy = (b[1] as number) - (a[1] as number);
  const dz = (b[2] as number) - (a[2] as number);
  const e = dx * (east[0] as number) + dy * (east[1] as number) + dz * (east[2] as number);
  const n = dx * (north[0] as number) + dy * (north[1] as number) + dz * (north[2] as number);
  const u = dx * (up[0] as number) + dy * (up[1] as number) + dz * (up[2] as number);
  return {
    distance: Math.hypot(e, n),
    bearing: normalizeHeading(Math.atan2(e, n) * DEG),
    rise: u,
  };
}

/** Every field a site needs, in range. Used by the editor before an edit lands. */
export interface SiteProblem {
  field: 'latitude' | 'longitude' | 'height' | 'heading';
  message: string;
}

/**
 * What is wrong with a typed site, if anything.
 *
 * Ranges are checked here rather than only in protocol validation so the editor
 * can refuse a value before it reaches the document, and both agree on what
 * "in range" means: a latitude of 91 is not a place on this planet.
 */
export function checkSite(site: Geodetic & { heading: number }): SiteProblem[] {
  const problems: SiteProblem[] = [];
  if (!Number.isFinite(site.latitude) || site.latitude < -90 || site.latitude > 90) {
    problems.push({ field: 'latitude', message: 'Latitude must be between -90 and 90 degrees.' });
  }
  if (!Number.isFinite(site.longitude) || site.longitude < -180 || site.longitude > 180) {
    problems.push({ field: 'longitude', message: 'Longitude must be between -180 and 180 degrees.' });
  }
  if (!Number.isFinite(site.height)) {
    problems.push({ field: 'height', message: 'Height must be a finite number of metres.' });
  }
  if (!Number.isFinite(site.heading) || site.heading < 0 || site.heading >= 360) {
    problems.push({ field: 'heading', message: 'Heading must be a bearing in [0, 360).' });
  }
  return problems;
}

/** Column-major 4×4 product, `a · b`, in the same layout. */
export function multiplyMatrices(a: readonly number[], b: readonly number[]): number[] {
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
 * cannot produce the tiny shear that comes from inverting a matrix built out of
 * sines and cosines (which would make a round-trip look like a scale).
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
