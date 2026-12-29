// Self-contained HiDPI Canvas Knowledge Graph & Cognitive Hall Octagon SVG
// Zero external dependencies (MCP App strict CSP compatible).

export const ENTITY_META = {
  project: { label: '项目', dark: '#60a5fa', light: '#2563eb' },
  tool: { label: '工具/技术', dark: '#34d399', light: '#059669' },
  activity: { label: '活动/流程', dark: '#a78bfa', light: '#7c3aed' },
  person: { label: '人物', dark: '#f472b6', light: '#db2777' },
  organization: { label: '组织', dark: '#fbbf24', light: '#d97706' },
  place: { label: '地点', dark: '#38bdf8', light: '#0284c7' },
  other: { label: '其他', dark: '#94a3b8', light: '#64748b' },
};

export const HALL_LABELS = {
  work: '工作与工程',
  finance: '财务与投资',
  learning: '技术与学习',
  creative: '创作与游戏',
  home: '生活与家庭',
  relationships: '人际与协作',
  health: '健康与作息',
  journey: '旅程与成长',
  general: '通用/其他',
};

export function entityColor(type, isDark = true) {
  const m = ENTITY_META[type] || ENTITY_META.other;
  return isDark ? m.dark : m.light;
}

export function entityLabel(type) {
  return (ENTITY_META[type] || ENTITY_META.other).label;
}

function hashUnit(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

function hexToRgba(hex, alpha) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || '#60a5fa');
  if (!m) return `rgba(96, 165, 250, ${alpha})`;
  return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
}

function escSvg(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── 8-Corner Cognitive Hall Octagon SVG ────────────────────────────────────

export function renderCognitiveHallSvg(hallDistribution, activeHall = '') {
  const corners = hallDistribution?.corners || [];
  const generalCount = Number(hallDistribution?.general || 0);
  if (corners.length === 0) {
    return '<div class="empty">暂无认知大厅分布数据</div>';
  }

  const cx = 160;
  const cy = 148;
  const maxR = 86;
  const labelR = 114;
  const maxCount = Math.max(1, ...corners.map((c) => Number(c.count || 0)));

  const pt = (idx, radius) => {
    const angle = -Math.PI / 2 + (idx * Math.PI * 2) / corners.length;
    return [cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius];
  };

  const ringPolys = [0.33, 0.66, 1]
    .map((frac) => {
      const pts = corners.map((_, i) => pt(i, maxR * frac).map((v) => v.toFixed(1)).join(',')).join(' ');
      return `<polygon class="hall-ring" points="${pts}" />`;
    })
    .join('');

  const spokes = corners
    .map((_, i) => {
      const [x, y] = pt(i, maxR);
      return `<line class="hall-spoke" x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" />`;
    })
    .join('');

  const dataCoords = corners.map((c, i) => {
    const cnt = Number(c.count || 0);
    // Log-normalized so both dominant (2000+) and smaller (2-40) halls remain visually clear
    const ratio = cnt > 0 ? 0.16 + 0.84 * (Math.log1p(cnt) / Math.log1p(maxCount)) : 0.08;
    return pt(i, maxR * ratio);
  });

  const dataPoly = dataCoords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');

  const cornerElements = corners
    .map((c, i) => {
      const [dx, dy] = dataCoords[i];
      const [lx, ly] = pt(i, labelR);
      const isActive = activeHall === c.id;
      const anchor =
        Math.abs(lx - cx) < 12 ? 'middle' : lx > cx ? 'start' : 'end';
      const labelX = anchor === 'start' ? lx - 4 : anchor === 'end' ? lx + 4 : lx;
      const labelY = ly + (ly < cy - 50 ? -4 : ly > cy + 50 ? 10 : 3);
      return `
        <g class="hall-corner ${isActive ? 'active' : ''}" data-action="goto-hall" data-hall="${escSvg(c.id)}" role="button" tabindex="0">
          <title>点击筛选「${escSvg(c.label)}」活跃记忆（${c.count} 条）</title>
          <circle class="hall-dot-halo" cx="${dx.toFixed(1)}" cy="${dy.toFixed(1)}" r="${c.count > 0 ? 7.5 : 4.5}" />
          <circle class="hall-dot" cx="${dx.toFixed(1)}" cy="${dy.toFixed(1)}" r="${c.count > 0 ? 3.8 : 2.4}" />
          <text class="hall-label" x="${labelX.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="${anchor}">${escSvg(c.label)}</text>
          <text class="hall-count" x="${labelX.toFixed(1)}" y="${(labelY + 12).toFixed(1)}" text-anchor="${anchor}">${Number(c.count || 0).toLocaleString()}</text>
        </g>`;
    })
    .join('');

  return `
    <div class="hall-radar-wrap">
      <svg class="hall-radar-svg" viewBox="0 0 320 296" xmlns="http://www.w3.org/2000/svg" aria-label="八角认知大厅分布图">
        <defs>
          <radialGradient id="pm-hall-grad" cx="50%" cy="50%" r="55%">
            <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.42" />
            <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.12" />
          </radialGradient>
        </defs>
        ${ringPolys}
        ${spokes}
        <polygon class="hall-area" points="${dataPoly}" fill="url(#pm-hall-grad)" />
        ${cornerElements}
        <g class="hall-center ${activeHall === 'general' ? 'active' : ''}" data-action="goto-hall" data-hall="general" role="button" tabindex="0">
          <title>点击筛选「通用/其他」活跃记忆（${generalCount} 条）</title>
          <circle cx="${cx}" cy="${cy}" r="18" class="hall-center-bg" />
          <text x="${cx}" y="${cy - 2}" text-anchor="middle" class="hall-center-title">通用</text>
          <text x="${cx}" y="${cy + 10}" text-anchor="middle" class="hall-center-val">${generalCount}</text>
        </g>
      </svg>
    </div>
  `;
}

// ── Interactive HiDPI Canvas Knowledge Graph ───────────────────────────────

export function createGraphController(canvas, { onSelectNode, onHoverNode } = {}) {
  const ctx = canvas.getContext('2d');
  let width = 640;
  let height = 520;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  let nodes = [];
  let edges = [];
  let nodeById = new Map();
  let adjMap = new Map();
  let layoutMode = 'galaxy'; // 'galaxy' | 'corona' | 'tree'
  let selectedId = null;
  let hoveredId = null;
  let highlightQuery = '';

  // Camera (world -> screen: sx = wx * scale + tx)
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let destroyed = false;
  let rafId = 0;
  let dirty = true;

  // Deterministic faint starfield in normalized [0,1] coords for galaxy dark mode
  const stars = Array.from({ length: 70 }, (_, i) => ({
    x: hashUnit(`sx-${i}`),
    y: hashUnit(`sy-${i}`),
    r: 0.5 + hashUnit(`sr-${i}`) * 1.1,
    a: 0.12 + hashUnit(`sa-${i}`) * 0.25,
  }));

  function isDarkTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
  }

  function resize() {
    if (destroyed) return;
    const rect = canvas.parentElement?.getBoundingClientRect();
    if (!rect || rect.width < 20 || rect.height < 20) return;
    width = Math.floor(rect.width);
    height = Math.floor(rect.height);
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    dirty = true;
  }

  function rebuildIndex() {
    nodeById = new Map();
    adjMap = new Map();
    for (const n of nodes) {
      nodeById.set(n.id, n);
      adjMap.set(n.id, new Set());
    }
    for (const e of edges) {
      if (adjMap.has(e.source) && adjMap.has(e.target)) {
        adjMap.get(e.source).add(e.target);
        adjMap.get(e.target).add(e.source);
      }
    }
    for (const n of nodes) {
      const localDeg = adjMap.get(n.id)?.size || 0;
      const deg = Math.max(Number(n.degree || 0), localDeg);
      n._deg = deg;
      n._r = Math.min(18, Math.max(4.5, 4.2 + Math.sqrt(deg) * 1.45));
    }
  }

  function computeLayout(mode = layoutMode) {
    layoutMode = mode;
    if (nodes.length === 0) {
      dirty = true;
      return;
    }

    if (mode === 'galaxy') {
      layoutGalaxy();
    } else if (mode === 'corona') {
      layoutCorona();
    } else {
      layoutTree();
    }
    fitView();
  }

  function layoutGalaxy() {
    const types = [...new Set(nodes.map((n) => n.type || 'other'))];
    const typeCenters = new Map();
    const clusterRadius = Math.min(240, 110 + Math.sqrt(nodes.length) * 12);
    types.forEach((t, idx) => {
      const ang = -Math.PI / 2 + (idx * Math.PI * 2) / Math.max(1, types.length);
      typeCenters.set(t, {
        x: Math.cos(ang) * clusterRadius,
        y: Math.sin(ang) * clusterRadius,
      });
    });

    // Initial spiral placement per cluster, high-degree hubs near cluster center
    const grouped = new Map();
    for (const n of nodes) {
      const t = n.type || 'other';
      if (!grouped.has(t)) grouped.set(t, []);
      grouped.get(t).push(n);
    }
    for (const [t, list] of grouped.entries()) {
      list.sort((a, b) => b._deg - a._deg);
      const center = typeCenters.get(t) || { x: 0, y: 0 };
      list.forEach((n, idx) => {
        const ang = idx * 2.39996 + hashUnit(n.id) * 0.4;
        const r = idx === 0 ? 8 : 22 + Math.sqrt(idx) * 26;
        n.x = center.x + Math.cos(ang) * r;
        n.y = center.y + Math.sin(ang) * r;
        n.vx = 0;
        n.vy = 0;
      });
    }

    // Fast deterministic force relaxation (55 iterations)
    const count = nodes.length;
    const repulsion = count > 120 ? 1800 : 2600;
    const springLen = 78;
    const springK = 0.018;
    const clusterGravity = 0.022;

    for (let iter = 0; iter < 55; iter++) {
      const damping = 0.82 - iter * 0.004;
      for (let i = 0; i < count; i++) {
        const a = nodes[i];
        const c = typeCenters.get(a.type || 'other') || { x: 0, y: 0 };
        a.vx += (c.x - a.x) * clusterGravity - a.x * 0.003;
        a.vy += (c.y - a.y) * clusterGravity - a.y * 0.003;

        for (let j = i + 1; j < count; j++) {
          const b = nodes[j];
          let dx = a.x - b.x;
          let dy = a.y - b.y;
          let d2 = dx * dx + dy * dy;
          if (d2 > 68000) continue;
          if (d2 < 16) {
            dx = (hashUnit(a.id + j) - 0.5) * 4;
            dy = (hashUnit(b.id + i) - 0.5) * 4;
            d2 = dx * dx + dy * dy + 16;
          }
          const dist = Math.sqrt(d2);
          const minDist = a._r + b._r + 14;
          const force = repulsion / d2 + (dist < minDist ? (minDist - dist) * 0.45 : 0);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          a.vx += fx;
          a.vy += fy;
          b.vx -= fx;
          b.vy -= fy;
        }
      }

      for (const e of edges) {
        const a = nodeById.get(e.source);
        const b = nodeById.get(e.target);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const f = (dist - springLen) * springK;
        const fx = (dx / dist) * f;
        const fy = (dy / dist) * f;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }

      for (const n of nodes) {
        const vMag = Math.sqrt(n.vx * n.vx + n.vy * n.vy);
        if (vMag > 28) {
          n.vx = (n.vx / vMag) * 28;
          n.vy = (n.vy / vMag) * 28;
        }
        n.x += n.vx;
        n.y += n.vy;
        n.vx *= damping;
        n.vy *= damping;
      }
    }
  }

  function layoutCorona() {
    const sorted = [...nodes].sort((a, b) => {
      if (b._deg !== a._deg) return b._deg - a._deg;
      return String(a.type).localeCompare(String(b.type));
    });

    const ringCapacities = [1, 8, 22, 44, 72, 120];
    const ringRadii = [0, 95, 190, 290, 395, 505];
    let idx = 0;

    for (let r = 0; r < ringCapacities.length && idx < sorted.length; r++) {
      const cap = ringCapacities[r];
      const slice = sorted.slice(idx, idx + cap);
      idx += slice.length;
      // Group within each ring by entity type for cleaner visual arcs
      slice.sort((a, b) => String(a.type).localeCompare(String(b.type)));
      const rad = ringRadii[r];
      const offset = r * 0.37;
      slice.forEach((n, i) => {
        if (rad === 0) {
          n.x = 0;
          n.y = 0;
        } else {
          const ang = -Math.PI / 2 + offset + (i * Math.PI * 2) / slice.length;
          n.x = Math.cos(ang) * rad;
          n.y = Math.sin(ang) * rad;
        }
      });
    }
  }

  function layoutTree() {
    const rootNode =
      (selectedId && nodeById.get(selectedId)) ||
      [...nodes].sort((a, b) => b._deg - a._deg)[0];
    if (!rootNode) return;

    const visited = new Set([rootNode.id]);
    const levels = [[rootNode]];
    let frontier = [rootNode];

    while (frontier.length > 0 && levels.length < 6) {
      const next = [];
      for (const cur of frontier) {
        const nbs = [...(adjMap.get(cur.id) || [])]
          .map((id) => nodeById.get(id))
          .filter((n) => n && !visited.has(n.id))
          .sort((a, b) => b._deg - a._deg);
        for (const nb of nbs) {
          visited.add(nb.id);
          next.push(nb);
        }
      }
      if (next.length > 0) levels.push(next);
      frontier = next;
    }

    // Any remaining disconnected nodes go to the bottom tier
    const rest = nodes.filter((n) => !visited.has(n.id)).sort((a, b) => b._deg - a._deg);
    if (rest.length > 0) levels.push(rest);

    const rowGap = 115;
    const totalH = (levels.length - 1) * rowGap;
    levels.forEach((row, depth) => {
      const maxPerSubRow = depth === 0 ? 1 : 28;
      const subRows = Math.ceil(row.length / maxPerSubRow);
      row.forEach((n, i) => {
        const subR = Math.floor(i / maxPerSubRow);
        const subIdx = i % maxPerSubRow;
        const subLen = Math.min(maxPerSubRow, row.length - subR * maxPerSubRow);
        const colGap = Math.max(46, Math.min(110, 1100 / Math.max(1, subLen)));
        const rowW = (subLen - 1) * colGap;
        n.x = -rowW / 2 + subIdx * colGap;
        n.y = -totalH / 2 + depth * rowGap + subR * 44;
      });
    });
  }

  function fitView() {
    if (nodes.length === 0) {
      scale = 1;
      tx = width / 2;
      ty = height / 2;
      dirty = true;
      return;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      if (n.x - n._r < minX) minX = n.x - n._r;
      if (n.x + n._r > maxX) maxX = n.x + n._r;
      if (n.y - n._r < minY) minY = n.y - n._r;
      if (n.y + n._r > maxY) maxY = n.y + n._r;
    }
    const pad = 54;
    const bw = Math.max(80, maxX - minX);
    const bh = Math.max(80, maxY - minY);
    scale = Math.min(2.2, Math.max(0.28, Math.min((width - pad * 2) / bw, (height - pad * 2) / bh)));
    tx = width / 2 - ((minX + maxX) / 2) * scale;
    ty = height / 2 - ((minY + maxY) / 2) * scale;
    dirty = true;
  }

  function screenToWorld(sx, sy) {
    return { x: (sx - tx) / scale, y: (sy - ty) / scale };
  }

  function hitTest(sx, sy) {
    const { x, y } = screenToWorld(sx, sy);
    // Check in reverse order (top-drawn nodes first)
    let best = null;
    let bestDist = Infinity;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      const hitR = Math.max(n._r + 4, 10 / Math.max(scale, 0.5));
      const dx = x - n.x;
      const dy = y - n.y;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d <= hitR && d < bestDist) {
        best = n;
        bestDist = d;
      }
    }
    return best;
  }

  function focusNode(nodeId) {
    const n = nodeById.get(nodeId);
    if (!n) return;
    selectedId = nodeId;
    scale = Math.max(scale, 1.25);
    tx = width / 2 - n.x * scale;
    ty = height / 2 - n.y * scale;
    dirty = true;
  }

  function draw() {
    if (destroyed) return;
    rafId = requestAnimationFrame(draw);
    if (!dirty) return;
    dirty = false;

    const dark = isDarkTheme();
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Background
    if (dark) {
      const bgGrad = ctx.createRadialGradient(width * 0.5, height * 0.45, 20, width * 0.5, height * 0.5, Math.max(width, height) * 0.72);
      bgGrad.addColorStop(0, '#141926');
      bgGrad.addColorStop(1, '#0c0f16');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, width, height);

      // Subtle starfield in galaxy / corona views
      if (layoutMode !== 'tree') {
        for (const s of stars) {
          ctx.fillStyle = `rgba(186, 210, 255, ${s.a})`;
          ctx.beginPath();
          ctx.arc(s.x * width, s.y * height, s.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else {
      const bgGrad = ctx.createRadialGradient(width * 0.5, height * 0.45, 20, width * 0.5, height * 0.5, Math.max(width, height) * 0.72);
      bgGrad.addColorStop(0, '#ffffff');
      bgGrad.addColorStop(1, '#f3f6fb');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, width, height);
    }

    ctx.translate(tx, ty);
    ctx.scale(scale, scale);

    // Corona orbital guide rings
    if (layoutMode === 'corona') {
      ctx.strokeStyle = dark ? 'rgba(148, 163, 184, 0.08)' : 'rgba(100, 116, 139, 0.11)';
      ctx.lineWidth = 1 / scale;
      for (const rad of [95, 190, 290, 395]) {
        ctx.beginPath();
        ctx.arc(0, 0, rad, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    const activeFocus = hoveredId || selectedId;
    const focusNeighbors = activeFocus ? adjMap.get(activeFocus) || new Set() : null;
    const q = highlightQuery.trim().toLowerCase();

    // Draw Edges
    for (const e of edges) {
      const a = nodeById.get(e.source);
      const b = nodeById.get(e.target);
      if (!a || !b) continue;

      const touchesFocus = activeFocus && (e.source === activeFocus || e.target === activeFocus);
      let alpha;
      if (touchesFocus) {
        alpha = dark ? 0.78 : 0.72;
      } else if (activeFocus) {
        alpha = dark ? 0.06 : 0.07;
      } else {
        alpha = dark ? 0.17 : 0.16;
      }

      ctx.strokeStyle = touchesFocus
        ? hexToRgba(entityColor(nodeById.get(activeFocus)?.type, dark), alpha)
        : dark
          ? `rgba(148, 163, 184, ${alpha})`
          : `rgba(71, 85, 105, ${alpha})`;
      ctx.lineWidth = (touchesFocus ? 1.7 : 0.85) / Math.sqrt(Math.max(scale, 0.5));

      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      if (layoutMode === 'corona') {
        const mx = (a.x + b.x) * 0.42;
        const my = (a.y + b.y) * 0.42;
        ctx.quadraticCurveTo(mx, my, b.x, b.y);
      } else if (layoutMode === 'tree') {
        const midY = (a.y + b.y) / 2;
        ctx.bezierCurveTo(a.x, midY, b.x, midY, b.x, b.y);
      } else {
        ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();
    }

    // Draw Nodes
    const labelCandidates = [];
    for (const n of nodes) {
      const col = entityColor(n.type, dark);
      const isSelected = n.id === selectedId;
      const isHovered = n.id === hoveredId;
      const isNb = focusNeighbors?.has(n.id);
      const isQueryMatch = q && String(n.name || '').toLowerCase().includes(q);
      const dimmed = activeFocus && !isSelected && !isHovered && !isNb;

      const r = n._r * (isSelected || isHovered ? 1.24 : 1);

      // Nebula halo for hubs or focused nodes
      if (n._deg >= 12 || isSelected || isHovered || isQueryMatch) {
        const haloR = r * (isSelected || isHovered ? 3.2 : 2.35);
        const halo = ctx.createRadialGradient(n.x, n.y, r * 0.2, n.x, n.y, haloR);
        halo.addColorStop(0, hexToRgba(col, dimmed ? 0.08 : isSelected || isHovered ? 0.42 : 0.24));
        halo.addColorStop(1, hexToRgba(col, 0));
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(n.x, n.y, haloR, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.fillStyle = dimmed ? hexToRgba(col, 0.22) : col;
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fill();

      if (isSelected || isHovered || isQueryMatch) {
        ctx.strokeStyle = dark ? '#ffffff' : '#0f172a';
        ctx.lineWidth = (isSelected ? 2.2 : 1.5) / Math.sqrt(Math.max(scale, 0.6));
        ctx.stroke();
      } else if (dark && !dimmed) {
        // Subtle bright star core
        ctx.fillStyle = 'rgba(255,255,255,0.45)';
        ctx.beginPath();
        ctx.arc(n.x - r * 0.25, n.y - r * 0.25, Math.max(1, r * 0.28), 0, Math.PI * 2);
        ctx.fill();
      }

      const priority =
        isSelected ? 1000 : isHovered ? 900 : isQueryMatch ? 750 : isNb ? 500 + n._deg : n._deg;
      const shouldLabel =
        isSelected ||
        isHovered ||
        isQueryMatch ||
        isNb ||
        n._deg >= 14 ||
        (scale >= 1.15 && n._deg >= 6) ||
        scale >= 1.85;
      if (shouldLabel && !dimmed) {
        labelCandidates.push({ n, r, priority, strong: isSelected || isHovered || isQueryMatch });
      }
    }

    // Draw non-overlapping labels in screen-space clarity
    labelCandidates.sort((a, b) => b.priority - a.priority);
    const placedBoxes = [];
    const fontSize = Math.max(10, Math.min(13, 11.5 / Math.pow(scale, 0.15)));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    for (const item of labelCandidates) {
      if (placedBoxes.length >= 42 && !item.strong) break;
      const { n, r, strong } = item;
      const text = String(n.name || '').length > 18 ? `${String(n.name).slice(0, 17)}…` : String(n.name || '');
      ctx.font = `${strong ? '600' : '500'} ${fontSize / scale}px "Segoe UI", "PingFang SC", sans-serif`;
      const tw = ctx.measureText(text).width;
      const th = (fontSize + 4) / scale;
      const lx = n.x;
      const ly = n.y + r + 3.5 / scale;
      const box = { x1: lx - tw / 2 - 4 / scale, y1: ly - 2 / scale, x2: lx + tw / 2 + 4 / scale, y2: ly + th };

      if (!strong && placedBoxes.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2))) {
        continue;
      }
      placedBoxes.push(box);

      if (strong) {
        ctx.fillStyle = dark ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.92)';
        const padX = 5 / scale;
        const padY = 2 / scale;
        ctx.fillRect(lx - tw / 2 - padX, ly - padY, tw + padX * 2, th + padY);
      }
      ctx.fillStyle = strong
        ? dark
          ? '#f8fafc'
          : '#0f172a'
        : dark
          ? 'rgba(226, 232, 240, 0.86)'
          : 'rgba(30, 41, 59, 0.86)';
      ctx.fillText(text, lx, ly);
    }

    ctx.restore();
  }

  // ── Pointer & Wheel Events ───────────────────────────────────────────────

  let dragging = false;
  let dragMoved = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let origTx = 0;
  let origTy = 0;

  function onPointerDown(ev) {
    if (ev.button !== 0) return;
    dragging = true;
    dragMoved = false;
    dragStartX = ev.clientX;
    dragStartY = ev.clientY;
    origTx = tx;
    origTy = ty;
    canvas.setPointerCapture?.(ev.pointerId);
  }

  function onPointerMove(ev) {
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;

    if (dragging) {
      const dx = ev.clientX - dragStartX;
      const dy = ev.clientY - dragStartY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragMoved = true;
      tx = origTx + dx;
      ty = origTy + dy;
      dirty = true;
      return;
    }

    const hit = hitTest(sx, sy);
    const nextHover = hit ? hit.id : null;
    if (nextHover !== hoveredId) {
      hoveredId = nextHover;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      dirty = true;
      onHoverNode?.(hit, sx, sy);
    } else if (hit) {
      onHoverNode?.(hit, sx, sy);
    }
  }

  function onPointerUp(ev) {
    if (!dragging) return;
    dragging = false;
    canvas.releasePointerCapture?.(ev.pointerId);
    if (!dragMoved) {
      const rect = canvas.getBoundingClientRect();
      const hit = hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
      selectedId = hit ? hit.id : null;
      dirty = true;
      onSelectNode?.(hit || null);
    }
  }

  function onPointerLeave() {
    if (hoveredId !== null) {
      hoveredId = null;
      dirty = true;
      onHoverNode?.(null, 0, 0);
    }
  }

  function onDoubleClick(ev) {
    const rect = canvas.getBoundingClientRect();
    const hit = hitTest(ev.clientX - rect.left, ev.clientY - rect.top);
    if (hit) {
      focusNode(hit.id);
      onSelectNode?.(hit);
    }
  }

  function onWheel(ev) {
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    const factor = ev.deltaY < 0 ? 1.14 : 1 / 1.14;
    const nextScale = Math.min(4.5, Math.max(0.22, scale * factor));
    const ratio = nextScale / scale;
    tx = sx - (sx - tx) * ratio;
    ty = sy - (sy - ty) * ratio;
    scale = nextScale;
    dirty = true;
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointerleave', onPointerLeave);
  canvas.addEventListener('dblclick', onDoubleClick);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
  if (ro && canvas.parentElement) ro.observe(canvas.parentElement);

  const mo = new MutationObserver(() => {
    dirty = true;
  });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  resize();
  rafId = requestAnimationFrame(draw);

  return {
    setData(newNodes, newEdges, { layout = layoutMode, query = '' } = {}) {
      nodes = (newNodes || []).map((n) => ({ ...n, x: 0, y: 0 }));
      edges = (newEdges || []).map((e) => ({ ...e }));
      highlightQuery = query || '';
      rebuildIndex();
      if (selectedId && !nodeById.has(selectedId)) selectedId = null;
      computeLayout(layout);
    },
    mergeSubgraph(neighbors, newEdges, focusId) {
      const center = nodeById.get(focusId);
      let addedCount = 0;
      const existingEdgeIds = new Set(edges.map((e) => e.id));
      for (const nb of neighbors || []) {
        if (!nodeById.has(nb.id)) {
          const ang = hashUnit(nb.id) * Math.PI * 2;
          const dist = 68 + hashUnit(nb.id + 'r') * 55;
          const item = {
            ...nb,
            degree: nb.degree || 2,
            x: (center?.x || 0) + Math.cos(ang) * dist,
            y: (center?.y || 0) + Math.sin(ang) * dist,
          };
          nodes.push(item);
          addedCount++;
        }
      }
      for (const e of newEdges || []) {
        if (!existingEdgeIds.has(e.id)) {
          edges.push({
            id: e.id,
            source: e.source,
            target: e.target,
            relation: e.relation || '',
          });
          existingEdgeIds.add(e.id);
        }
      }
      if (addedCount > 0 || (newEdges && newEdges.length > 0)) {
        rebuildIndex();
      }
      selectedId = focusId;
      dirty = true;
      return addedCount;
    },
    setLayout(mode) {
      computeLayout(mode);
    },
    setSelected(id) {
      selectedId = id || null;
      dirty = true;
    },
    setHighlightQuery(q) {
      highlightQuery = q || '';
      dirty = true;
    },
    zoomIn() {
      const next = Math.min(4.5, scale * 1.25);
      const ratio = next / scale;
      tx = width / 2 - (width / 2 - tx) * ratio;
      ty = height / 2 - (height / 2 - ty) * ratio;
      scale = next;
      dirty = true;
    },
    zoomOut() {
      const next = Math.max(0.22, scale / 1.25);
      const ratio = next / scale;
      tx = width / 2 - (width / 2 - tx) * ratio;
      ty = height / 2 - (height / 2 - ty) * ratio;
      scale = next;
      dirty = true;
    },
    fitView,
    focusNode,
    destroy() {
      destroyed = true;
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      mo?.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('dblclick', onDoubleClick);
      canvas.removeEventListener('wheel', onWheel);
    },
  };
}
