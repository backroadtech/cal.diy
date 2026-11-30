import sharp from "sharp";

const MAX_INPUT_BYTES = 5 * 1024 * 1024;
const MAX_INPUT_PIXELS = 16_000_000;
const MAX_OUTPUT_DIMENSION = 2048;

export function isBase64Image(value: string): boolean {
  return /^data:image\/(png|jpe?g);base64,/i.test(value);
}

export async function resizeBase64Image(
  base64OrUrl: string,
  opts?: {
    maxSize?: number;
  }
) {
  if (!/^data:/i.test(base64OrUrl)) {
    return base64OrUrl;
  }

  const prefix = /^data:image\/(png|jpe?g);base64,/i.exec(base64OrUrl);

  if (!prefix) {
    throw new Error("Unsupported image format");
  }

  const maxSize = opts?.maxSize ?? 384;

  if (
    !Number.isInteger(maxSize) ||
    maxSize < 1 ||
    maxSize > MAX_OUTPUT_DIMENSION
  ) {
    throw new Error("Invalid image resize dimensions");
  }

  const encoded = base64OrUrl.slice(prefix[0].length);

  if (encoded.length > Math.ceil(MAX_INPUT_BYTES / 3) * 4) {
    throw new Error("Image exceeds input size limit");
  }

  if (
    !encoded.length ||
    encoded.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
  ) {
    throw new Error("Invalid base64 image");
  }

  const buffer = Buffer.from(encoded, "base64");

  if (
    !buffer.length ||
    buffer.length > MAX_INPUT_BYTES ||
    buffer.toString("base64") !== encoded
  ) {
    throw new Error("Invalid image data or size");
  }

  const format = prefix[1].toLowerCase() === "png" ? "png" : "jpeg";

  const image = sharp(buffer, {
    limitInputPixels: MAX_INPUT_PIXELS,
    failOn: "warning",
    animated: false,
  });

  const metadata = await image.metadata();

  if (
    metadata.format !== format ||
    !metadata.width ||
    !metadata.height ||
    metadata.width * metadata.height > MAX_INPUT_PIXELS ||
    (metadata.pages ?? 1) > 1
  ) {
    throw new Error("Invalid or unsupported image content");
  }

  const resized = image
    .rotate()
    .resize({
      width: maxSize,
      height: maxSize,
      fit: "inside",
      withoutEnlargement: true,
    })
    .timeout({ seconds: 10 });

  const output =
    format === "png"
      ? await resized.png().toBuffer()
      : await resized.jpeg({ quality: 85 }).toBuffer();

  return `data:image/${format};base64,${output.toString("base64")}`;
}
