const presets = [
  {
    id: 'pi', name: 'Pi', command: 'pi', mark: 'π', color: '#9aefd1', rgb: [154, 239, 209],
    effect: '字符脉冲', description: '字符在脉冲中聚合、旋转，最后收束成一个提示符。',
    phases: [
      { start: 0, label: '读取', symbol: '◇', detail: '读取上下文' },
      { start: 2400, label: '思考', symbol: '⠿', detail: '推演下一步' },
      { start: 5000, label: '完成', symbol: '✓', detail: '准备就绪' },
    ],
    draw: drawPi,
  },
  {
    id: 'antigravity', name: 'Antigravity', command: 'agy', mark: '∧', color: '#b9b5ff', rgb: [185, 181, 255],
    effect: '棱镜扫描', description: '彩色光束依次扫过网格，在末尾汇聚成一枚光标。',
    phases: [
      { start: 0, label: '启动', symbol: '◇', detail: '扫描工作区' },
      { start: 2400, label: '运行', symbol: '≋', detail: '处理任务' },
      { start: 5000, label: '完成', symbol: '✓', detail: '输出就绪' },
    ],
    draw: drawAntigravity,
  },
  {
    id: 'codex', name: 'Codex', command: 'codex', mark: '>_', color: '#f2c88e', rgb: [242, 200, 142],
    effect: '流式光标', description: '光标逐行写入代码块，随输出推进而点亮。',
    phases: [
      { start: 0, label: '排队', symbol: '◇', detail: '建立输出缓冲区' },
      { start: 2400, label: '生成', symbol: '▦', detail: '流式输出代码' },
      { start: 5000, label: '完成', symbol: '✓', detail: '输出结束' },
    ],
    draw: drawCodex,
  },
];

const loopDuration = 6900;
const circle = 2 * Math.PI;
const prism = [[113, 222, 239], [151, 163, 252], [201, 158, 255], [247, 173, 202], [249, 208, 155]];
const promptGlyph = ['#.......', '.#......', '..#.....', '.#......', '#...####'];

function settle(seconds) {
  const progress = Math.min(1, Math.max(0, (seconds - 5) / 1.05));
  return progress * progress * (3 - 2 * progress);
}

function pixel(ctx, x, y, size, rgb, alpha) {
  ctx.fillStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
  ctx.fillRect(Math.round(x - size / 2), Math.round(y - size / 2), size, size);
}

function glyph(ctx, pattern, cell, color, alpha, spacing = 2) {
  const left = -(pattern[0].length - 1) * cell / 2;
  const top = -(pattern.length - 1) * cell / 2;
  pattern.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] === '#') pixel(ctx, left + x * cell, top + y * cell, cell - spacing, color, alpha);
    }
  });
}

function drawPi(ctx, seconds, phase, rgb) {
  const pulse = Math.sin(seconds * 4);
  const settled = settle(seconds);
  for (let ring = 0; ring < 5; ring++) {
    const radius = (56 + ring * 19 + pulse * (ring + 1)) * (1 - settled * .72);
    const count = 38 + ring * 12;
    for (let index = 0; index < count; index++) {
      const angle = index / count * circle + seconds * (.21 + ring * .055);
      const wave = Math.max(0, Math.cos(angle * 3 - seconds * 3.1 - ring * .82));
      const tilt = Math.cos(angle * 2 + ring * .53 + seconds * .8);
      const alpha = (.14 + wave ** 2 * (phase === 1 ? .73 : .51)) * (1 - settled);
      pixel(ctx, Math.cos(angle) * radius, Math.sin(angle) * radius * .63 + tilt * 14, 2 + wave * 2, rgb, alpha);
    }
  }
  glyph(ctx, ['########', '.#...#..', '.#...#..', '.#...#..', '.#...#..', '#....##.'], 10, rgb, (.86 + pulse * .1) * (1 - settled));
  if (settled > 0) glyph(ctx, promptGlyph, 10, rgb, settled * .94);
}

function drawAntigravity(ctx, seconds, phase, rgb) {
  const settled = settle(seconds);
  for (let row = 0; row < 15; row++) {
    const color = prism[Math.min(4, Math.floor(row / 3))];
    const head = 160 * Math.sin(seconds * (phase === 1 ? 1.8 : 1.1) - row * .19);
    for (let col = -22; col <= 22; col++) {
      const x = col * 8;
      const curve = Math.sin(col * .13 + row * .21 - seconds) * (Math.abs(col) + 5) * .72;
      const envelope = 1 - Math.abs(col) / 24;
      const beam = Math.max(0, 1 - Math.abs(x - head) / 94);
      const centerFade = Math.abs(x) < 47 && row > 3 && row < 11 ? .19 : 1;
      pixel(ctx, x * (1 - settled * .8), ((row - 7) * 10 + curve) * (1 - settled * .8),
        2 + beam * 3, color, (.20 + beam * envelope * .7) * centerFade * (1 - settled));
    }
  }
  glyph(ctx, ['....#....', '...#.#...', '..#...#..', '.#.....#.', '#...#...#'], 10, rgb, .90 * (1 - settled));
  if (settled > 0) pixel(ctx, 0, 0, 17, rgb, settled * .91);
}

function drawCodex(ctx, seconds, phase, rgb) {
  const lengths = [24, 32, 16, 27, 20, 30, 12];
  const total = lengths.reduce((sum, length) => sum + length, 0);
  let cursor = Math.min(total - 1, Math.floor(seconds / 5 * total));
  for (let row = 0; row < lengths.length; row++) {
    const y = (row - 3) * 23;
    const length = lengths[row];
    pixel(ctx, -144, y, 4, rgb, .32);
    for (let col = 0; col < length; col++) {
      if (col % 7 === 4 && col < cursor) continue;
      const x = -120 + col * 8 + (row % 3) * 12;
      const isCursor = col === cursor;
      const alpha = col < cursor ? .48 + ((col * 3 + row) % 7) * .06 : .11;
      pixel(ctx, x, y, isCursor ? 8 : 4, rgb, isCursor ? .92 : alpha);
    }
    cursor -= length;
  }
  if (phase === 2) {
    ctx.fillStyle = `rgba(${rgb.join(',')}, ${.55 + Math.sin(seconds * 9) * .32})`;
    ctx.fillRect(150, 61, 7, 15);
  }
}
