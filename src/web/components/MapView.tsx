import React, { type ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import mapboxgl from 'mapbox-gl';

import { MarkerManager } from '../MarkerManager';
import MapContext from '../MapContext';
import { injectMapboxGLStyles } from '../injectMapboxGLStyles';
import { warnUnimplemented } from '../UnimplementedComponent';
import type {
  MapState,
  RegionPayload,
  ScreenPointPayload,
} from '../../components/MapView';
import type { FilterExpression } from '../../utils/MapboxStyles';
import { type Position } from '../../types/Position';

const defaultStyleURL = 'mapbox://styles/mapbox/streets-v11';

type PressFeature = GeoJSON.Feature<GeoJSON.Point, ScreenPointPayload>;
type RegionFeature = GeoJSON.Feature<GeoJSON.Point, RegionPayload>;

type Props = {
  style?: StyleProp<ViewStyle>;
  recoverOnContextLost?: boolean;
  styleURL?: string;
  styleJSON?: string;
  symbolScaleBehavior?: 'system' | { fixed: number };
  styleGlyphURL?: string;
  projection?: 'mercator' | 'globe';
  children?: ReactNode;
  onPress?: (feature: PressFeature) => void;
  onLongPress?: (feature: PressFeature) => void;
  onCameraChanged?: (state: MapState) => void;
  onMapIdle?: (state: MapState) => void;
  onRegionWillChange?: (feature: RegionFeature) => void;
  onRegionIsChanging?: (feature: RegionFeature) => void;
  onRegionDidChange?: (feature: RegionFeature) => void;
  onWillStartLoadingMap?: () => void;
  onDidFinishLoadingMap?: () => void;
  onDidFailLoadingMap?: () => void;
  onMapLoadingError?: () => void;
  onDidFinishLoadingStyle?: () => void;
  onDidFinishRenderingFrame?: () => void;
  onDidFinishRenderingFrameFully?: () => void;
  onDidFinishRenderingMapFully?: () => void;
};

type BBox = [number, number, number, number];

const reloadWholeStyle = { diff: false } as Parameters<
  mapboxgl.Map['setStyle']
>[1];

function parseStyleJSON(json: string) {
  return JSON.parse(json) as mapboxgl.StyleSpecification;
}

function styleFromProps({ styleURL, styleJSON }: Props) {
  if (styleURL) {
    // Native accepts a style JSON string in styleURL as well
    return styleURL.trimStart().startsWith('{')
      ? parseStyleJSON(styleURL)
      : styleURL;
  }
  if (styleJSON) {
    return parseStyleJSON(styleJSON);
  }
  return defaultStyleURL;
}

function symbolScaleFactor({ symbolScaleBehavior }: Props) {
  if (symbolScaleBehavior === 'system') {
    warnUnimplemented("MapView symbolScaleBehavior 'system'");
    return 1;
  }
  return symbolScaleBehavior?.fixed ?? 1;
}

function toPosition(lngLat: mapboxgl.LngLat): Position {
  return [lngLat.lng, lngLat.lat];
}

function visibleBounds(map: mapboxgl.Map): [Position, Position] {
  const bounds = map.getBounds();
  if (!bounds) {
    return [
      [0, 0],
      [0, 0],
    ];
  }
  return [toPosition(bounds.getNorthEast()), toPosition(bounds.getSouthWest())];
}

function mapState(map: mapboxgl.Map, isGestureActive: boolean): MapState {
  const [ne, sw] = visibleBounds(map);
  return {
    properties: {
      center: toPosition(map.getCenter()),
      bounds: { ne, sw },
      zoom: map.getZoom(),
      heading: map.getBearing(),
      pitch: map.getPitch(),
    },
    gestures: { isGestureActive },
    timestamp: Date.now(),
  };
}

function regionFeature(
  map: mapboxgl.Map,
  isUserInteraction: boolean,
): RegionFeature {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: toPosition(map.getCenter()) },
    properties: {
      zoomLevel: map.getZoom(),
      heading: map.getBearing(),
      pitch: map.getPitch(),
      animated: !isUserInteraction,
      isUserInteraction,
      visibleBounds: visibleBounds(map),
    },
  };
}

function pressFeature(event: mapboxgl.MapMouseEvent): PressFeature {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: toPosition(event.lngLat) },
    properties: { screenPointX: event.point.x, screenPointY: event.point.y },
  };
}

function nonEmptyFilter(filter: FilterExpression | [] | undefined) {
  return Array.isArray(filter) && filter.length > 0
    ? (filter as mapboxgl.FilterSpecification)
    : undefined;
}

function featureCollection(
  features: GeoJSON.Feature[],
): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: features.map((feature) =>
      'toJSON' in feature && typeof feature.toJSON === 'function'
        ? feature.toJSON()
        : feature,
    ),
  };
}

interface LayerColorState {
  layerId: string;
  property: string;
  originalValue: any;
}

type MapViewState = {
  map?: mapboxgl.Map;
  markerManager?: MarkerManager;
  styleGeneration: number;
};

type RecoveryOptions = Partial<mapboxgl.MapOptions> & {
  padding: mapboxgl.PaddingOptions;
};

class MapView extends React.Component<Props, MapViewState> {
  state: MapViewState = { styleGeneration: 0 };
  // Children cache images and style properties across map replacements.
  private styleGeneration = 0;
  mapContainer: HTMLElement | null = null;
  map: mapboxgl.Map | null = null;

  originalLandColors: LayerColorState[] = [];
  // The land tint the map should currently show; null means the style's own
  // colors. Applied idempotently, so deferred/repeated applies are harmless.
  _desiredLandColor: string | null = null;
  // Bound visibility handler for cleanup
  _onVisibilityChange: (() => void) | null = null;
  // WebGL context-loss recovery state
  _contextLost = false;
  _graceTimer: number | null = null;
  _retryTimer: number | null = null;
  _recreateAttempts = 0;
  _pendingRecreateOpts: RecoveryOptions | null = null;

  // Give the browser a chance to fire webglcontextrestored (mapbox-gl fully
  // self-heals on it) before recreating the map ourselves.
  static RECOVERY_GRACE_MS = 1500;
  // In-place recreation attempts before falling back to a full page reload.
  static RECOVERY_MAX_ATTEMPTS = 3;
  // Backoff between failed creation attempts: 1s, 2s, 4s.
  static RECOVERY_BACKOFF_MS = 1000;

  componentDidMount() {
    if (!this.mapContainer) {
      console.error('MapView - mapContainer is null');
      return;
    }

    if (this.props.recoverOnContextLost) {
      // Registered once for the component lifetime, not per map instance,
      // so recreation never stacks duplicate listeners.
      this._onVisibilityChange = this._handleVisibilityChange;
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }

    injectMapboxGLStyles();
    this._tryCreateMap();
  }

  _createMap = (cameraOpts?: RecoveryOptions) => {
    if (!this.mapContainer) {
      throw new Error('MapView - mapContainer is null');
    }

    const { padding, ...camera } = cameraOpts ?? {};
    const map = new mapboxgl.Map({
      container: this.mapContainer,
      style: styleFromProps(this.props),
      scaleFactor: symbolScaleFactor(this.props),
      maxPitch: 60,
      ...camera,
      projection: this.props.projection,
    });

    if (padding) map.setPadding(padding);
    if (map.touchZoomRotate) {
      map.touchZoomRotate._tapDragZoom._enabled = false;
    }
    if (this.props.recoverOnContextLost) {
      map.on('webglcontextlost', () => {
        console.log('MapView: webgl context lost, waiting for restore.');
        this._contextLost = true;
        this._scheduleRecovery();
      });
      map.on('webglcontextrestored', () => {
        // mapbox-gl recreated its painter and repaints on its own; stand down.
        this._contextLost = false;
        this._clearTimers();
        this._recreateAttempts = 0;
      });
    }

    this.map = map;
    this.setState({
      map,
      markerManager: new MarkerManager(map),
      styleGeneration: 0,
    });
    map.on('style.load', () => {
      this.originalLandColors = [];
      this._applyDesiredLandColor();
      this.applyStyleGlyphURL(map);
      this.styleGeneration += 1;
      this.setState({ styleGeneration: this.styleGeneration });
      this.props.onDidFinishLoadingStyle?.();
    });
    this.addEventListeners(map);
    this.props.onWillStartLoadingMap?.();
  };

  addEventListeners(map: mapboxgl.Map) {
    const isUserInteraction = (event: { originalEvent?: unknown }) =>
      event.originalEvent !== undefined;
    map.on('click', (event) => {
      if (event.originalEvent.target === map.getCanvas()) {
        this.props.onPress?.(pressFeature(event));
      }
    });
    map.on('contextmenu', (event) =>
      this.props.onLongPress?.(pressFeature(event)),
    );
    map.on('movestart', (event) =>
      this.props.onRegionWillChange?.(
        regionFeature(map, isUserInteraction(event)),
      ),
    );
    map.on('move', (event) => {
      this.props.onRegionIsChanging?.(
        regionFeature(map, isUserInteraction(event)),
      );
      this.props.onCameraChanged?.(mapState(map, isUserInteraction(event)));
    });
    map.on('moveend', (event) =>
      this.props.onRegionDidChange?.(
        regionFeature(map, isUserInteraction(event)),
      ),
    );
    map.on('idle', () => {
      this.props.onMapIdle?.(mapState(map, false));
      this.props.onDidFinishRenderingFrameFully?.();
      this.props.onDidFinishRenderingMapFully?.();
    });
    map.on('load', () => this.props.onDidFinishLoadingMap?.());
    map.on('error', () => {
      this.props.onDidFailLoadingMap?.();
      this.props.onMapLoadingError?.();
    });
    map.on('render', () => this.props.onDidFinishRenderingFrame?.());
  }

  applyStyleGlyphURL(map: mapboxgl.Map) {
    if (this.props.styleGlyphURL) {
      map.setGlyphsUrl(this.props.styleGlyphURL);
    }
  }

  componentDidUpdate(prevProps: Props) {
    if (!this.map) {
      return;
    }
    if (
      prevProps.styleURL !== this.props.styleURL ||
      prevProps.styleJSON !== this.props.styleJSON
    ) {
      this.map.setStyle(styleFromProps(this.props), reloadWholeStyle);
    } else if (
      prevProps.styleGlyphURL !== this.props.styleGlyphURL &&
      this.state.styleGeneration > 0
    ) {
      this.applyStyleGlyphURL(this.map);
    }
    const scaleFactor = symbolScaleFactor(this.props);
    if (this.map.getScaleFactor() !== scaleFactor) {
      this.map.setScaleFactor(scaleFactor);
    }
    if (prevProps.projection !== this.props.projection) {
      this.map.setProjection(this.props.projection ?? null);
    }
  }

  async getPointInView(coordinate: Position): Promise<Position> {
    const point = this.requireMap().project(coordinate as [number, number]);
    return [point.x, point.y];
  }

  async getCoordinateFromView(point: Position): Promise<Position> {
    return toPosition(this.requireMap().unproject(point as [number, number]));
  }

  async getVisibleBounds(): Promise<[Position, Position]> {
    return visibleBounds(this.requireMap());
  }

  async getZoom(): Promise<number> {
    return this.requireMap().getZoom();
  }

  async getCenter(): Promise<Position> {
    return toPosition(this.requireMap().getCenter());
  }

  async queryRenderedFeaturesAtPoint(
    point: Position,
    filter: FilterExpression | [] = [],
    layerIDs: string[] = [],
  ): Promise<GeoJSON.FeatureCollection> {
    return featureCollection(
      this.requireMap().queryRenderedFeatures(point as [number, number], {
        filter: nonEmptyFilter(filter),
        layers: layerIDs.length > 0 ? layerIDs : undefined,
      }),
    );
  }

  async queryRenderedFeaturesInRect(
    bbox: BBox | [],
    filter: FilterExpression | [] = [],
    layerIDs: string[] | null = null,
  ): Promise<GeoJSON.FeatureCollection> {
    const options = {
      filter: nonEmptyFilter(filter),
      layers: layerIDs && layerIDs.length > 0 ? layerIDs : undefined,
    };
    const map = this.requireMap();
    if (bbox.length === 0) {
      return featureCollection(map.queryRenderedFeatures(options));
    }
    const [top, left, bottom, right] = bbox;
    return featureCollection(
      map.queryRenderedFeatures(
        [
          [left, top],
          [right, bottom],
        ],
        options,
      ),
    );
  }

  async querySourceFeatures(
    sourceId: string,
    filter: FilterExpression | [] = [],
    sourceLayerIDs: string[] = [],
  ): Promise<GeoJSON.FeatureCollection> {
    const map = this.requireMap();
    const sourceLayers =
      sourceLayerIDs.length > 0 ? sourceLayerIDs : [undefined];
    return featureCollection(
      sourceLayers.flatMap((sourceLayer) =>
        map.querySourceFeatures(sourceId, {
          sourceLayer,
          filter: nonEmptyFilter(filter),
        }),
      ),
    );
  }

  async queryTerrainElevation(coordinate: Position): Promise<number> {
    const elevation = this.requireMap().queryTerrainElevation(
      coordinate as [number, number],
    );
    if (elevation === null || elevation === undefined) {
      throw new Error('@rnmapbox/maps: no terrain elevation at coordinate');
    }
    return elevation;
  }

  setSourceVisibility(
    visible: boolean,
    sourceId: string,
    sourceLayerId: string | null = null,
  ) {
    const map = this.requireMap();
    for (const layer of map.getStyle()?.layers ?? []) {
      const isLayerOfSource =
        'source' in layer &&
        layer.source === sourceId &&
        (sourceLayerId === null || layer['source-layer'] === sourceLayerId);
      if (isLayerOfSource) {
        map.setLayoutProperty(
          layer.id,
          'visibility',
          visible ? 'visible' : 'none',
        );
      }
    }
  }

  async setFeatureState(
    featureId: string,
    state: { [key: string]: unknown },
    sourceId: string,
    sourceLayerId: string | null = null,
  ): Promise<void> {
    this.requireMap().setFeatureState(
      {
        id: featureId,
        source: sourceId,
        sourceLayer: sourceLayerId ?? undefined,
      },
      state,
    );
  }

  async getFeatureState(
    featureId: string,
    sourceId: string,
    sourceLayerId: string | null = null,
  ): Promise<Readonly<Record<string, unknown>>> {
    return (
      this.requireMap().getFeatureState({
        id: featureId,
        source: sourceId,
        sourceLayer: sourceLayerId ?? undefined,
      }) ?? {}
    );
  }

  async removeFeatureState(
    featureId: string,
    stateKey: string | null,
    sourceId: string,
    sourceLayerId: string | null = null,
  ): Promise<void> {
    this.requireMap().removeFeatureState(
      {
        id: featureId,
        source: sourceId,
        sourceLayer: sourceLayerId ?? undefined,
      },
      stateKey ?? undefined,
    );
  }

  async takeSnap(_writeToDisk = false): Promise<string> {
    const map = this.requireMap();
    return new Promise((resolve) => {
      map.once('render', () => resolve(map.getCanvas().toDataURL()));
      map.triggerRepaint();
    });
  }

  requireMap(): mapboxgl.Map {
    if (!this.map) {
      throw new Error('@rnmapbox/maps: MapView is not mounted');
    }
    return this.map;
  }

  _isContextLost(): boolean {
    if (!this.map) return false;
    const canvas = this.map.getCanvas();
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    return !gl || gl.isContextLost();
  }

  _scheduleRecovery = () => {
    if (this._graceTimer != null) return;
    this._graceTimer = window.setTimeout(() => {
      this._graceTimer = null;
      this._recoverIfNeeded();
    }, MapView.RECOVERY_GRACE_MS);
  };

  _recoverIfNeeded = () => {
    if (this._pendingRecreateOpts) {
      this._tryCreateMap();
      return;
    }
    if (!this.map) return;
    if (!this._contextLost && !this._isContextLost()) return;
    if (document.visibilityState !== 'visible') return;

    console.log('MapView: webgl context not restored, recreating map.');
    // The CPU-side camera transform is still valid on a lost context.
    const center = this.map.getCenter();
    this._pendingRecreateOpts = {
      center: [center.lng, center.lat],
      zoom: this.map.getZoom(),
      bearing: this.map.getBearing(),
      pitch: this.map.getPitch(),
      padding: this.map.getPadding(),
      minZoom: this.map.getMinZoom(),
      maxZoom: this.map.getMaxZoom(),
    };
    this.state.markerManager?.destroy();
    try {
      this.map.remove();
    } catch {}
    this.map = null;
    // Captured from the dead style; recaptured fresh after recreation.
    this.originalLandColors = [];
    this._tryCreateMap();
  };

  _tryCreateMap = () => {
    // Browsers may refuse to create a WebGL context for a hidden tab; the
    // visibilitychange handler re-enters once the tab is visible again.
    if (document.visibilityState !== 'visible' && this._pendingRecreateOpts)
      return;
    this._clearTimers();
    try {
      this._createMap(this._pendingRecreateOpts ?? undefined);
      this._pendingRecreateOpts = null;
      this._contextLost = false;
      this._recreateAttempts = 0;
    } catch (e) {
      if (!this.props.recoverOnContextLost) throw e;
      console.warn('MapView: map creation failed, will retry.', e);
      this._recreateAttempts += 1;
      if (this._recreateAttempts >= MapView.RECOVERY_MAX_ATTEMPTS) {
        window.location.reload();
        return;
      }
      const delay =
        MapView.RECOVERY_BACKOFF_MS * 2 ** (this._recreateAttempts - 1);
      this._retryTimer = window.setTimeout(() => {
        this._retryTimer = null;
        this._tryCreateMap();
      }, delay);
    }
  };

  _handleVisibilityChange = () => {
    if (document.visibilityState !== 'visible') return;
    if (this._pendingRecreateOpts || !this.map) {
      this._tryCreateMap();
      return;
    }
    if (this._contextLost || this._isContextLost()) {
      this._scheduleRecovery();
      return;
    }
    // Context alive but tiles may be stale — force repaint
    this.map.resize();
    this.map.triggerRepaint();
  };

  _clearTimers = () => {
    if (this._graceTimer != null) {
      window.clearTimeout(this._graceTimer);
      this._graceTimer = null;
    }
    if (this._retryTimer != null) {
      window.clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
  };

  componentWillUnmount() {
    this._clearTimers();
    this.state.markerManager?.destroy();
    if (this._onVisibilityChange) {
      document.removeEventListener(
        'visibilitychange',
        this._onVisibilityChange,
      );
      this._onVisibilityChange = null;
    }
    if (this.map) {
      try {
        this.map.remove();
      } catch {}
      this.map = null;
    }
  }

  _setStyleURL = (props: { styleURL: string }) => {
    // Not gated on isStyleLoaded(): that flag is false during the initial
    // style load, which would silently drop e.g. a theme toggle; mapbox-gl
    // handles setStyle at any point itself
    if (this.map && props.styleURL) {
      this.map.setStyle(props.styleURL, reloadWholeStyle);
    }
  };

  colorLand = (baseColor: string) => {
    if (!this.map) return;

    const hexToRgb = (hex: string) => {
      hex = hex.replace(/^#/, '');
      const bigint = parseInt(hex, 16);
      const r = (bigint >> 16) & 255;
      const g = (bigint >> 8) & 255;
      const b = bigint & 255;
      return { r, g, b };
    };

    const adjustBrightness = (hex: string, factor: number) => {
      const { r, g, b } = hexToRgb(hex);
      const adjustR = Math.min(255, Math.max(0, Math.round(r * factor)));
      const adjustG = Math.min(255, Math.max(0, Math.round(g * factor)));
      const adjustB = Math.min(255, Math.max(0, Math.round(b * factor)));
      return `#${adjustR.toString(16).padStart(2, '0')}${adjustG.toString(16).padStart(2, '0')}${adjustB.toString(16).padStart(2, '0')}`;
    };

    const layerConfig = {
      land: { factor: 1.0 },
      landcover: { factor: 0.95 },
      'national-park': { factor: 0.9 },
      landuse: { factor: 1.05 },
      hillshade: { factor: 0.85 },
      'land-structure-polygon': { factor: 1.1 },
      'land-structure-line': { factor: 0.75 },
    };

    const landLayerIds = Object.keys(layerConfig);

    const captureOriginalColors = this.originalLandColors.length === 0;

    // Throws "Style is not done loading" mid style-load; callers go through
    // _applyDesiredLandColor, which catches and defers to style.load.
    const styleLayers = this.map.getStyle().layers;

    landLayerIds.forEach((layerId) => {
      if (!this.map) return;
      const layer = styleLayers.find((l) => l.id === layerId);
      if (!layer) return;

      const { factor } = layerConfig[layerId as keyof typeof layerConfig];
      const shadeColor = adjustBrightness(baseColor, factor);

      if (layer.type === 'background') {
        if (captureOriginalColors) {
          const originalValue = this.map.getPaintProperty(
            layerId,
            'background-color',
          );
          this.originalLandColors.push({
            layerId,
            property: 'background-color',
            originalValue,
          });
        }
        this.map.setPaintProperty(layerId, 'background-color', shadeColor);
      } else if (layer.type === 'fill') {
        if (captureOriginalColors) {
          const originalValue = this.map.getPaintProperty(
            layerId,
            'fill-color',
          );
          this.originalLandColors.push({
            layerId,
            property: 'fill-color',
            originalValue,
          });
        }
        this.map.setPaintProperty(layerId, 'fill-color', shadeColor);

        const outlineColor = this.map?.getPaintProperty(
          layerId,
          'fill-outline-color',
        );
        if (outlineColor) {
          if (captureOriginalColors) {
            this.originalLandColors.push({
              layerId,
              property: 'fill-outline-color',
              originalValue: outlineColor,
            });
          }
          this.map.setPaintProperty(
            layerId,
            'fill-outline-color',
            adjustBrightness(shadeColor, 0.8),
          );
        }
      } else if (layer.type === 'line') {
        if (captureOriginalColors) {
          const originalColor = this.map?.getPaintProperty(
            layerId,
            'line-color',
          );
          this.originalLandColors.push({
            layerId,
            property: 'line-color',
            originalValue: originalColor,
          });
        }
        this.map.setPaintProperty(layerId, 'line-color', shadeColor);
      }
    });
  };

  resetLandColors = () => {
    if (!this.map || this.originalLandColors.length === 0) return;

    this.originalLandColors.forEach((item) => {
      if (this.map?.getLayer(item.layerId)) {
        (this.map as any).setPaintProperty(
          item.layerId,
          item.property,
          item.originalValue,
        );
      }
    });
  };

  _applyDesiredLandColor = () => {
    if (!this.map) return;
    try {
      if (this._desiredLandColor != null) {
        this.colorLand(this._desiredLandColor);
      } else if (this.originalLandColors.length > 0) {
        this.resetLandColors();
        this.originalLandColors = [];
      }
    } catch (e) {
      // Expected while the style is mid-load; the style.load handler
      // re-applies the desired state once it's ready.
      if (!(e instanceof Error && e.message.includes('not done loading'))) {
        console.warn('MapView: applying land color failed.', e);
      }
    }
  };

  setLandColor = (color: string) => {
    this._desiredLandColor = color;
    this._applyDesiredLandColor();
  };

  resetLandColor = () => {
    this._desiredLandColor = null;
    this._applyDesiredLandColor();
  };

  setMonochrome = (enabled: boolean) => {
    if (!this.map || !this.mapContainer) return;
    this.applyMonochromeFilter(enabled);
  };

  applyMonochromeFilter(enable: boolean) {
    const mapCanvas = this.mapContainer?.querySelector('.mapboxgl-canvas');
    if (!mapCanvas || !(mapCanvas instanceof HTMLElement)) return;

    if (enable) {
      mapCanvas.style.filter = 'grayscale(1) brightness(1.1) contrast(0.9)';
      mapCanvas.style.transition = 'filter 0.2s ease';
    } else {
      mapCanvas.style.filter = 'none';
    }
  }

  render() {
    const { children, style } = this.props;
    const { map } = this.state;
    return (
      <View style={[{ flex: 1 }, style]}>
        <div
          style={{ position: 'absolute', inset: 0 }}
          ref={(el) => {
            this.mapContainer = el;
          }}
        />
        {map && (
          <MapContext.Provider value={this.state}>
            {children}
          </MapContext.Provider>
        )}
      </View>
    );
  }
}

export default MapView;
