import { Skia, AlphaType, ColorType } from '@shopify/react-native-skia';

export function createSkiaMask(maskBase64: string, width = 256, height = 256) {
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid mask dimensions: ${width}x${height}`);
  }

  const expectedByteLength = width * height;
  const expectedBase64Length = 4 * Math.ceil(expectedByteLength / 3);
  if (maskBase64.length !== expectedBase64Length) {
    throw new Error(`Invalid mask data length for ${width}x${height} mask`);
  }

  const data = Skia.Data.fromBase64(maskBase64);
  const image = Skia.Image.MakeImage(
    {
      width,
      height,
      alphaType: AlphaType.Unpremul,
      colorType: ColorType.Alpha_8,
    },
    data,
    width
  );
  if (!image) {
    throw new Error('Skia could not create an image from the segmentation mask');
  }
  return image;
}