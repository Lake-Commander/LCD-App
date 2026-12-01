import { Skia } from '@shopify/react-native-skia';
import { createSkiaMask } from '../src/utils/maskRenderer';

describe('createSkiaMask', () => {
  it('creates an alpha mask with the supplied dimensions', () => {
    const image = {};
    const data = {};
    jest.mocked(Skia.Data.fromBase64).mockReturnValue(data as never);
    jest.mocked(Skia.Image.MakeImage).mockReturnValue(image as never);

    expect(createSkiaMask('AAAAAA==', 2, 2)).toBe(image);
    expect(Skia.Data.fromBase64).toHaveBeenCalledWith('AAAAAA==');
    expect(Skia.Image.MakeImage).toHaveBeenCalledWith(
      expect.objectContaining({
        width: 2,
        height: 2,
        colorType: 'alpha8',
        alphaType: 'unpremul',
      }),
      data,
      2,
    );
  });

  it('rejects mask data that does not match the dimensions', () => {
    expect(() => createSkiaMask('AA==', 2, 2)).toThrow('Invalid mask data length');
  });
});
