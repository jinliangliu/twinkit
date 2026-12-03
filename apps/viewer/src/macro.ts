/**
 * The macro view: a Cesium globe that shares one site origin with the assembly.
 *
 * This layer is deliberately optional and lazy. A twin without `TWINKIT_SITE`
 * has no globe button; a twin with one loads Cesium only when the operator
 * asks for it. The site marker is drawn from the *same* geodetic origin the
 * twin published, so the globe and the parts cannot drift apart by a typo.
 */
import { localToEcef, type GeodeticOrigin, type Vec3 } from '@twinkit/runtime';
// Cesium's ESM bundle does not inject its widget stylesheet. Without it the
// canvas falls back to normal flow and never fills the stage.
import 'cesium/Source/Widgets/widgets.css';

declare global {
  interface Window {
    CESIUM_BASE_URL?: string;
  }
}

type Cesium = typeof import('cesium');
type CesiumViewer = InstanceType<Cesium['Viewer']>;

export interface MacroLayer {
  /** Show or hide the globe. A hidden globe stops rendering. */
  setVisible(visible: boolean): void;
  /** The globe camera as ECEF metres, for conversion into the micro frame. */
  cameraPose(): { position: Vec3; target: Vec3 };
  /** Distance from the globe camera to the site, in metres. */
  distanceToSite(): number;
  /** Read-only camera state for diagnostics and QA. */
  debugState(): { position: Vec3; direction: Vec3; distance: number; entities: number; polylines: number };
  /** Frame the assembly's site. Used on entry and by the Globe button's retry. */
  focusSite(): void;
  /** Put the globe camera `metres` from the site along its current direction. */
  setDistance(metres: number): void;
  /** Multiply the current site distance, for the on-globe zoom controls. */
  zoom(factor: number): void;
  /** Called whenever the globe camera moves. */
  onCameraChange?: (distance: number) => void;
  destroy(): void;
}

/**
 * Create the globe in `host`.
 *
 * `CESIUM_BASE_URL` must be set before Cesium is imported: its workers read the
 * global at module evaluation. Resolving it from `import.meta.env.BASE_URL`
 * keeps the layer deployable under any static prefix.
 */
export async function createMacroLayer(
  host: HTMLElement,
  origin: GeodeticOrigin,
  radius: number,
): Promise<MacroLayer> {
  if (!window.CESIUM_BASE_URL) {
    window.CESIUM_BASE_URL = new URL(`${import.meta.env.BASE_URL}cesium/`, window.location.href).href;
  }
  const cesium = await import('cesium');
  const {
    ArcType,
    Cartesian2,
    Cartesian3,
    Color,
    EllipsoidTerrainProvider,
    HeadingPitchRange,
    HorizontalOrigin,
    LabelStyle,
    Matrix4,
    UrlTemplateImageryProvider,
    VerticalOrigin,
    Viewer,
    Math: CesiumMath,
  } = cesium;

  const site = Cartesian3.fromDegrees(origin.longitude, origin.latitude, origin.height);
  // No photographic base layer: the bundled low-zoom tiles look like a failed
  // satellite feed at inspection distances, and this site has no tile service.
  // The graticule and site marker make the view an honest schematic overview.

  // Cesium measures its container at construction. Creating it while `hidden`
  // freezes the canvas at zero height, which `resize()` alone does not undo.
  host.hidden = false;
  const viewer: CesiumViewer = new Viewer(host, {
    baseLayer: false,
    terrainProvider: new EllipsoidTerrainProvider(),
    animation: false,
    timeline: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    baseLayerPicker: false,
    navigationHelpButton: false,
    fullscreenButton: false,
    infoBox: false,
    selectionIndicator: false,
    shouldAnimate: false,
  });

  // Imagery, when enabled, comes only from Tianditu (NASG), a compliant
  // domestic source. The token is build-time configuration, never embedded in
  // source; without one the schematic graticule remains the whole view.
  const tiandituToken = import.meta.env.VITE_TIANDITU_TOKEN;
  if (typeof tiandituToken === 'string' && tiandituToken.length > 0) {
    viewer.imageryLayers.addImageryProvider(new UrlTemplateImageryProvider({
      url: `https://t{0}.tianditu.gov.cn/img_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0` +
        '&LAYER=img&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles' +
        `&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${encodeURIComponent(tiandituToken)}`,
      subdomains: ['0', '1', '2', '3', '4', '5', '6', '7'],
      maximumLevel: 18,
      credit: 'Tianditu, National Geomatics Center of China',
    }));
  }

  viewer.scene.globe.baseColor = Color.fromCssColorString('#17324d') ?? Color.DARKGRAY;
  viewer.scene.backgroundColor = Color.fromCssColorString('#070c12') ?? Color.BLACK;
  if (viewer.scene.skyBox) viewer.scene.skyBox.show = false;
  if (viewer.scene.skyAtmosphere) viewer.scene.skyAtmosphere.show = false;
  viewer.scene.screenSpaceCameraController.minimumZoomDistance = Math.max(1, radius * 0.2);
  viewer.scene.screenSpaceCameraController.maximumZoomDistance = 5e7;

  viewer.entities.add({
    position: site,
    point: {
      pixelSize: 14,
      color: Color.fromCssColorString('#ffb454') ?? Color.YELLOW,
      outlineColor: Color.WHITE,
      outlineWidth: 2,
    },
    label: {
      text: `TwinKit site · heading ${origin.heading ?? 0}°`,
      font: '600 13px sans-serif',
      style: LabelStyle.FILL_AND_OUTLINE,
      fillColor: Color.WHITE,
      outlineColor: Color.BLACK,
      outlineWidth: 3,
      verticalOrigin: VerticalOrigin.BOTTOM,
      horizontalOrigin: HorizontalOrigin.CENTER,
      pixelOffset: new Cartesian2(0, -14),
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });

  // A 10° graticule around the site gives scale without pretending the low-zoom
  // imagery is survey data. Lines are drawn on the ellipsoid, not as screen UI.
  const gridColor = Color.fromCssColorString('#5eead4')?.withAlpha(0.72) ?? Color.CYAN;
  for (const offset of [-10, -5, 0, 5, 10]) {
    const latitude: number[] = [];
    const longitude: number[] = [];
    for (let step = -20; step <= 20; step += 1) {
      latitude.push(origin.longitude + step, origin.latitude + offset, 2000);
      longitude.push(origin.longitude + offset, origin.latitude + step, 2000);
    }
    viewer.entities.add({
      polyline: {
        positions: Cartesian3.fromDegreesArrayHeights(latitude),
        width: offset === 0 ? 3 : 2,
        material: gridColor,
        arcType: ArcType.GEODESIC,
      },
    });
    viewer.entities.add({
      polyline: {
        positions: Cartesian3.fromDegreesArrayHeights(longitude),
        width: offset === 0 ? 3 : 2,
        material: gridColor,
        arcType: ArcType.GEODESIC,
      },
    });
  }

  // `sceneToEcefMatrix` is the contract; using Cesium's fromDegrees here would
  // produce the same point today and a subtly different one if the origin is
  // ever redefined. The shared conversion is the reason this layer is thin.
  const originEcef = localToEcef(origin, [0, 0, 0]);
  if (Cartesian3.distance(site, new Cartesian3(...originEcef)) > 1e-3) {
    throw new Error('Cesium and the twin disagree about the site origin.');
  }

  const distance = (): number => Cartesian3.distance(viewer.camera.positionWC, site);
  const layer: MacroLayer = {
    setVisible(visible) {
      host.hidden = !visible;
      viewer.useDefaultRenderLoop = visible;
      if (visible) viewer.resize();
    },
    cameraPose() {
      const position = viewer.camera.positionWC;
      // Prefer the point under the reticle; a sky-facing camera has no hit, so
      // fall back to a point along the view direction at the site's distance.
      const ray = viewer.camera.getPickRay(
        new Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2),
      );
      const picked = ray ? viewer.scene.globe.pick(ray, viewer.scene) : undefined;
      const target = picked ?? Cartesian3.add(
        position,
        Cartesian3.multiplyByScalar(viewer.camera.directionWC, distance(), new Cartesian3()),
        new Cartesian3(),
      );
      return {
        position: [position.x, position.y, position.z],
        target: [target.x, target.y, target.z],
      };
    },
    distanceToSite: distance,
    debugState() {
      const position = viewer.camera.positionWC;
      const direction = viewer.camera.directionWC;
      return {
        position: [position.x, position.y, position.z],
        direction: [direction.x, direction.y, direction.z],
        distance: distance(),
        entities: viewer.entities.values.length,
        polylines: viewer.entities.values.filter((entity) => entity.polyline).length,
      };
    },
    focusSite() {
      // `lookAt` centers the site and keeps it centered as the globe resizes;
      // a raw `setView` destination points at the frame centre instead, which
      // put the marker against the edge of the stage.
      // The schematic locator needs a continental range: at a few kilometres
      // the 5° graticule collapses into a single line and the site marker has
      // no geographic context. Optional Tianditu imagery follows the same rule.
      const range = Math.max(radius * 100_000, 1_000_000);
      viewer.camera.lookAt(
        site,
        new HeadingPitchRange(
          CesiumMath.toRadians(origin.heading ?? 0),
          CesiumMath.toRadians(-45),
          range,
        ),
      );
      viewer.camera.lookAtTransform(Matrix4.IDENTITY);
    },
    setDistance(metres) {
      const direction = viewer.camera.directionWC;
      const position = Cartesian3.add(
        site,
        Cartesian3.multiplyByScalar(direction, -metres, new Cartesian3()),
        new Cartesian3(),
      );
      viewer.camera.setView({
        destination: position,
        orientation: { direction: viewer.camera.directionWC, up: viewer.camera.upWC },
      });
      layer.onCameraChange?.(distance());
    },
    zoom(factor) {
      layer.setDistance(Math.max(1, distance() * factor));
    },
    destroy() {
      viewer.destroy();
    },
  };

  viewer.camera.changed.addEventListener(() => layer.onCameraChange?.(distance()));
  layer.focusSite();
  layer.setVisible(false);
  return layer;
}
