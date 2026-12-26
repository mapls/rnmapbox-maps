import { toGLStyle } from '../../src/web/utils/styleProps';

describe('web layerStyle', () => {
  describe('toGLStyle', () => {
    it('splits line style into layout and paint', () => {
      const { layout, paint } = toGLStyle({
        lineColor: '#FFA500',
        lineWidth: 3.5,
        lineOpacity: 0.9,
        lineCap: 'round',
        lineJoin: 'round',
      });
      expect(layout).toEqual({ 'line-cap': 'round', 'line-join': 'round' });
      expect(paint).toEqual({
        'line-color': '#FFA500',
        'line-width': 3.5,
        'line-opacity': 0.9,
      });
    });

    it('splits symbol style into layout and paint', () => {
      const { layout, paint } = toGLStyle({
        symbolPlacement: 'line',
        symbolSpacing: 60,
        textField: '▸',
        textSize: 12,
        textOffset: [1.5, 0],
        textAllowOverlap: true,
        textColor: '#ffffff',
        textHaloWidth: 1,
      });
      expect(layout).toEqual({
        'symbol-placement': 'line',
        'symbol-spacing': 60,
        'text-field': '▸',
        'text-size': 12,
        'text-offset': [1.5, 0],
        'text-allow-overlap': true,
      });
      expect(paint).toEqual({ 'text-color': '#ffffff', 'text-halo-width': 1 });
    });

    it('splits circle style into layout and paint', () => {
      const { layout, paint } = toGLStyle({
        circleRadius: 6,
        circleColor: '#123456',
        circleSortKey: 2,
      });
      expect(layout).toEqual({ 'circle-sort-key': 2 });
      expect(paint).toEqual({ 'circle-radius': 6, 'circle-color': '#123456' });
    });

    it('classifies transition keys of paint properties as paint', () => {
      const { layout, paint } = toGLStyle({
        lineOpacityTransition: { duration: 300, delay: 0 },
      });
      expect(layout).toEqual({});
      expect(paint).toEqual({
        'line-opacity-transition': { duration: 300, delay: 0 },
      });
    });

    it('warns once and skips unknown keys', () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const { layout, paint } = toGLStyle({
        totallyMadeUpProp: 1,
        lineColor: 'red',
      });
      toGLStyle({ totallyMadeUpProp: 2 });
      expect(layout).toEqual({});
      expect(paint).toEqual({ 'line-color': 'red' });
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('skips undefined values', () => {
      const { layout, paint } = toGLStyle({
        lineColor: undefined,
        lineCap: 'round',
      });
      expect(paint).toEqual({});
      expect(layout).toEqual({ 'line-cap': 'round' });
    });
  });
});
