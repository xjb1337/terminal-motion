(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /**
   * Unified 16x16 stroke-1.5 rounded minimal icon registry (Lucide/Geist style).
   * Each entry is either an array of path `d` strings or element descriptors.
   */
  const UI_ICONS = {
    sidebar: [
      { tag: 'rect', x: 2, y: 2.5, width: 12, height: 11, rx: 2 },
      { tag: 'line', x1: 6, y1: 2.5, x2: 6, y2: 13.5 },
    ],
    plus: ['M8 3.2v9.6', 'M3.2 8h9.6'],
    close: ['M4.2 4.2l7.6 7.6', 'M11.8 4.2l-7.6 7.6'],
    chevronDown: ['M4.2 6.2 8 10l3.8-3.8'],
    chevronUp: ['M4.2 9.8 8 6l3.8 3.8'],
    chevronLeft: ['M9.8 4.2 6 8l3.8 3.8'],
    chevronRight: ['M6.2 4.2 10 8l-3.8 3.8'],
    refresh: ['M13 8a5 5 0 1 1-1.35-3.42', 'M13 3v2.5h-2.5'],
    search: [
      { tag: 'circle', cx: 7, cy: 7, r: 4.3 },
      { tag: 'line', x1: 10.3, y1: 10.3, x2: 13.6, y2: 13.6 },
    ],
    settings: [
      { tag: 'circle', cx: 8, cy: 8, r: 2.2 },
      'M8 2.1v1.4',
      'M8 12.5v1.4',
      'M2.1 8h1.4',
      'M12.5 8h1.4',
      'M3.8 3.8l1 1',
      'M11.2 11.2l1 1',
      'M12.2 3.8l-1 1',
      'M4.8 11.2l-1 1',
    ],
    launchpad: [
      { tag: 'rect', x: 2.4, y: 2.4, width: 4.5, height: 4.5, rx: 1.1 },
      { tag: 'rect', x: 9.1, y: 2.4, width: 4.5, height: 4.5, rx: 1.1 },
      { tag: 'rect', x: 2.4, y: 9.1, width: 4.5, height: 4.5, rx: 1.1 },
      { tag: 'rect', x: 9.1, y: 9.1, width: 4.5, height: 4.5, rx: 1.1 },
    ],
    collab: [
      { tag: 'circle', cx: 8, cy: 3.4, r: 1.7 },
      { tag: 'circle', cx: 3.8, cy: 12, r: 1.7 },
      { tag: 'circle', cx: 12.2, cy: 12, r: 1.7 },
      'M8 5.1v2.5',
      'M8 7.6l-3.1 2.9',
      'M8 7.6l3.1 2.9',
    ],
    terminal: [
      { tag: 'rect', x: 2, y: 2.8, width: 12, height: 10.4, rx: 2 },
      'M4.8 6.4 7 8.1 4.8 9.8',
      'M8.3 9.8h2.9',
    ],
    command: [
      'M5.4 5.4V4a1.4 1.4 0 1 0-1.4 1.4h8A1.4 1.4 0 1 0 10.6 4v8a1.4 1.4 0 1 0 1.4-1.4H4A1.4 1.4 0 1 0 5.4 12V5.4z',
    ],
    reader: [
      'M2.4 3.4h4.2a1.8 1.8 0 0 1 1.4.65 1.8 1.8 0 0 1 1.4-.65h4.2v9.2H9.4a1.8 1.8 0 0 0-1.4.65 1.8 1.8 0 0 0-1.4-.65H2.4z',
      'M8 4.1v8.4',
    ],
    trash: ['M3 4.5h10', 'M5.6 4.5V3h4.8v1.5', 'M4.5 4.5l.7 8.5h5.6l.7-8.5'],
    clear: ['M3.2 12.8h9.6', 'M6.2 12.8l-2.6-2.6a1.2 1.2 0 0 1 0-1.7l4.9-4.9a1.2 1.2 0 0 1 1.7 0l2.7 2.7a1.2 1.2 0 0 1 0 1.7l-4.8 4.8'],
    pin: ['M5.5 2.5h5l-.8 3.6 2 1.9v1H4.3V8l2-1.9-.8-3.6z', 'M8 9v4.5'],
    star: ['M8 2.4l1.65 3.34 3.68.54-2.66 2.6.63 3.66L8 10.8l-3.3 1.74.63-3.66-2.66-2.6 3.68-.54z'],
    folder: ['M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.6l1.3 1.4h5.1a1.3 1.3 0 0 1 1.3 1.3v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3z'],
    folderOpen: [
      'M2.2 4.4a1.2 1.2 0 0 1 1.2-1.2h2.5l1.2 1.3h4.7a1.2 1.2 0 0 1 1.2 1.2v1',
      'M2.2 12.4l1.2-5.1a1 1 0 0 1 1-.8h8.7a1 1 0 0 1 1 1.2l-1.1 4.7a1.1 1.1 0 0 1-1.1.8H3.2a1 1 0 0 1-1-.8z',
    ],
    folderPlus: [
      'M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.6l1.3 1.4h5.1a1.3 1.3 0 0 1 1.3 1.3v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3z',
      'M8 7v3.6',
      'M6.2 8.8h3.6',
    ],
    files: [
      'M5.5 2.4h5.1l2.8 2.8v6.2a1.2 1.2 0 0 1-1.2 1.2H5.5a1.2 1.2 0 0 1-1.2-1.2V3.6a1.2 1.2 0 0 1 1.2-1.2z',
      'M10.4 2.4v2.9h2.9',
      'M2.6 5.4v7.1a1.2 1.2 0 0 0 1.2 1.2h6.4',
    ],
    file: [
      'M4.2 2.2h5.3l2.9 2.9v7.5a1.2 1.2 0 0 1-1.2 1.2h-7a1.2 1.2 0 0 1-1.2-1.2V3.4a1.2 1.2 0 0 1 1.2-1.2z',
      'M9.3 2.2v3h3',
    ],
    fileCode: [
      'M4.2 2.2h5.3l2.9 2.9v7.5a1.2 1.2 0 0 1-1.2 1.2h-7a1.2 1.2 0 0 1-1.2-1.2V3.4a1.2 1.2 0 0 1 1.2-1.2z',
      'M9.3 2.2v3h3',
      'M6.6 8.2 5.2 9.6 6.6 11',
      'M9.4 8.2l1.4 1.4-1.4 1.4',
    ],
    gitDiff: [
      { tag: 'rect', x: 2.3, y: 2.3, width: 11.4, height: 11.4, rx: 2 },
      'M8 4.9v3.6',
      'M6.2 6.7h3.6',
      'M6.2 11h3.6',
    ],
    review: [
      'M8 2.2 9.3 5.7 12.8 7 9.3 8.3 8 11.8 6.7 8.3 3.2 7 6.7 5.7z',
      'M12.3 10.6v2.6',
      'M11 11.9h2.6',
    ],
    branch: [
      'M5 4.6v6.8',
      'M5 10.2c3.2 0 5.8-1.1 5.8-4.2',
      { tag: 'circle', cx: 5, cy: 3.2, r: 1.4 },
      { tag: 'circle', cx: 10.8, cy: 4.6, r: 1.4 },
      { tag: 'circle', cx: 5, cy: 12.8, r: 1.4 },
    ],
    download: ['M8 2.6v7.4', 'M5.2 7.4 8 10.2l2.8-2.8', 'M3 12.8h10'],
    upload: ['M8 10.2V2.8', 'M5.2 5.4 8 2.6l2.8 2.8', 'M3 12.8h10'],
    copy: [
      { tag: 'rect', x: 5.5, y: 5.5, width: 7.5, height: 8, rx: 1.4 },
      'M3.8 10.5H3.4A1.4 1.4 0 0 1 2 9.1V3.4A1.4 1.4 0 0 1 3.4 2h5.7a1.4 1.4 0 0 1 1.4 1.4v.4',
    ],
    paste: [
      { tag: 'rect', x: 3.2, y: 3.4, width: 9.6, height: 10.4, rx: 1.5 },
      'M5.8 3.4V2.5a.8.8 0 0 1 .8-.8h2.8a.8.8 0 0 1 .8.8v.9',
      'M6 8h4',
      'M6 10.5h3',
    ],
    paperclip: [
      'M12.6 7.4 7.3 12.7a3.2 3.2 0 1 1-4.5-4.5l6.2-6.2a2.1 2.1 0 1 1 3 3L5.8 11.2a1 1 0 1 1-1.4-1.4l5.4-5.4',
    ],
    edit: ['M10.8 2.8l2.4 2.4-7.2 7.2-3 .6.6-3z', 'M9.3 4.3l2.4 2.4'],
    restart: ['M3 8a5 5 0 1 0 1.4-3.45', 'M3 3v2.6h2.6'],
    undo: ['M4.2 6.2H10a3.2 3.2 0 1 1 0 6.4H7.2', 'M6.4 3.8 4 6.2l2.4 2.4'],
    bell: [
      'M4.2 10.4c0-1-.6-1.4-.6-3.2a4.4 4.4 0 0 1 8.8 0c0 1.8-.6 2.2-.6 3.2l1 1.1H3.2z',
      'M6.6 13a1.5 1.5 0 0 0 2.8 0',
    ],
    bellOff: [
      'M6.2 3.2a4.3 4.3 0 0 1 6.2 4c0 1.4.4 2 .7 2.6',
      'M3.6 7.2c0 1.8-.6 2.2-.6 3.2l-.6.7h8.2',
      'M2.4 2.4l11.2 11.2',
    ],
    keyboard: [
      { tag: 'rect', x: 1.8, y: 3.8, width: 12.4, height: 8.4, rx: 1.7 },
      'M4.5 6.8h.8',
      'M7.6 6.8h.8',
      'M10.7 6.8h.8',
      'M5 9.6h6',
    ],
    palette: [
      'M8 2.2a5.8 5.8 0 1 0 0 11.6c.9 0 1.4-.5 1.4-1.2 0-.4-.15-.75-.15-1.1 0-.65.5-1.1 1.15-1.1h1.3A2.1 2.1 0 0 0 13.8 8.3 5.8 5.8 0 0 0 8 2.2z',
      { tag: 'circle', cx: 5.4, cy: 6.4, r: 0.7, fill: 'currentColor', stroke: 'none' },
      { tag: 'circle', cx: 8, cy: 5.1, r: 0.7, fill: 'currentColor', stroke: 'none' },
      { tag: 'circle', cx: 10.5, cy: 6.4, r: 0.7, fill: 'currentColor', stroke: 'none' },
    ],
    layers: ['M8 2.4 2.4 5.5 8 8.6l5.6-3.1z', 'M2.4 8.2 8 11.3l5.6-3.1', 'M2.4 10.9 8 14l5.6-3.1'],
    sparkles: [
      'M8 2.2 9.4 6l3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4 6.6 6z',
      'M12.6 2.4v2.2',
      'M11.5 3.5h2.2',
    ],
    sliders: ['M3 4.5h10', 'M3 8h10', 'M3 11.5h10', 'M6 3v3', 'M10.5 6.5v3', 'M7 10v3'],
    monitor: [
      { tag: 'rect', x: 2, y: 2.6, width: 12, height: 8.2, rx: 1.5 },
      'M5.5 13.4h5',
      'M8 10.8v2.6',
    ],
    sun: [
      { tag: 'circle', cx: 8, cy: 8, r: 2.7 },
      'M8 2v1.3',
      'M8 12.7V14',
      'M2 8h1.3',
      'M12.7 8H14',
      'M3.8 3.8l.9.9',
      'M11.3 11.3l.9.9',
      'M12.2 3.8l-.9.9',
      'M4.7 11.3l-.9.9',
    ],
    moon: ['M12.8 9.6A5.2 5.2 0 1 1 6.4 3.2a4.2 4.2 0 0 0 6.4 6.4z'],
    cursor: ['M6 2.6h4', 'M6 13.4h4', 'M8 2.6v10.8'],
    type: ['M3.2 4.2V3h9.6v1.2', 'M8 3v10', 'M5.8 13h4.4'],
    zoomIn: [
      { tag: 'circle', cx: 7, cy: 7, r: 4.3 },
      'M10.3 10.3 13.6 13.6',
      'M7 5.2v3.6',
      'M5.2 7h3.6',
    ],
    zoomOut: [
      { tag: 'circle', cx: 7, cy: 7, r: 4.3 },
      'M10.3 10.3 13.6 13.6',
      'M5.2 7h3.6',
    ],
    arrowDown: ['M8 3v10', 'M4.4 9.4 8 13l3.6-3.6'],
    arrowRight: ['M3 8h10', 'M9.4 4.4 13 8l-3.6 3.6'],
    handoff: ['M3 5.5h8.2', 'M8.8 3.2 11.2 5.5 8.8 7.8', 'M13 10.5H4.8', 'M7.2 8.2 4.8 10.5 7.2 12.8'],
    code: ['M5.6 4.8 2.6 8l3 3.2', 'M10.4 4.8 13.4 8l-3 3.2', 'M9 3.6 7 12.4'],
    externalLink: ['M9.2 2.8h4v4', 'M13.2 2.8 7.6 8.4', 'M12 8.8v3.1a1.3 1.3 0 0 1-1.3 1.3H4.1a1.3 1.3 0 0 1-1.3-1.3V5.3A1.3 1.3 0 0 1 4.1 4h3.1'],
    info: [
      { tag: 'circle', cx: 8, cy: 8, r: 5.6 },
      'M8 7.3v3.5',
      { tag: 'circle', cx: 8, cy: 5.1, r: 0.65, fill: 'currentColor', stroke: 'none' },
    ],
    alertCircle: [
      { tag: 'circle', cx: 8, cy: 8, r: 5.6 },
      'M8 5.2v3.4',
      { tag: 'circle', cx: 8, cy: 10.8, r: 0.65, fill: 'currentColor', stroke: 'none' },
    ],
    check: ['M3.5 8.4 6.5 11.4 12.6 4.8'],
    eyeOff: [
      'M2.5 2.5l11 11',
      'M6.2 4.3A5.8 5.8 0 0 1 13.8 8a6.8 6.8 0 0 1-1.6 2.1',
      'M9.8 11.7A5.8 5.8 0 0 1 2.2 8a6.8 6.8 0 0 1 2.1-2.5',
    ],
    panelTop: [
      { tag: 'rect', x: 2, y: 2.5, width: 12, height: 11, rx: 2 },
      { tag: 'line', x1: 2, y1: 6.2, x2: 14, y2: 6.2 },
    ],
    panelLeft: [
      { tag: 'rect', x: 2, y: 2.5, width: 12, height: 11, rx: 2 },
      { tag: 'line', x1: 6.2, y1: 2.5, x2: 6.2, y2: 13.5 },
    ],
    closeRight: [
      { tag: 'rect', x: 2, y: 3, width: 12, height: 10, rx: 1.8 },
      'M7 3v10',
      'M9.4 6.6l2.4 2.8',
      'M11.8 6.6l-2.4 2.8',
    ],
    closeOthers: [
      { tag: 'circle', cx: 8, cy: 8, r: 5.5 },
      'M5.8 5.8l4.4 4.4',
      'M10.2 5.8l-4.4 4.4',
    ],
    checkCircle: [
      { tag: 'circle', cx: 8, cy: 8, r: 5.5 },
      'M5.6 8.2 7.3 9.9 10.6 6.3',
    ],
    windowMin: ['M3 8h10'],
    windowMax: [{ tag: 'rect', x: 3, y: 3, width: 10, height: 10, rx: 1 }],
    windowRestore: [
      { tag: 'rect', x: 2.5, y: 4.5, width: 8.5, height: 8.5, rx: 1 },
      'M5 4.5V3a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-2',
    ],
  };

  /**
   * Default brand colors for AI CLIs and Windows shells.
   */
  const BRAND_COLORS = {
    claude: '#e8a882',
    codex: '#f2c88e',
    antigravity: '#b9b5ff',
    pi: '#9aefd1',
    gemini: '#8ec5ff',
    opencode: '#7ee7a8',
    pwsh: '#63b7ff',
    powershell: '#7aa2f7',
    cmd: '#c3cad9',
    'git-bash': '#f2956b',
    bash: '#f2956b',
    shell: '#9ca8c2',
  };

  /**
   * High-recognition official-inspired monochrome vector brand icons (16x16).
   */
  const BRAND_ICONS = {
    // Claude / Anthropic starburst spark (8 balanced rays + center)
    claude: [
      'M8 1.9v12.2',
      'M1.9 8h12.2',
      'M3.7 3.7l8.6 8.6',
      'M12.3 3.7l-8.6 8.6',
      { tag: 'circle', cx: 8, cy: 8, r: 1.5, fill: 'currentColor', stroke: 'none' },
    ],
    // Codex / OpenAI hexagonal interwoven bloom
    codex: [
      'M8 2.2a2.6 2.6 0 0 1 2.25 1.3l1.95 3.38a2.6 2.6 0 0 1 0 2.6l-1.95 3.38A2.6 2.6 0 0 1 8 14.16',
      'M8 13.8a2.6 2.6 0 0 1-2.25-1.3L3.8 9.12a2.6 2.6 0 0 1 0-2.6l1.95-3.38A2.6 2.6 0 0 1 8 1.84',
      'M8 5.4 10.25 6.7v2.6L8 10.6 5.75 9.3V6.7z',
    ],
    // Antigravity sleek rising chevron peak (no crossbar) + floating apex dot
    antigravity: [
      'M3 12.6 8 3l5 9.6',
      'M5.6 12.4 8 7.8l2.4 4.6',
      { tag: 'circle', cx: 8, cy: 12.4, r: 0.9, fill: 'currentColor', stroke: 'none' },
    ],
    // Pi geometric vector glyph (crisp across all OS fonts)
    pi: [
      'M2.6 5.2c1.8-.9 8.8-.9 10.8-.2',
      'M5.8 4.8v6.2c0 1.1-.4 1.8-1.1 2.3',
      'M10.4 4.8v6.1c0 1.2.6 1.8 1.7 1.8.5 0 .9-.2 1.2-.5',
    ],
    // Gemini 4-point concave sparkle star (filled)
    gemini: [
      {
        tag: 'path',
        d: 'M8 1.6C8.55 5.15 10.85 7.45 14.4 8c-3.55.55-5.85 2.85-6.4 6.4-.55-3.55-2.85-5.85-6.4-6.4 3.55-.55 5.85-2.85 6.4-6.4z',
        fill: 'currentColor',
        stroke: 'none',
      },
    ],
    // OpenCode crisp nested geometric brackets + core dot
    opencode: [
      'M5.4 3.2H3.4a1 1 0 0 0-1 1v7.6a1 1 0 0 0 1 1h2',
      'M10.6 3.2h2a1 1 0 0 1 1 1v7.6a1 1 0 0 1-1 1h-2',
      { tag: 'rect', x: 6.4, y: 6.4, width: 3.2, height: 3.2, rx: 0.7, fill: 'currentColor', stroke: 'none' },
    ],
    // PowerShell 7: slanted parallelogram badge with >_
    pwsh: [
      'M3.4 3h10.2a.8.8 0 0 1 .78 1l-1.56 8.2a1 1 0 0 1-.98.8H2.4a.8.8 0 0 1-.78-1L3.18 3.8A1 1 0 0 1 4.16 3',
      'M5.2 6.2 7.5 8 5.2 9.8',
      'M8.3 10h2.5',
    ],
    // Windows PowerShell: rounded console with bold >_
    powershell: [
      { tag: 'rect', x: 2, y: 2.8, width: 12, height: 10.4, rx: 2 },
      'M4.8 6.1 7.2 8 4.8 9.9',
      'M8.2 10h2.8',
    ],
    // Command Prompt (CMD): classic window header bar + prompt
    cmd: [
      { tag: 'rect', x: 2, y: 2.6, width: 12, height: 10.8, rx: 1.5 },
      'M2 5.6h12',
      'M4.8 8.2 6.6 9.5 4.8 10.8',
      'M7.8 10.8h2.8',
    ],
    // Git Bash: diamond branch node + prompt
    'git-bash': [
      'M8 2.2 13.8 8 8 13.8 2.2 8z',
      'M6.8 6.4v3.4',
      'M6.8 8.6c1.5 0 2.5-.6 2.5-1.9',
      { tag: 'circle', cx: 6.8, cy: 5.8, r: 0.85, fill: 'currentColor', stroke: 'none' },
      { tag: 'circle', cx: 9.3, cy: 6.5, r: 0.85, fill: 'currentColor', stroke: 'none' },
    ],
    bash: [
      'M8 2.2 13.8 8 8 13.8 2.2 8z',
      'M6.8 6.4v3.4',
      'M6.8 8.6c1.5 0 2.5-.6 2.5-1.9',
    ],
    // Default shell
    shell: ['M3.5 5.1 6.9 8 3.5 10.9', 'M8.2 10.9h4.3'],
  };

  function appendSpecs(svg, specs, { filled = false } = {}) {
    for (const entry of specs) {
      if (typeof entry === 'string') {
        const p = document.createElementNS(SVG_NS, 'path');
        p.setAttribute('d', entry);
        if (filled) p.setAttribute('fill', 'currentColor');
        svg.append(p);
      } else if (entry && typeof entry === 'object') {
        const el = document.createElementNS(SVG_NS, entry.tag || 'path');
        for (const [key, val] of Object.entries(entry)) {
          if (key === 'tag') continue;
          el.setAttribute(key, String(val));
        }
        svg.append(el);
      }
    }
  }

  /**
   * Create a clean 16x16 SVG icon from the unified registry.
   */
  function createIcon(name, size = 14, { filled = false, className = '', strokeWidth = 1.5 } = {}) {
    const specs = UI_ICONS[name] || UI_ICONS.terminal;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', filled ? 'currentColor' : 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', String(strokeWidth));
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', className ? `ui-icon ${className}` : 'ui-icon');
    appendSpecs(svg, specs, { filled });
    return svg;
  }

  function resolveBrandKey(target, shellId = '') {
    if (target && target !== 'shell' && BRAND_ICONS[target]) return target;
    if (shellId) {
      const normalized = String(shellId).toLowerCase();
      if (normalized === 'pwsh' || normalized.includes('pwsh') || normalized.includes('7')) return 'pwsh';
      if (normalized.includes('powershell')) return 'powershell';
      if (normalized.includes('cmd')) return 'cmd';
      if (normalized.includes('git') || normalized.includes('bash')) return 'git-bash';
    }
    return target && BRAND_ICONS[target] ? target : 'shell';
  }

  function resolveBrandColor(target, { cli = null, shellId = '', color = '' } = {}) {
    if (color) return color;
    if (cli?.color) return cli.color;
    const key = resolveBrandKey(target, shellId);
    return BRAND_COLORS[key] || BRAND_COLORS.shell;
  }

  /**
   * Create a unified brand icon node (wrapper span + vector SVG) for AI CLIs and Shells.
   * Used consistently across tabs, sidebar history, popovers, launchpad, usage card,
   * hover preview, handoff menu, and multi-CLI collab workspace.
   */
  function createBrandBadge(target, {
    cli = null,
    shellId = '',
    size = 13,
    color = '',
    variant = 'plain', // 'plain' | 'pill' | 'tile'
    className = '',
  } = {}) {
    const key = resolveBrandKey(target, shellId);
    const brandColor = resolveBrandColor(target, { cli, shellId, color });
    const wrap = document.createElement('span');
    const classes = ['brand-icon', `brand-icon--${variant}`];
    if (className) classes.push(className);
    wrap.className = classes.join(' ');
    wrap.dataset.brand = key;
    wrap.style.setProperty('--brand-color', brandColor);
    wrap.setAttribute('aria-hidden', 'true');

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('class', 'brand-svg');
    svg.setAttribute('aria-hidden', 'true');
    appendSpecs(svg, BRAND_ICONS[key] || BRAND_ICONS.shell);
    wrap.append(svg);
    return wrap;
  }

  /**
   * Render a crisp geometric Terminal Motion App Logo SVG (for About page & empty states).
   */
  function createAppLogo(size = 44, className = 'app-brand-logo') {
    const uid = `tm-logo-${Math.random().toString(36).slice(2, 7)}`;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 64 64');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    if (className) svg.setAttribute('class', className);

    const defs = document.createElementNS(SVG_NS, 'defs');
    const bgGrad = document.createElementNS(SVG_NS, 'linearGradient');
    bgGrad.setAttribute('id', `${uid}-bg`);
    bgGrad.setAttribute('x1', '8');
    bgGrad.setAttribute('y1', '4');
    bgGrad.setAttribute('x2', '56');
    bgGrad.setAttribute('y2', '60');
    bgGrad.setAttribute('gradientUnits', 'userSpaceOnUse');
    for (const [offset, stopColor] of [['0%', '#1b2238'], ['55%', '#111626'], ['100%', '#0a0d17']]) {
      const stop = document.createElementNS(SVG_NS, 'stop');
      stop.setAttribute('offset', offset);
      stop.setAttribute('stop-color', stopColor);
      bgGrad.append(stop);
    }

    const accentGrad = document.createElementNS(SVG_NS, 'linearGradient');
    accentGrad.setAttribute('id', `${uid}-acc`);
    accentGrad.setAttribute('x1', '16');
    accentGrad.setAttribute('y1', '18');
    accentGrad.setAttribute('x2', '48');
    accentGrad.setAttribute('y2', '46');
    accentGrad.setAttribute('gradientUnits', 'userSpaceOnUse');
    for (const [offset, stopColor] of [['0%', '#8ec5ff'], ['52%', '#828fff'], ['100%', '#9aefd1']]) {
      const stop = document.createElementNS(SVG_NS, 'stop');
      stop.setAttribute('offset', offset);
      stop.setAttribute('stop-color', stopColor);
      accentGrad.append(stop);
    }

    const rimGrad = document.createElementNS(SVG_NS, 'linearGradient');
    rimGrad.setAttribute('id', `${uid}-rim`);
    rimGrad.setAttribute('x1', '10');
    rimGrad.setAttribute('y1', '6');
    rimGrad.setAttribute('x2', '54');
    rimGrad.setAttribute('y2', '58');
    rimGrad.setAttribute('gradientUnits', 'userSpaceOnUse');
    for (const [offset, stopColor, opacity] of [
      ['0%', '#ffffff', '0.32'],
      ['45%', '#828fff', '0.18'],
      ['100%', '#ffffff', '0.06'],
    ]) {
      const stop = document.createElementNS(SVG_NS, 'stop');
      stop.setAttribute('offset', offset);
      stop.setAttribute('stop-color', stopColor);
      stop.setAttribute('stop-opacity', opacity);
      rimGrad.append(stop);
    }

    defs.append(bgGrad, accentGrad, rimGrad);
    svg.append(defs);

    const frame = document.createElementNS(SVG_NS, 'rect');
    frame.setAttribute('x', '3');
    frame.setAttribute('y', '3');
    frame.setAttribute('width', '58');
    frame.setAttribute('height', '58');
    frame.setAttribute('rx', '15');
    frame.setAttribute('fill', `url(#${uid}-bg)`);
    frame.setAttribute('stroke', `url(#${uid}-rim)`);
    frame.setAttribute('stroke-width', '1.5');
    svg.append(frame);

    // Subtle motion speed trail behind chevron
    const trail = document.createElementNS(SVG_NS, 'path');
    trail.setAttribute('d', 'M14 23l9 9-9 9');
    trail.setAttribute('stroke', `url(#${uid}-acc)`);
    trail.setAttribute('stroke-opacity', '0.32');
    trail.setAttribute('stroke-width', '4.2');
    trail.setAttribute('stroke-linecap', 'round');
    trail.setAttribute('stroke-linejoin', 'round');
    svg.append(trail);

    // Primary motion prompt chevron
    const chevron = document.createElementNS(SVG_NS, 'path');
    chevron.setAttribute('d', 'M22 21.5 32.5 32 22 42.5');
    chevron.setAttribute('stroke', `url(#${uid}-acc)`);
    chevron.setAttribute('stroke-width', '4.6');
    chevron.setAttribute('stroke-linecap', 'round');
    chevron.setAttribute('stroke-linejoin', 'round');
    svg.append(chevron);

    // Smooth motion cursor pill
    const cursor = document.createElementNS(SVG_NS, 'rect');
    cursor.setAttribute('x', '36.5');
    cursor.setAttribute('y', '37.5');
    cursor.setAttribute('width', '13.5');
    cursor.setAttribute('height', '5.2');
    cursor.setAttribute('rx', '2.6');
    cursor.setAttribute('fill', '#9aefd1');
    svg.append(cursor);

    return svg;
  }

  /**
   * Hydrate any static <span data-ui-icon="name" data-size="14"> placeholders in HTML.
   */
  function hydrateStaticIcons(root = document) {
    root.querySelectorAll('[data-ui-icon]').forEach((slot) => {
      const name = slot.dataset.uiIcon;
      const size = Number(slot.dataset.size) || 14;
      const filled = slot.dataset.filled === 'true';
      const svg = createIcon(name, size, { filled, className: slot.dataset.iconClass || '' });
      slot.replaceChildren(svg);
    });
    root.querySelectorAll('[data-app-logo]').forEach((slot) => {
      const size = Number(slot.dataset.size) || 44;
      slot.replaceChildren(createAppLogo(size));
    });
  }

  window.MotionIcons = {
    UI_ICONS,
    BRAND_ICONS,
    BRAND_COLORS,
    createIcon,
    createBrandBadge,
    createAppLogo,
    resolveBrandKey,
    resolveBrandColor,
    hydrateStaticIcons,
  };
})();
