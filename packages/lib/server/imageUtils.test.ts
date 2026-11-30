import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";

import { detectContentType, resizeImage } from "./imageUtils";

function createImage() {
  return sharp({
    create: {
      width: 32,
      height: 32,
      channels: 3,
      background: "#ffffff",
    },
  });
}

describe("imageUtils Sharp compatibility", () => {
  it("detects JPEG images", async () => {
    const buffer = await createImage().jpeg().toBuffer();
    expect(await detectContentType(buffer)).toBe("image/jpeg");
  });

  it("detects PNG images", async () => {
    const buffer = await createImage().png().toBuffer();
    expect(await detectContentType(buffer)).toBe("image/png");
  });

  it("detects WebP images", async () => {
    const buffer = await createImage().webp().toBuffer();
    expect(await detectContentType(buffer)).toBe("image/webp");
  });

  it("detects AVIF images", async () => {
    const buffer = await createImage().avif().toBuffer();
    expect(await detectContentType(buffer)).toBe("image/avif");
  });

  it("recognizes AV1-compressed HEIF metadata", async () => {
    const metadata = vi
      .spyOn(sharp.prototype, "metadata")
      .mockResolvedValueOnce({
        format: "heif",
        compression: "av1",
      } as Awaited<ReturnType<sharp.Sharp["metadata"]>>);

    try {
      expect(await detectContentType(Buffer.from("fallback"))).toBe(
        "image/avif"
      );
    } finally {
      metadata.mockRestore();
    }
  });

  it("rejects non-AV1 HEIF metadata", async () => {
    const metadata = vi
      .spyOn(sharp.prototype, "metadata")
      .mockResolvedValueOnce({
        format: "heif",
        compression: "hevc",
      } as Awaited<ReturnType<sharp.Sharp["metadata"]>>);

    try {
      expect(await detectContentType(Buffer.from("fallback"))).toBeNull();
    } finally {
      metadata.mockRestore();
    }
  });

  it("rejects unsupported TIFF images", async () => {
    const buffer = await createImage().tiff().toBuffer();
    expect(await detectContentType(buffer)).toBeNull();
  });

  it("rejects invalid image data", async () => {
    expect(
      await detectContentType(Buffer.from("not an image"))
    ).toBeNull();
  });

  it("preserves AVIF during resizing", async () => {
    const buffer = await createImage().avif().toBuffer();

    const result = await resizeImage({
      buffer,
      width: 16,
      contentType: "image/avif",
    });

    const metadata = await sharp(result.buffer).metadata();

    expect(result.contentType).toBe("image/avif");
    expect(metadata.format).toBe("heif");
    expect(metadata.compression).toBe("av1");
    expect(metadata.width).toBe(16);
  });
});
