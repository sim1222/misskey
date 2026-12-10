# Image fixtures

Fixed image inputs for the regression gates. The bytes are committed instead of
being generated at run time, so that an update of an image library cannot change
an input together with the output that is checked against it.

`scripts/test/image-facts.test.mjs` pins the SHA-256 and the container facts
(`../../image-facts.mjs`) of every file below. Do not regenerate the files: an
encoder of another version writes other bytes, and the write matrix records the
SHA-256 of the uploaded originals as `/files` serves them. To add an input, add the file, a
row here and its facts to that test.

## Files

```
726666efe438651949f80bdf1d5050865880fcff53b9a5073c835b37a8ce37cf  quadrants.png              (162 bytes)
9a692ae85815facc28d1635bd4c888b2a359bc71663f9711677e01f93a9cc570  quadrants-orient6-gps.jpg  (391 bytes)
0820551dd8e47b1819ef068561c7e025740b532a134335e2dc9994e53da9c858  exif-chunk.png             (200 bytes)
8f1e174d9f75934a96bb1e756c3d156eee980d2a3d8ea0ffa5f5ac2e89b85ea9  wide-2049.png              (347 bytes)
1950026e2118da6a0a7aeb6be1e76ea704b08fccd910600fe6523efeddff2810  static.webp                (66 bytes)
```

- `quadrants.png`: 64x64 RGB PNG without alpha. The quadrants are red (top
  left), green (top right), blue (bottom left) and yellow (bottom right).
  Chunks: `IHDR`, `pHYs`, `IDAT`, `IEND`. It is the reference without metadata
  for the files with the same pixels.
- `quadrants-orient6-gps.jpg`: the same pixels as a baseline JPEG (quality 92,
  no JFIF `APP0`), with an `APP1` Exif segment inserted right after `SOI`. The
  Exif data is a little-endian TIFF whose IFD0 holds Orientation = 6 and a GPS
  IFD pointer; the GPS IFD holds only GPSVersionID 2.3.0.0. The pixels are
  stored unrotated, so a viewer that applies the orientation turns them by 90
  degrees clockwise.
- `exif-chunk.png`: `quadrants.png` with an `eXIf` chunk placed before `IDAT`
  (between `pHYs` and `IDAT`, where libpng reads it before image data).
  The chunk holds a little-endian TIFF whose IFD0 holds only Orientation = 1
  (no GPS).
- `wide-2049.png`: a 2049x32 RGB PNG filled with rgb(64, 128, 192), one pixel
  wider than the 2048 pixels that the web-public derivative is limited to.
- `static.webp`: the pixels of `quadrants.png` as a lossless, single-frame WebP
  in the simple format (one `VP8L` chunk, no `VP8X`, no metadata).

## How they were made

Generated once inside `scripts/maintenance-env` with the backend's `sharp`,
from raw RGB pixels: PNG with `compressionLevel: 9`, JPEG with `quality: 92`
and WebP with `lossless: true`. The Exif payloads were written byte by byte and
inserted into the encoded files afterwards (the JPEG segment by hand, the PNG
chunk with `withChunk`).
