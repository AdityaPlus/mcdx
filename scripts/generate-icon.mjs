import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const size = 256;
const maskStride = Math.ceil(size / 32) * 4;
const pixelBytes = size * size * 4;
const maskBytes = maskStride * size;
const dibBytes = 40 + pixelBytes + maskBytes;
const icoBytes = 6 + 16 + dibBytes;
const buffer = Buffer.alloc(icoBytes);

let offset = 0;
buffer.writeUInt16LE(0, offset);
offset += 2;
buffer.writeUInt16LE(1, offset);
offset += 2;
buffer.writeUInt16LE(1, offset);
offset += 2;

buffer.writeUInt8(0, offset);
offset += 1;
buffer.writeUInt8(0, offset);
offset += 1;
buffer.writeUInt8(0, offset);
offset += 1;
buffer.writeUInt8(0, offset);
offset += 1;
buffer.writeUInt16LE(1, offset);
offset += 2;
buffer.writeUInt16LE(32, offset);
offset += 2;
buffer.writeUInt32LE(dibBytes, offset);
offset += 4;
buffer.writeUInt32LE(22, offset);
offset += 4;

buffer.writeUInt32LE(40, offset);
offset += 4;
buffer.writeInt32LE(size, offset);
offset += 4;
buffer.writeInt32LE(size * 2, offset);
offset += 4;
buffer.writeUInt16LE(1, offset);
offset += 2;
buffer.writeUInt16LE(32, offset);
offset += 2;
buffer.writeUInt32LE(0, offset);
offset += 4;
buffer.writeUInt32LE(pixelBytes, offset);
offset += 4;
buffer.writeInt32LE(0, offset);
offset += 4;
buffer.writeInt32LE(0, offset);
offset += 4;
buffer.writeUInt32LE(0, offset);
offset += 4;
buffer.writeUInt32LE(0, offset);
offset += 4;

for (let y = size - 1; y >= 0; y -= 1) {
  for (let x = 0; x < size; x += 1) {
    const normalizedX = (x / (size - 1)) * 2 - 1;
    const normalizedY = (y / (size - 1)) * 2 - 1;
    const radius = Math.sqrt(normalizedX * normalizedX + normalizedY * normalizedY);
    const inside = radius <= 0.93;
    const ring = Math.abs(radius - 0.58) < 0.045 || Math.abs(radius - 0.36) < 0.035;
    const cross = Math.abs(normalizedX) < 0.045 || Math.abs(normalizedY) < 0.045;
    const diagonal = Math.abs(normalizedX - normalizedY) < 0.035 || Math.abs(normalizedX + normalizedY) < 0.035;
    const glow = Math.max(0, 1 - radius);

    let r = 14 + Math.round(glow * 28);
    let g = 16 + Math.round(glow * 24);
    let b = 18 + Math.round(glow * 22);
    let a = inside ? 255 : 0;

    if (inside && (ring || (radius < 0.5 && (cross || diagonal)))) {
      r = 242;
      g = 215;
      b = 166;
    }

    if (inside && radius > 0.86) {
      r = 84;
      g = 78;
      b = 67;
    }

    buffer.writeUInt8(b, offset);
    buffer.writeUInt8(g, offset + 1);
    buffer.writeUInt8(r, offset + 2);
    buffer.writeUInt8(a, offset + 3);
    offset += 4;
  }
}

offset += maskBytes;

const iconPath = path.resolve("apps/desktop/build/icon.ico");
await mkdir(path.dirname(iconPath), { recursive: true });
await writeFile(iconPath, buffer);
console.log(`Generated ${iconPath}`);
