// 生成桌面外壳的图标：client/desktop/resources/icon.ico（exe 在资源管理器里的图标）和 icon.rgba
// （64×64 的像素数据，窗口标题栏和任务栏用）。图形是主服务控制台那个紫色圆角方块，里面画三个连起来的节点。
// 改了图形后在 client 目录下运行 node build/make-icon.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'resources');
const SUPERSAMPLE = 4;
const TOP_LEFT = [0x8b, 0x7c, 0xf6];
const BOTTOM_RIGHT = [0x65, 0x54, 0xc0];
// 三个节点：左边一个大的，右边上下各一个，用线连起来
const NODES = [[0.34, 0.5, 0.115], [0.7, 0.29, 0.085], [0.7, 0.71, 0.085]];
const LINKS = [[0, 1], [0, 2]];
const LINK_WIDTH = 0.055;
const CORNER = 0.23;

// 圆角方形的有符号距离（坐标在 0 到 1 之间），大于 0 表示在外面
function roundedRect(x, y) {
  const dx = Math.max(Math.abs(x - 0.5) - (0.5 - CORNER), 0);
  const dy = Math.max(Math.abs(y - 0.5) - (0.5 - CORNER), 0);
  return Math.hypot(dx, dy) - CORNER;
}

function segmentDistance(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function inGlyph(x, y) {
  if (NODES.some(([nx, ny, radius]) => Math.hypot(x - nx, y - ny) <= radius)) return true;
  return LINKS.some(([a, b]) => segmentDistance(x, y, NODES[a], NODES[b]) <= LINK_WIDTH / 2);
}

// 每个像素看 SUPERSAMPLE×SUPERSAMPLE 个采样点，边缘就是抗锯齿的。颜色按实际盖住的比例归一，免得边缘发黑
function render(size) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let covered = 0;
      for (let sj = 0; sj < SUPERSAMPLE; sj += 1) {
        for (let si = 0; si < SUPERSAMPLE; si += 1) {
          const x = (column + (si + 0.5) / SUPERSAMPLE) / size;
          const y = (row + (sj + 0.5) / SUPERSAMPLE) / size;
          if (roundedRect(x, y) > 0) continue;
          if (inGlyph(x, y)) {
            red += 255; green += 255; blue += 255;
          } else {
            const mix = (x + y) / 2;
            red += TOP_LEFT[0] + (BOTTOM_RIGHT[0] - TOP_LEFT[0]) * mix;
            green += TOP_LEFT[1] + (BOTTOM_RIGHT[1] - TOP_LEFT[1]) * mix;
            blue += TOP_LEFT[2] + (BOTTOM_RIGHT[2] - TOP_LEFT[2]) * mix;
          }
          covered += 1;
        }
      }
      const at = (row * size + column) * 4;
      rgba[at] = covered ? Math.round(red / covered) : 0;
      rgba[at + 1] = covered ? Math.round(green / covered) : 0;
      rgba[at + 2] = covered ? Math.round(blue / covered) : 0;
      rgba[at + 3] = Math.round(255 * covered / (SUPERSAMPLE * SUPERSAMPLE));
    }
  }
  return rgba;
}

function png(size, rgba) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let row = 0; row < size; row += 1) rgba.copy(raw, row * stride + 1, row * size * 4, (row + 1) * size * 4);
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    // 校验值只管类型和数据（不含前面的长度）
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;   // 每个通道 8 位
  header[9] = 6;   // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function ico(images) {
  const directory = Buffer.alloc(6 + 16 * images.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(images.length, 4);
  let offset = directory.length;
  images.forEach(([size, data], index) => {
    const at = 6 + index * 16;
    directory[at] = size === 256 ? 0 : size;
    directory[at + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, at + 4);
    directory.writeUInt16LE(32, at + 6);
    directory.writeUInt32LE(data.length, at + 8);
    directory.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([directory, ...images.map(([, data]) => data)]);
}

fs.mkdirSync(outDir, { recursive: true });
const images = [16, 24, 32, 48, 64, 128, 256].map(size => {
  const rgba = render(size);
  return [size, png(size, rgba)];
});
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico(images));
fs.writeFileSync(path.join(outDir, 'icon.rgba'), render(64));
console.log(`已生成 ${images.length} 个尺寸：icon.ico ${(fs.statSync(path.join(outDir, 'icon.ico')).size / 1024).toFixed(1)} KB，icon.rgba 64×64`);
