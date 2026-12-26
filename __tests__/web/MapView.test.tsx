/**
 * @jest-environment jsdom
 */
import * as React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import mapboxgl from 'mapbox-gl';

import StyleImport from '../../src/web/components/StyleImport';
import MapView from '../../src/web/components/MapView';

jest.mock('mapbox-gl', () => ({
  __esModule: true,
  default: {
    Map: jest.fn().mockImplementation(() => ({
      on: jest.fn(),
      setConfigProperty: jest.fn(),
      getCenter: () => ({ lng: 25, lat: 58 }),
      getZoom: () => 8,
      getBearing: () => 0,
      getPitch: () => 0,
      getMinZoom: () => 0,
      getMaxZoom: () => 22,
      setPadding: jest.fn(),
      getPadding: () => ({ top: 0, bottom: 40, left: 0, right: 0 }),
      off: jest.fn(),
      remove: jest.fn(),
      setStyle: jest.fn(),
      setProjection: jest.fn(),
      getScaleFactor: jest.fn(() => 1),
      setScaleFactor: jest.fn(),
    })),
  },
}));

const MockMap = mapboxgl.Map as unknown as jest.Mock;

function renderMapView(props: React.ComponentProps<typeof MapView>) {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<MapView {...props} />, {
      createNodeMock: () => ({}),
    });
  });
  return renderer;
}

describe('web MapView', () => {
  beforeEach(() => {
    MockMap.mockClear();
  });

  test('creates the map with the projection prop', () => {
    renderMapView({ projection: 'globe' });

    expect(MockMap).toHaveBeenCalledWith(
      expect.objectContaining({ projection: 'globe' }),
    );
  });

  test('applies projection changes with setProjection', () => {
    const renderer = renderMapView({ projection: 'globe' });
    const map = MockMap.mock.results[0]!.value;

    act(() => {
      renderer.update(<MapView projection="mercator" />);
    });
    expect(map.setProjection).toHaveBeenCalledWith('mercator');

    act(() => {
      renderer.update(<MapView />);
    });
    expect(map.setProjection).toHaveBeenLastCalledWith(null);
    expect(map.setStyle).not.toHaveBeenCalled();
  });

  test('reapplies the style config after WebGL recovery', () => {
    jest.useFakeTimers();
    const renderer = renderMapView({
      recoverOnContextLost: true,
      children: (
        <StyleImport id="basemap" existing config={{ lightPreset: 'night' }} />
      ),
    });
    const fire = (index: number, event: string) => {
      const map = MockMap.mock.results[index]!.value;
      act(() => {
        map.on.mock.calls.find(([name]: [string]) => name === event)[1]();
      });
    };
    try {
      fire(0, 'style.load');
      expect(
        MockMap.mock.results[0]!.value.setConfigProperty,
      ).toHaveBeenCalledTimes(1);
      fire(0, 'webglcontextlost');
      act(() => {
        jest.advanceTimersByTime(MapView.RECOVERY_GRACE_MS);
      });
      fire(1, 'style.load');
      expect(MockMap.mock.results[1]!.value.setPadding).toHaveBeenCalledWith(
        MockMap.mock.results[0]!.value.getPadding(),
      );
      expect(
        MockMap.mock.results[1]!.value.setConfigProperty,
      ).toHaveBeenCalledWith('basemap', 'lightPreset', 'night');
    } finally {
      act(() => renderer.unmount());
      jest.useRealTimers();
    }
  });

  test('injects the mapbox-gl CSS once across maps and remounts', () => {
    const first = renderMapView({});
    renderMapView({});
    act(() => {
      first.unmount();
    });
    renderMapView({});

    expect(
      document.querySelectorAll('style#rnmapbox-mapbox-gl-css'),
    ).toHaveLength(1);
  });
});
