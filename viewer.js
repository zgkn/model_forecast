// folium emits this block before it creates the map, so wait for page load
window.addEventListener("load", function () {
  var map = __MAP__;
  var M = __MANIFEST__;
  var G = M.grid, NX = G.nlon, NY = G.nlat, N = NX * NY;
  var LAT_N = G.lat0, LAT_S = G.lat0 - (NY - 1) * G.d;
  var LON_W = G.lon0, LON_E = G.lon0 + (NX - 1) * G.d;
  var KT = 1.943844;                    // m/s -> knots
  var MIN_ARROW_PX = 22;                // thin the arrows out below this spacing
  var PLAY_MS = 450;
  var RAD = Math.PI / 180;
  var CDD_LEVELS = [5, 10, 15];

  var el = function (id) { return document.getElementById(id); };
  function lvl(l) { return l === "sfc" ? "10 m" : l + " hPa"; }     // wind levels are pressures in hPa, or "sfc" for the 10 m wind
  var models = Object.keys(M.models);
  var state = { accDays: 3, view: "map", lastShade: {}, model: models[0], t: 0, day: null, shade: "speed" + M.levels[0], prevShade: null,
                level: M.levels[0], style: "arrows" };
  var timer = null;

  ["wv-top", "wv-bottom", "wv-legend", "wv-sg"].forEach(function (id) {
    L.DomEvent.disableClickPropagation(el(id));
    L.DomEvent.disableScrollPropagation(el(id));
  });

  function cddOf(m) { return M.models[m].cdd; }
  function inCdd() { return state.shade === "cdd"; }
  function noFlow() { return inCdd() || (!!M.models[state.model].shading && !M.models[state.model].flowFrom); }   // no wind with these layers
  models.forEach(function (m) { if (cddOf(m)) M.models[m].files.cdd = cddOf(m).files.cdd; });

  // ---- data loading: one binary file per model and variable, fetched on demand -----------------
  var pending = {};   // "model/name" -> Promise
  var arrays = {};    // "model/name" -> typed array once loaded

  function gunzip(buf) {
    var b = new Uint8Array(buf);
    if (b[0] !== 0x1f || b[1] !== 0x8b) return Promise.resolve(buf);   // server already decoded it
    return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  }

  function load(model, name) {
    var key = model + "/" + name;
    if (!pending[key]) {
      var url = M.models[model].files[name];
      pending[key] = fetch(url)
        .then(function (r) { if (!r.ok) throw new Error(r.status + " " + url); return r.arrayBuffer(); })
        .then(gunzip)
        .then(function (buf) {
          arrays[key] = name.indexOf("uv") === 0 ? new Int16Array(buf) : name === "rain" ? new Uint16Array(buf) : new Uint8Array(buf);
          return arrays[key];
        });
      pending[key].catch(function () { delete pending[key]; });
    }
    return pending[key];
  }

  function shadeKind() { return state.shade.indexOf("speed") === 0 ? "speed" : state.shade === "rain" ? "rain" : state.shade === "cdd" ? "cdd" : state.shade.indexOf("aod") === 0 ? "aod" : state.shade === "accum" ? "accum" : state.shade.indexOf("conv") === 0 ? "conv" : "rh"; }
  function shadeFile() { return state.shade === "rh" ? "rh" + M.rhLevel : state.shade === "accum" ? "rain" : state.shade; }
  function neededFiles() {                  // [model, file] pairs for the current frame
    var m = state.model, f;
    if (inCdd()) return [[m, "cdd"]];
    f = state.shade.indexOf("aod") === 0 ? [[m, state.shade]] : [[m, shadeFile().replace(/^(speed|conv)/, "uv")]];
    if (state.style !== "off" && !noFlow()) f.push([flowModel(), "uv" + state.level]);
    return f.filter(function (a, i) { return f.findIndex(function (b) { return b[0] === a[0] && b[1] === a[1]; }) === i; });
  }
  function get(name) { return arrays[state.model + "/" + name]; }

  // CAMS has no wind of its own: it borrows the flow of another model at the same valid time
  function flowModel() { return M.models[state.model].flowFrom || state.model; }
  function flowIdx() {                      // frame of the flow model valid at the current time, or -1
    var fm = flowModel();
    if (fm === state.model) return state.t;
    return M.models[fm].valid.indexOf(M.models[state.model].valid[state.t]);
  }
  function flowArr() { return arrays[flowModel() + "/uv" + state.level]; }
  function flowBase() { var i = flowIdx(); return i < 0 ? -1 : i * 2 * N; }

  // ---- colour lookup tables ---------------------------------------------------------------------
  var LUTS = {};
  function lut(kind) {
    if (LUTS[kind]) return LUTS[kind];
    var P = M.palettes[kind], vmax = { speed: 150, rain: 300, rh: 100, cdd: 40, aod: 6, accum: 400, conv: 40 }[kind], scale = { speed: 4, rain: 10, rh: 4, cdd: 1, aod: 100, accum: 2, conv: 4 }[kind];
    var off = kind === "conv" ? CONV_OFF : 0;                // the convergence field is shifted by CONV_OFF so that negative values index the table
    var n = Math.ceil(vmax * scale) + 1, t = new Uint32Array(n);
    var rgba = P.colors.map(function (c, i) {
      var r = parseInt(c.substr(1, 2), 16), g = parseInt(c.substr(3, 2), 16), b = parseInt(c.substr(5, 2), 16);
      return ((Math.round(P.alpha[i] * 255) << 24) | (b << 16) | (g << 8) | r) >>> 0;
    });
    for (var i = 0; i < n; i++) {
      var v = i / scale - off, k = 0;
      while (k < P.edges.length && v >= P.edges[k]) k++;
      t[i] = rgba[k];
    }
    return (LUTS[kind] = { t: t, scale: scale, n: n });
  }

  // ---- canvas layers inside leaflet panes ----------------------------------------------------------
  function canvasLayer(pane, z) {
    map.createPane(pane);
    var p = map.getPane(pane);
    p.style.zIndex = z; p.style.pointerEvents = "none";
    var c = document.createElement("canvas");
    c.style.position = "absolute";
    p.appendChild(c);
    return {
      canvas: c,
      begin: function () {                  // canvas stays aligned with the map container; draw in container px
        var s = map.getSize(), d = window.devicePixelRatio || 1;
        if (c.width !== Math.round(s.x * d) || c.height !== Math.round(s.y * d)) {
          c.width = Math.round(s.x * d); c.height = Math.round(s.y * d);
          c.style.width = s.x + "px"; c.style.height = s.y + "px";
        }
        L.DomUtil.setPosition(c, map.containerPointToLayerPoint([0, 0]));
        var ctx = c.getContext("2d");
        ctx.setTransform(d, 0, 0, d, 0, 0);
        ctx.clearRect(0, 0, s.x, s.y);
        return ctx;
      }
    };
  }
  var shadeLayer = canvasLayer("wv-shade", 410);
  map.createPane("wv-coast"); map.getPane("wv-coast").style.zIndex = 420;
  map.createPane("wv-cdd"); map.getPane("wv-cdd").style.zIndex = 470;     // dry-spell outlines (clickable): above the time-series areas (460), which would take their clicks
  var flowLayer = canvasLayer("wv-flow", 450);

  fetch("data/coastlines.json").then(function (r) { return r.json(); }).then(function (gj) {
    L.geoJSON(gj, { pane: "wv-coast", interactive: false,
      style: { color: "#1a1a19", weight: 1, opacity: 0.7, fill: false } }).addTo(map);
  });

  // ---- shading: raster rendered from the grid (bilinear, 4x oversampled, mercator rows) --------------
  var S = 4, OW = (NX - 1) * S;
  function merc(lat) { return Math.log(Math.tan(Math.PI / 4 + lat * RAD / 2)); }
  var yN = merc(LAT_N), yS = merc(LAT_S);
  var OH = Math.round(OW * (yN - yS) / ((LON_E - LON_W) * RAD));
  var colI = new Int32Array(OW), colF = new Float32Array(OW), rowI = new Int32Array(OH), rowF = new Float32Array(OH);
  (function () {
    for (var x = 0; x < OW; x++) {
      var gx = (x + 0.5) / OW * (NX - 1), c0 = Math.min(Math.floor(gx), NX - 2);
      colI[x] = c0; colF[x] = gx - c0;
    }
    for (var y = 0; y < OH; y++) {
      var lat = (2 * Math.atan(Math.exp(yN - (y + 0.5) / OH * (yN - yS))) - Math.PI / 2) / RAD;
      var gy = Math.min(Math.max((LAT_N - lat) / G.d, 0), NY - 1.000001), r0 = Math.floor(gy);
      rowI[y] = r0; rowF[y] = gy - r0;
    }
  })();
  var off = document.createElement("canvas");
  off.width = OW; off.height = OH;
  var offCtx = off.getContext("2d"), offImg = offCtx.createImageData(OW, OH), offPx = new Uint32Array(offImg.data.buffer);

  // consecutive dry days: one flat-coloured block per grid cell, bounds on the cell EDGES, so the
  // raster matches the outlines (and no NaN ocean cell bleeds into the coast through interpolation)
  var CS = 4, cOW = NX * CS, cLatN = LAT_N + G.d / 2, cLatS = LAT_S - G.d / 2;
  var cYN = merc(cLatN), cYS = merc(cLatS);
  var cOH = Math.round(cOW * (cYN - cYS) / (NX * G.d * RAD));
  var cRow = new Int32Array(cOH);
  for (var cy = 0; cy < cOH; cy++) {
    var clat = (2 * Math.atan(Math.exp(cYN - (cy + 0.5) / cOH * (cYN - cYS))) - Math.PI / 2) / RAD;
    cRow[cy] = Math.min(Math.max(Math.floor((cLatN - clat) / G.d), 0), NY - 1);
  }
  var cOff = document.createElement("canvas");
  cOff.width = cOW; cOff.height = cOH;
  var cCtx = cOff.getContext("2d"), cImg = cCtx.createImageData(cOW, cOH), cPx = new Uint32Array(cImg.data.buffer);

  var field = new Float32Array(N);
  var shadeSrc = null;                       // {canvas, bounds} of the last rendered raster

  // wind convergence = minus the horizontal divergence of the wind on the sphere,
  //   div = du/dx + dv/dy - v tan(lat) / R,  with centred differences over two grid steps (one-sided at the edges),
  // in 1e-5 per second, then smoothed with a 3 x 3 binomial filter; stored in `field` shifted by CONV_OFF
  var CONV_OFF = 20, R_EARTH = 6.371e6, convTmp = new Float32Array(N);
  function convergence(uv, base) {
    var dy = R_EARTH * G.d * RAD, i, j, k;
    for (i = 0; i < NY; i++) {
      var lat = (LAT_N - i * G.d) * RAD, dx = R_EARTH * Math.cos(lat) * G.d * RAD, tn = Math.tan(lat) / R_EARTH;
      var iN = i > 0 ? i - 1 : i, iS = i < NY - 1 ? i + 1 : i;                // rows run from north to south
      for (j = 0; j < NX; j++) {
        var jW = j > 0 ? j - 1 : j, jE = j < NX - 1 ? j + 1 : j;
        k = i * NX + j;
        var dudx = (uv[base + i * NX + jE] - uv[base + i * NX + jW]) * 0.1 / ((jE - jW) * dx);
        var dvdy = (uv[base + N + iN * NX + j] - uv[base + N + iS * NX + j]) * 0.1 / ((iS - iN) * dy);
        convTmp[k] = -(dudx + dvdy - uv[base + N + k] * 0.1 * tn) * 1e5;
      }
    }
    for (i = 0; i < NY; i++) {                                                  // smooth along the rows ...
      for (j = 0; j < NX; j++) {
        k = i * NX + j;
        field[k] = (convTmp[k - (j > 0 ? 1 : 0)] + 2 * convTmp[k] + convTmp[k + (j < NX - 1 ? 1 : 0)]) / 4;
      }
    }
    for (i = 0; i < NY; i++) {                                                  // ... then down the columns
      var a = (i > 0 ? i - 1 : i) * NX, c = (i < NY - 1 ? i + 1 : i) * NX;
      for (j = 0; j < NX; j++) convTmp[i * NX + j] = (field[a + j] + 2 * field[i * NX + j] + field[c + j]) / 4;
    }
    for (k = 0; k < N; k++) field[k] = convTmp[k] + CONV_OFF;
  }

  function accWindow() {                   // rolling window of state.accDays days that ends at the shown step
    var d = M.models[state.model], e = state.t, endS = d.valid[e], startS = endS - state.accDays * 86400, i0 = 0;
    while (i0 <= e && d.valid[i0] <= startS) i0++;           // first step whose interval ends after the window start
    var have = endS - d.valid[0];
    return { i0: Math.max(i0, 1), e: e, startS: startS, endS: endS, have: have, partial: have < state.accDays * 86400 };
  }

  function fillField() {                    // shading variable in display units for the current frame
    var kind = shadeKind(), i;
    if (kind === "conv") {
      convergence(get(shadeFile().replace(/^conv/, "uv")), state.t * 2 * N);
    } else if (kind === "speed") {
      var uv = get(shadeFile().replace(/^speed/, "uv")), b = state.t * 2 * N, k = 0.1 * KT;
      for (i = 0; i < N; i++) field[i] = Math.hypot(uv[b + i], uv[b + N + i]) * k;
    } else if (kind === "accum") {          // rain summed over the rolling window (the file holds 0.1 mm per model interval)
      var rn = get("rain"), w = accWindow();
      field.fill(0);
      for (var st = w.i0; st <= w.e; st++) { var ro = st * N; for (i = 0; i < N; i++) field[i] += rn[ro + i]; }
      for (i = 0; i < N; i++) field[i] *= 0.1;
    } else if (kind === "cdd") {
      var c = get("cdd"), o = state.day * N;
      for (i = 0; i < N; i++) field[i] = c[o + i] === 255 ? NaN : c[o + i];
    } else {
      var a = get(shadeFile()), s = kind === "rain" ? 0.1 : kind === "aod" ? 0.02 : 1, o2 = state.t * N;
      for (i = 0; i < N; i++) field[i] = a[o2 + i] * s;
    }
  }

  function renderShade() {
    var kind = shadeKind(), L_ = lut(kind), T = L_.t, sc = L_.scale, nmax = L_.n - 1;
    fillField();
    if (kind === "cdd") {
      for (var y2 = 0; y2 < cOH; y2++) {
        var ro = cRow[y2] * NX, o2 = y2 * cOW;
        for (var x2 = 0; x2 < cOW; x2++) {
          var v2 = field[ro + ((x2 / CS) | 0)] * sc;           // NaN (not land) -> class 0, transparent
          cPx[o2 + x2] = T[(v2 > nmax ? nmax : v2) | 0];
        }
      }
      cCtx.putImageData(cImg, 0, 0);
      shadeSrc = { canvas: cOff, bounds: [[cLatS, LON_W - G.d / 2], [cLatN, LON_E + G.d / 2]] };
      return;
    }
    for (var y = 0; y < OH; y++) {
      var r0 = rowI[y] * NX, r1 = r0 + NX, fy = rowF[y], gy = 1 - fy, o = y * OW;
      for (var x = 0; x < OW; x++) {
        var c = colI[x], fx = colF[x];
        var top = field[r0 + c] * (1 - fx) + field[r0 + c + 1] * fx;
        var bot = field[r1 + c] * (1 - fx) + field[r1 + c + 1] * fx;
        var v = (top * gy + bot * fy) * sc;
        offPx[o + x] = T[v < 0 ? 0 : v > nmax ? nmax : v | 0];
      }
    }
    offCtx.putImageData(offImg, 0, 0);
    shadeSrc = { canvas: off, bounds: [[LAT_S, LON_W], [LAT_N, LON_E]] };
  }

  function drawShade() {
    var ctx = shadeLayer.begin();
    if (!shadeSrc) return;
    var nw = map.latLngToContainerPoint([shadeSrc.bounds[1][0], shadeSrc.bounds[0][1]]);
    var se = map.latLngToContainerPoint([shadeSrc.bounds[0][0], shadeSrc.bounds[1][1]]);
    ctx.imageSmoothingEnabled = shadeKind() !== "cdd";
    ctx.drawImage(shadeSrc.canvas, nw.x, nw.y, se.x - nw.x, se.y - nw.y);
  }

  // ---- flow: bilinear sampling of u/v (units of 0.1 m/s) ------------------------------------------------
  var su = 0, sv = 0;
  function sampleUV(arr, base, lon, lat) {
    var gx = (lon - LON_W) / G.d, gy = (LAT_N - lat) / G.d;
    if (gx < 0 || gy < 0 || gx > NX - 1 || gy > NY - 1) return false;
    var x0 = gx | 0, y0 = gy | 0;
    if (x0 >= NX - 1) x0 = NX - 2;
    if (y0 >= NY - 1) y0 = NY - 2;
    var fx = gx - x0, fy = gy - y0, i = base + y0 * NX + x0;
    var a = (1 - fx) * (1 - fy), b = fx * (1 - fy), c = (1 - fx) * fy, d = fx * fy;
    su = arr[i] * a + arr[i + 1] * b + arr[i + NX] * c + arr[i + NX + 1] * d;
    i += N;
    sv = arr[i] * a + arr[i + 1] * b + arr[i + NX] * c + arr[i + NX + 1] * d;
    return true;
  }

  function arrowPath(x, y, u, v) {          // u, v in m/s
    var sp = Math.hypot(u, v);
    if (sp < 0.5) return null;
    var len = 7 + Math.min(sp, 30) * 0.7;
    var a = Math.atan2(-v, u);               // mercator is conformal: screen angle = wind angle
    var dx = Math.cos(a) * len / 2, dy = Math.sin(a) * len / 2;
    var hx = x + dx, hy = y + dy, h = Math.min(5, len * 0.4), w = 2.6;
    var p = new Path2D();
    p.moveTo(x - dx, y - dy);
    p.lineTo(hx, hy);
    p.moveTo(hx - Math.cos(a) * h - Math.sin(a) * w, hy - Math.sin(a) * h + Math.cos(a) * w);
    p.lineTo(hx, hy);
    p.lineTo(hx - Math.cos(a) * h + Math.sin(a) * w, hy - Math.sin(a) * h - Math.cos(a) * w);
    return p;
  }

  function strokeHalo(ctx, paths, dark) {
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.strokeStyle = "rgba(255,255,255,0.8)"; ctx.lineWidth = 3.4;
    paths.forEach(function (p) { ctx.stroke(p); });
    ctx.strokeStyle = dark; ctx.lineWidth = 1.3;
    paths.forEach(function (p) { ctx.stroke(p); });
  }

  function drawArrows(ctx, uv) {
    var size = map.getSize(), b = flowBase();
    var pxPerStep = G.d * 256 * Math.pow(2, map.getZoom()) / 360;
    var k = Math.max(1, Math.ceil(MIN_ARROW_PX / pxPerStep)), paths = [];
    for (var i = 0; i < NY; i += k) {
      for (var j = 0; j < NX; j += k) {
        var pt = map.latLngToContainerPoint([LAT_N - i * G.d, LON_W + j * G.d]);
        if (pt.x < -20 || pt.y < -20 || pt.x > size.x + 20 || pt.y > size.y + 20) continue;
        var p = arrowPath(pt.x, pt.y, uv[b + i * NX + j] / 10, uv[b + N + i * NX + j] / 10);
        if (p) paths.push(p);
      }
    }
    strokeHalo(ctx, paths, "#1a1a19");
  }

  // streamlines: integrated in screen space (so the density is even at every zoom) in leaflet layer
  // coordinates, so the cached lines move with the map while panning; recomputed when the view settles.
  var streams = null;
  var CELL = 11, STEP_PX = 2.5, MAX_STEPS = 260, MARGIN = 120, MIN_SPEED = 3;   // speeds in 0.1 m/s

  function computeStreams() {
    var uv = flowArr(), base = flowBase();
    if (!uv || base < 0) { streams = null; return; }
    var size = map.getSize(), z = map.getZoom(), world = 256 * Math.pow(2, z), org = map.getPixelOrigin();
    var tl = map.containerPointToLayerPoint([0, 0]);
    var x0 = tl.x - MARGIN, y0 = tl.y - MARGIN, W = size.x + 2 * MARGIN, H = size.y + 2 * MARGIN;
    var cols = Math.ceil(W / CELL), rows = Math.ceil(H / CELL), occ = new Uint8Array(cols * rows);

    function cellOf(x, y) {
      var cx = Math.floor((x - x0) / CELL), cy = Math.floor((y - y0) / CELL);
      return (cx < 0 || cy < 0 || cx >= cols || cy >= rows) ? -1 : cy * cols + cx;
    }
    var dx = 0, dy = 0;
    function dir(x, y) {                      // unit flow direction in screen space at layer point (x, y)
      var lon = (x + org.x) / world * 360 - 180;
      var lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + org.y) / world))) / RAD;
      if (!sampleUV(uv, base, lon, lat)) return false;
      var sp = Math.hypot(su, sv);
      if (sp < MIN_SPEED) return false;
      dx = su / sp; dy = -sv / sp;
      return true;
    }
    function integrate(x, y, sign, marked) {
      var out = [], last = cellOf(x, y);
      for (var n = 0; n < MAX_STEPS; n++) {
        if (!dir(x, y)) break;
        var h = sign * STEP_PX, mx = x + 0.5 * h * dx, my = y + 0.5 * h * dy;
        if (!dir(mx, my)) break;
        x += h * dx; y += h * dy;
        var c = cellOf(x, y);
        if (c < 0) break;
        if (c !== last) {
          if (occ[c]) break;
          occ[c] = 1; marked.push(c); last = c;
        }
        out.push(x, y);
      }
      return out;
    }

    var order = [];                           // seed cells, outermost ring first
    for (var i = 0; i < cols * rows; i++) order.push(i);
    var ring = function (c) { var cx = c % cols, cy = (c / cols) | 0; return Math.min(cx, cy, cols - 1 - cx, rows - 1 - cy); };
    order.sort(function (a, b) { return ring(a) - ring(b); });

    var lines = [], heads = [];
    for (var s = 0; s < order.length; s++) {
      var c0 = order[s];
      if (occ[c0]) continue;
      var sx = x0 + ((c0 % cols) + 0.5) * CELL, sy = y0 + (((c0 / cols) | 0) + 0.5) * CELL;
      if (!dir(sx, sy)) continue;
      var marked = [c0]; occ[c0] = 1;
      var fwd = integrate(sx, sy, 1, marked), bwd = integrate(sx, sy, -1, marked);
      if (fwd.length + bwd.length < 14) { marked.forEach(function (m) { occ[m] = 0; }); continue; }
      var pts = [];
      for (var k = bwd.length - 2; k >= 0; k -= 2) pts.push(bwd[k], bwd[k + 1]);
      pts.push(sx, sy);
      for (k = 0; k < fwd.length; k++) pts.push(fwd[k]);
      lines.push(pts);
      var m = (pts.length / 4 | 0) * 2;       // arrow head at the middle, pointing downstream
      heads.push(pts[m], pts[m + 1], Math.atan2(pts[m + 3] - pts[m + 1], pts[m + 2] - pts[m]));
    }
    streams = { lines: lines, heads: heads };
  }

  function drawStreams(ctx) {
    if (!streams) return;
    var tl = map.containerPointToLayerPoint([0, 0]);
    ctx.save();
    ctx.translate(-tl.x, -tl.y);
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    var path = new Path2D(), tri = new Path2D(), i;
    streams.lines.forEach(function (p) {
      path.moveTo(p[0], p[1]);
      for (var k = 2; k < p.length; k += 2) path.lineTo(p[k], p[k + 1]);
    });
    for (i = 0; i < streams.heads.length; i += 3) {
      var x = streams.heads[i], y = streams.heads[i + 1], a = streams.heads[i + 2], c = Math.cos(a), s = Math.sin(a);
      tri.moveTo(x + 4.5 * c, y + 4.5 * s);
      tri.lineTo(x - 3 * c - 2.6 * s, y - 3 * s + 2.6 * c);
      tri.lineTo(x - 3 * c + 2.6 * s, y - 3 * s - 2.6 * c);
      tri.closePath();
    }
    ctx.strokeStyle = "rgba(255,255,255,0.7)"; ctx.lineWidth = 2.8; ctx.stroke(path);
    ctx.strokeStyle = "#1a1a19"; ctx.lineWidth = 0.9; ctx.stroke(path);
    ctx.fillStyle = "#1a1a19"; ctx.fill(tri);
    ctx.restore();
  }

  function drawFlow() {
    var ctx = flowLayer.begin();
    if (state.style === "off" || noFlow()) return;     // wind has no meaning on the dry-day axis
    var uv = flowArr();
    if (!uv || flowBase() < 0) return;
    if (state.style === "arrows") drawArrows(ctx, uv); else drawStreams(ctx);
  }

  // ---- scheduling -----------------------------------------------------------------------------------------
  var q = { draw: false, streams: false };
  function schedule(recomputeStreams) {
    if (recomputeStreams) q.streams = true;
    if (q.draw) return;
    q.draw = true;
    requestAnimationFrame(function () {
      q.draw = false;
      if (q.streams) { q.streams = false; if (state.style === "streams" && !noFlow()) computeStreams(); }
      drawShade(); drawFlow();
    });
  }
  map.on("move resize", function () { schedule(false); });
  map.on("moveend zoomend", function () { schedule(true); });
  map.on("zoomstart", function () { shadeLayer.canvas.style.visibility = flowLayer.canvas.style.visibility = "hidden"; });
  map.on("zoomend", function () { shadeLayer.canvas.style.visibility = flowLayer.canvas.style.visibility = "visible"; });

  // ---- dry-spell outlines (>= 5 / 10 / 15 days), one layer group per model ---------------------------------------
  var OUTLINE = { 5: { weight: 1.3, dashArray: "5 4" }, 10: { weight: 1.7 }, 15: { weight: 3 } };
  var regionLayers = {};                    // model -> Promise<{level: L.GeoJSON}>

  function dayLabel(iso, opts) {
    return new Date(iso + "T00:00:00Z").toLocaleDateString("en-GB", Object.assign({ timeZone: "UTC" }, opts));
  }

  function regionsFor(model) {
    var c = cddOf(model);
    if (!c) return Promise.resolve(null);
    if (!regionLayers[model]) {
      regionLayers[model] = fetch(c.files.regions).then(function (r) { return r.json(); }).then(function (gj) {
        var out = {};
        CDD_LEVELS.forEach(function (lv) {
          out[lv] = L.geoJSON(gj, {
            pane: "wv-cdd",
            filter: function (f) { return f.properties.level === lv; },
            style: Object.assign({ color: "#1a1a19", opacity: 0.95, fill: true, fillOpacity: 0 }, OUTLINE[lv]),
            onEachFeature: function (f, layer) {
              var p = f.properties, km2 = Number(p.area.split(" ")[0]).toLocaleString("en-GB");
              layer.bindPopup("<b>≥ " + lv + " consecutive dry days</b><br>Earliest: " +
                dayLabel(p.earliest, { weekday: "short", day: "2-digit", month: "short" }) +
                "<br>Peak: " + p.peak + "<br>Area: " + km2 + " km²",
                { autoPanPaddingTopLeft: [20, 170], autoPanPaddingBottomRight: [20, 110] });
            }
          });
        });
        return out;
      });
      regionLayers[model].catch(function () { delete regionLayers[model]; });
    }
    return regionLayers[model];
  }

  function syncOutlines() {
    Object.keys(regionLayers).forEach(function (m) {
      regionLayers[m].then(function (layers) { CDD_LEVELS.forEach(function (lv) { map.removeLayer(layers[lv]); }); });
    });
    if (!inCdd()) return;
    var m = state.model;
    regionsFor(m).then(function (layers) {
      if (!layers || m !== state.model || !inCdd()) return;
      CDD_LEVELS.forEach(function (lv) {
        var box = document.querySelector('#wv-cdd-controls input[data-level="' + lv + '"]');
        if (box && box.checked) layers[lv].addTo(map);
      });
    });
  }

  // ---- labels, legend, readout ----------------------------------------------------------------------------------
  function fmt(sec, opts) {
    return new Date(sec * 1000).toLocaleString("en-GB", Object.assign({ timeZone: "UTC", hour12: false }, opts)).replace(",", "");
  }
  function validLabel(m, t) {
    var d = M.models[m];
    return fmt(d.valid[t], { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) +
      " UTC · +" + d.steps[t] + " h";
  }
  function shortLabel(m, t) {
    return fmt(M.models[m].valid[t], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) + "Z";
  }

  function legendTitle() {
    var kind = shadeKind();
    if (kind === "speed") return "Wind speed at " + lvl(state.shade.replace("speed", "")) + " (knots)";
    if (kind === "conv") return "Wind convergence at " + lvl(state.shade.replace("conv", "")) + " (10\u207b\u2075 s\u207b\u00b9)";
    if (kind === "rh") return "Relative humidity at " + M.rhLevel + " hPa (%)";
    if (kind === "cdd") return "Consecutive dry days: longest spell so far";
    if (kind === "aod") return (state.shade === "aodom" ? "Organic matter aerosol" : "Total aerosol") + " optical depth at 550 nm (CAMS)";
    if (kind === "accum") {
      var w = accWindow();
      return w.partial ? "Rain accumulated over the first " + Math.round(w.have / 3600) + " h (mm)" :
        "Rain accumulated over " + state.accDays + (state.accDays === 1 ? " day" : " days") + " (mm)";
    }
    var iv = M.models[state.model].interval[state.t];
    return iv ? "Rain in the preceding " + iv + " h (mm)" : "Rain (none at +0 h)";
  }
  function drawLegend() {
    var kind = shadeKind(), P = M.palettes[kind], bar = el("wv-legend-bar"), ticks = el("wv-legend-ticks");
    el("wv-legend-title").textContent = legendTitle();
    var note = el("wv-legend-note");
    note.hidden = kind !== "cdd" && kind !== "aod" && kind !== "accum" && kind !== "conv";
    if (kind === "conv") note.textContent = "Blue: convergence, brown: divergence. Differences over 0.5\u00b0, smoothed over 3 \u00d7 3 cells.";
    if (kind === "aod") note.textContent = "Generated using Copernicus Atmosphere Monitoring Service information.";
    if (kind === "accum") {
      var aw = accWindow(), span = fmt(Math.max(aw.startS, M.models[state.model].valid[0]), { day: "2-digit", month: "short", hour: "2-digit" }) + "Z \u2192 " +
        fmt(aw.endS, { day: "2-digit", month: "short", hour: "2-digit" }) + "Z";
      note.textContent = "Window " + span + (aw.partial ? ". Only " + Math.round(aw.have / 3600) + " h of forecast so far; " + state.accDays + " d asked for." : ".");
    }
    if (kind === "cdd") {
      note.textContent = "Days under " + cddOf(state.model).dryMm + " mm (UTC), counted from the first forecast day. " +
        "Outlines: ≥ 5 d dashed, ≥ 10 d thin, ≥ 15 d thick.";
    }
    if (bar.dataset.kind !== kind) {
      bar.dataset.kind = kind;
      bar.innerHTML = ""; ticks.innerHTML = "";
      P.colors.forEach(function (c) {
        var d = document.createElement("span"); d.style.background = c; bar.appendChild(d);
      });
      P.edges.forEach(function (v, i) {
        if (P.ticks && P.ticks.indexOf(v) < 0) return;
        var t = document.createElement("span");
        t.textContent = P.ticks && v === P.edges[P.edges.length - 1] ? v + "+" : v;
        t.style.left = ((i + 1) / P.colors.length * 100) + "%";
        ticks.appendChild(t);
      });
    }
  }

  var ro = el("wv-readout");
  map.on("mousemove", function (e) {
    var parts = [Math.abs(e.latlng.lat).toFixed(1) + "°" + (e.latlng.lat < 0 ? "S" : "N") + " " +
      e.latlng.lng.toFixed(1) + "°E"];
    var gx = (e.latlng.lng - LON_W) / G.d, gy = (LAT_N - e.latlng.lat) / G.d;
    var inside = gx >= -0.5 && gy >= -0.5 && gx <= NX - 0.5 && gy <= NY - 0.5;
    if (inCdd()) {
      if (shadeSrc && inside) {
        var c = field[Math.min(NY - 1, Math.max(0, Math.round(gy))) * NX + Math.min(NX - 1, Math.max(0, Math.round(gx)))];
        parts.push(isNaN(c) ? "not land" : "longest dry spell so far: " + c + " days");
      }
    } else {
      var shadeArr = get(shadeFile().replace(/^(speed|conv)/, "uv")) || get(shadeFile());
      var uv = noFlow() ? null : flowArr();
      if (uv && flowBase() >= 0 && state.style !== "off" && sampleUV(uv, flowBase(), e.latlng.lng, e.latlng.lat)) {
        var kt = Math.hypot(su, sv) * 0.1 * KT, from = (270 - Math.atan2(sv, su) / RAD + 360) % 360;
        parts.push(lvl(state.level) + " " + (flowModel() === state.model ? "" : M.models[flowModel()].label + " ") + "wind " + kt.toFixed(0) + " kt from " + String(Math.round(from) % 360).padStart(3, "0") + "°");
      }
      if (shadeArr && shadeSrc && state.shade !== "speed" + state.level && gx >= 0 && gy >= 0 && gx <= NX - 1 && gy <= NY - 1) {
        var v = field[Math.round(gy) * NX + Math.round(gx)];
        parts.push(state.shade.indexOf("conv") === 0 ? "convergence " + (v - CONV_OFF).toFixed(1) + " \u00d7 10\u207b\u2075 s\u207b\u00b9 at " + lvl(state.shade.replace("conv", "")) :
          state.shade.indexOf("speed") === 0 ? lvl(state.shade.replace("speed", "")) + " wind " + v.toFixed(0) + " kt" :
          state.shade === "rain" ? v.toFixed(1) + " mm" : state.shade === "accum" ? v.toFixed(0) + " mm in " + (accWindow().partial ? "the first " + Math.round(accWindow().have / 3600) + " h" : state.accDays + " d") : state.shade.indexOf("aod") === 0 ? (state.shade === "aodom" ? "organic matter AOD " : "AOD ") + v.toFixed(2) : "RH " + v.toFixed(0) + "%");
      }
    }
    ro.textContent = parts.join(" · "); ro.hidden = false;
  });
  map.on("mouseout", function () { ro.hidden = true; });

  // ---- time axis: forecast steps, or UTC days when the dry-day layer is shown -------------------------------------------
  var slider = el("wv-slider"), status = el("wv-status"), token = 0;

  function axisLen() { return inCdd() ? cddOf(state.model).dates.length : M.models[state.model].steps.length; }
  function axisIdx() { return inCdd() ? state.day : state.t; }
  function nearest(values, target) {
    var best = 0;
    values.forEach(function (v, i) { if (Math.abs(v - target) < Math.abs(values[best] - target)) best = i; });
    return best;
  }
  function dayMs(iso) { return Date.parse(iso + "T00:00:00Z"); }

  function timeLabel() {
    if (inCdd()) {
      var c = cddOf(state.model), n = c.dates.length;
      return "Dry spells through " + dayLabel(c.dates[state.day], { weekday: "short", day: "2-digit", month: "short" }) +
        " (UTC day " + (state.day + 1) + " of " + n + ")";
    }
    return validLabel(state.model, state.t);
  }
  function flowNote() {                    // which model's wind is drawn on a tab that has none of its own
    if (!M.models[state.model].flowFrom || state.style === "off") return "";
    var f = M.models[flowModel()];
    return " · " + lvl(state.level) + " wind: " + f.label + " " + fmt(f.run, { day: "2-digit", month: "short", hour: "2-digit" }) + "Z run" +
      (flowIdx() < 0 ? " (not available at this time)" : "");
  }
  function updateAxis() {
    var d = M.models[state.model], n = axisLen();
    slider.max = n - 1; slider.value = axisIdx();
    if (inCdd()) {
      var c = cddOf(state.model);
      el("wv-first").textContent = dayLabel(c.dates[0], { day: "2-digit", month: "short" });
      el("wv-last").textContent = dayLabel(c.dates[n - 1], { day: "2-digit", month: "short" });
      el("wv-run").textContent = d.long + " · CDD from run " +
        fmt(c.run, { day: "2-digit", month: "short", hour: "2-digit" }) + " UTC";
    } else {
      el("wv-first").textContent = shortLabel(state.model, 0);
      el("wv-last").textContent = shortLabel(state.model, n - 1);
      el("wv-run").textContent = d.long + " · run " + fmt(d.run, { day: "2-digit", month: "short", hour: "2-digit" }) + " UTC" + flowNote();
    }
  }

  function setStatus(msg) { status.textContent = msg || ""; status.hidden = !msg; }

  function refresh() {                      // make sure the needed files are loaded, then render
    var names = neededFiles(), tk = ++token;
    drawLegend(); updateAxis();
    el("wv-valid").textContent = timeLabel();
    sgUpdate();
    var missing = names.filter(function (a) { return !arrays[a[0] + "/" + a[1]]; });
    if (!missing.length) return render();
    setStatus("Loading…");
    Promise.all(missing.map(function (a) { return load(a[0], a[1]); })).then(function () {
      if (tk !== token) return;
      setStatus(""); render();
    }).catch(function (err) { if (tk === token) setStatus("Could not load data: " + err.message); });
  }

  function render() {
    renderShade();
    schedule(true);
  }

  function setFrame(i) {
    i = Math.max(0, Math.min(axisLen() - 1, i));
    if (inCdd()) state.day = i; else state.t = i;
    refresh();
  }

  function syncControls() {
    var cdd = inCdd(), noWind = noFlow();
    el("wv-level").disabled = noWind;
    document.querySelectorAll("#wv-style button").forEach(function (b) { b.disabled = noWind; });
    el("wv-cdd-controls").hidden = !cdd;
    el("wv-acc-controls").hidden = state.shade !== "accum";
    if (cdd && cddOf(state.model)) el("wv-nc").href = cddOf(state.model).files.nc;
    var opt = shadeSel.querySelector('option[value="cdd"]');
    if (opt) opt.disabled = !cddOf(state.model);
    syncOutlines();
  }

  // each model offers its own shadings (CAMS only has its AOD); the choice is remembered per kind of model
  function shadeGroup(m) { return M.models[m].shading ? "own" : "nwp"; }
  function shadeOptionsFor(model) {
    var d = M.models[model];
    if (d.shading) return d.shading.map(function (o) { return [o.value, o.label]; });
    var o = M.levels.map(function (l) { return ["speed" + l, "Wind speed " + lvl(l)]; });
    M.levels.forEach(function (l) { o.push(["conv" + l, "Wind convergence " + lvl(l)]); });
    o.push(["rain", "Rain"], ["accum", "Accumulated rain"], ["rh", "Relative humidity " + M.rhLevel + " hPa"]);
    if (cddOf(model)) o.push(["cdd", "Consecutive dry days"]);
    return o;
  }
  function rebuildShadeOptions() {
    var opts = shadeOptionsFor(state.model);
    shadeSel.innerHTML = "";
    opts.forEach(function (o) { shadeSel.add(new Option(o[1], o[0])); });
    if (!opts.some(function (o) { return o[0] === state.shade; })) state.shade = opts[0][0];
    shadeSel.value = state.shade;
  }

  function setModel(key) {
    var prevModel = state.model;
    var prevT = M.models[prevModel].valid[state.t];
    var prevDay = inCdd() && state.day != null ? dayMs(cddOf(prevModel).dates[state.day]) : null;
    var wasCdd = inCdd();
    if (shadeGroup(prevModel) !== shadeGroup(key)) {
      state.lastShade[shadeGroup(prevModel)] = state.shade;
      if (state.lastShade[shadeGroup(key)]) state.shade = state.lastShade[shadeGroup(key)];
    }
    state.model = key;
    var d = M.models[key];
    if (wasCdd && !cddOf(key) && shadeGroup(key) === "nwp") state.shade = state.prevShade || "speed" + M.levels[0];
    rebuildShadeOptions();
    if (wasCdd && !inCdd() && shadeGroup(key) === "nwp") {     // this model has no dry-day data (its analysis failed)
      setStatus("No consecutive-dry-days layer for " + d.label);
      setTimeout(function () { setStatus(""); }, 2500);
    }
    state.t = nearest(d.valid, prevT);
    if (cddOf(key) && prevDay != null) state.day = nearest(cddOf(key).dates.map(dayMs), prevDay);
    document.querySelectorAll("#wv-tabs button").forEach(function (b) {
      b.setAttribute("aria-selected", String(b.dataset.key === key));
    });
    syncControls();
    setFrame(axisIdx());
  }

  // ---- Singapore box: click it for the box-average time series of the current tab -----------------------------------
  var SGP = M.places || [], sgPlace = SGP.length ? SGP[0].id : null, sgOpen = false, sgSig = "", sgGeo = null, sgHovering = false;
  var sgStat = "mean";                      // "mean" (area mean) or "max" (largest cell), shown as two tabs
  try { if (localStorage.getItem("wv-sg-stat") === "max") sgStat = "max"; } catch (e) { /* storage blocked */ }
  function sgOf(d) { var o = d && d.sg ? d.sg[sgPlace] : null; return o ? o[sgStat] : null; }   // series of the selected place and statistic
  function sgPlaceObj() { return SGP.filter(function (p) { return p.id === sgPlace; })[0]; }
  var SVGNS = "http://www.w3.org/2000/svg";
  function pad3(n) { return String(n % 360).padStart(3, "0"); }

  // which variables are drawn: chips above the charts, remembered per kind of tab (IFS/AIFS share theirs)
  var SG_VARS = {
    nwp: M.levels.map(function (l) { return ["w" + l, lvl(l) + " wind"]; })
      .concat([["dir", "Wind direction"], ["rain", "Rain"], ["cum", "Rain total"], ["rh", "RH " + M.rhLevel + " hPa"]]),
    cams: [["aod", "Total AOD"], ["aodom", "Organic matter AOD"]].concat(M.levels.map(function (l) { return ["w" + l, "IFS " + lvl(l) + " wind"]; }), [["dir", "IFS wind direction"]])
  };
  var SG_DEFAULT = { nwp: M.levels.map(function (l) { return "w" + l; }).concat(["rain", "rh"]), cams: ["aod", "aodom", "w" + M.levels[0], "w" + M.levels[1], "dir"] };
  var sgSel = {};
  try { sgSel = JSON.parse(localStorage.getItem("wv-sg-vars") || "{}") || {}; } catch (e) { sgSel = {}; }
  function sgGroup() { return M.models[state.model].shading ? "cams" : "nwp"; }
  function sgVars(g) {                      // a maximum of wind directions means nothing, so direction is a mean-only variable
    return SG_VARS[g].filter(function (v) { return !(sgStat === "max" && v[0] === "dir"); });
  }
  function sgChosen() {                     // chosen variable ids of this tab, only ones that exist
    var g = sgGroup(), ids = sgVars(g).map(function (v) { return v[0]; });
    var c = (Array.isArray(sgSel[g]) ? sgSel[g] : SG_DEFAULT[g]).map(function (id) { return id === "ws" ? "w" + M.levels[0] : id; })   // "ws" was the single wind chip of an earlier version
      .filter(function (id, k, a) { return ids.indexOf(id) >= 0 && a.indexOf(id) === k; });
    return c.length ? c : SG_DEFAULT[g].slice();
  }
  function sgToggle(id) {
    var g = sgGroup(), c = sgChosen(), k = c.indexOf(id);
    if (k >= 0) { if (c.length === 1) return; c.splice(k, 1); } else c.push(id);
    sgSel[g] = c;
    try { localStorage.setItem("wv-sg-vars", JSON.stringify(sgSel)); } catch (e) { /* private mode: keep it for this visit */ }
    sgRender();
  }
  function sgChips() {
    var box = el("wv-sg-vars"), chosen = sgChosen();
    box.innerHTML = "";
    sgVars(sgGroup()).forEach(function (v) {
      var b = document.createElement("button");
      b.type = "button"; b.textContent = v[1];
      b.setAttribute("aria-pressed", String(chosen.indexOf(v[0]) >= 0));
      b.addEventListener("click", function () { sgToggle(v[0]); });
      box.appendChild(b);
    });
  }

  function sgSpec() {                       // the charts of the current tab, for the chosen variables
    var d = M.models[state.model], s = sgOf(d), c = sgChosen(), has = function (id) { return c.indexOf(id) >= 0; };
    if (!s) return null;
    var specs = [], tag = sgStat === "max" ? " · max of cells" : "";
    if (d.shading) {                        // CAMS: its AOD, and the wind of the model it borrows
      var f = d.flowFrom && M.models[d.flowFrom], fs = sgOf(f);
      var aodSeries = [];                    // total and organic matter AOD share one chart
      if (has("aod")) aodSeries.push({ cls: "sg-aod", sw: "swaod", label: "Total", t: d.valid, v: s.aod });
      if (has("aodom") && s.aodom) aodSeries.push({ cls: "sg-l3", sw: "sw3", label: "Organic matter", t: d.valid, v: s.aodom });
      if (aodSeries.length) specs.push({ title: (aodSeries.length > 1 ? "AOD" : aodSeries[0].label + " AOD") + " at 550 nm" + tag, kind: "line", floor: 1, series: aodSeries });
      var wl = M.levels.filter(function (l) { return has("w" + l); });
      if (fs && wl.length) specs.push({ title: f.label + " wind speed (kt)" + tag, kind: "line", floor: 10,
        series: wl.map(function (l) { var i = M.levels.indexOf(l); return { cls: "sg-l" + (i + 1), sw: "sw" + (i + 1), label: lvl(l), t: f.valid, v: fs.speed[l] }; }) });
      if (fs && has("dir")) {
        var dl = wl.length ? wl : [M.levels[0]];
        specs.push({ title: f.label + " wind direction (from, \u00b0)", kind: "dots", fixed: 360, ticks: [0, 90, 180, 270, 360],
          series: dl.map(function (l) { var i = M.levels.indexOf(l); return { sw: "sw" + (i + 1), label: lvl(l), t: f.valid, v: fs.dir[l] }; }) });
      }
      return specs;
    }
    var lvls = M.levels.filter(function (l) { return has("w" + l); });
    if (lvls.length) specs.push({ title: "Wind speed (kt)" + tag, kind: "line", floor: 10,
      series: lvls.map(function (l) { var i = M.levels.indexOf(l); return { cls: "sg-l" + (i + 1), sw: "sw" + (i + 1), label: lvl(l), t: d.valid, v: s.speed[l] }; }) });
    if (has("dir")) {
      var dl = lvls.length ? lvls : [M.levels[0]];
      specs.push({ title: "Wind direction (from, °)", kind: "dots", fixed: 360, ticks: [0, 90, 180, 270, 360],
        series: dl.map(function (l) { var i = M.levels.indexOf(l); return { sw: "sw" + (i + 1), label: lvl(l), t: d.valid, v: s.dir[l] }; }) });
    }
    var iv = d.interval[1] || 3;
    if (has("rain")) specs.push({ title: "Rain in the preceding " + iv + " h (mm)" + tag, kind: "bar", floor: 1, series: [{ t: d.valid, v: s.rain, iv: d.interval }] });
    if (has("cum")) specs.push({ title: "Rain total since +0 h (mm)" + tag, kind: "line", floor: 5, series: [{ cls: "sg-bar-line", t: d.valid, v: s.cum }] });
    if (has("rh")) specs.push({ title: "Relative humidity at " + M.rhLevel + " hPa (%)" + tag, kind: "line", fixed: 100, series: [{ cls: "sg-rh", t: d.valid, v: s.rh }] });
    return specs;
  }
  function niceMax(v, floor) {
    var m = Math.max(v, floor), p = Math.pow(10, Math.floor(Math.log10(m)));
    return [1, 2, 5, 10].map(function (k) { return k * p; }).filter(function (c) { return c >= m; })[0];
  }
  function svgEl(name, attrs, text) {
    var e = document.createElementNS(SVGNS, name);
    Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (text != null) e.textContent = text;
    return e;
  }

  function sgRender() {
    sgSig = state.model + "/" + sgPlace + "/" + sgStat;
    var d = M.models[state.model], specs = sgSpec(), box = el("wv-sg-chart");
    var pl = sgPlaceObj(), bx = pl.box;
    el("wv-sg-place").value = sgPlace;
    var what = pl.kind === "box" ? +(bx[1][1] - bx[0][1]).toFixed(2) + "° × " + +(bx[1][0] - bx[0][0]).toFixed(2) + "° box" : "about " + Math.round(pl.cells) + " grid cells";
    el("wv-sg-sub").textContent = d.label + " · " + what + " · " + (sgStat === "max" ? "maximum of the cells at least half inside" : "area mean") + " · times in UTC";
    document.querySelectorAll("#wv-sg-stat button").forEach(function (b) { b.setAttribute("aria-selected", String(b.dataset.stat === sgStat)); });
    sgChips();
    box.innerHTML = ""; sgGeo = null;
    if (!specs || !specs.length) return;
    var W = Math.max(240, box.clientWidth), PL = 30, PR = 6, PH = window.innerWidth < 760 ? 40 : 54, GAP = 22, AX = 16;
    var t0 = d.valid[0], t1 = d.valid[d.valid.length - 1], span = Math.max(1, t1 - t0), pw = W - PL - PR;
    function legendW(sp) { return sp.series.length > 1 ? sp.series.reduce(function (a, se) { return a + se.label.length * 5.8 + 16; }, 0) : 0; }
    var tops = specs.map(function (sp) { return legendW(sp) && sp.title.length * 5.6 + legendW(sp) > W - PR - 4 ? GAP + 13 : GAP; });   // room for a second line
    var ys = [], acc = 0;
    specs.forEach(function (sp, k) { acc += tops[k]; ys.push(acc); acc += PH; });
    var H = acc + AX;
    function X(t) { return PL + (t - t0) / span * pw; }
    var svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, width: W, height: H, role: "img",
                             "aria-label": "Time series at " + pl.name + " for the " + d.label + " tab" });
    var midnights = [];
    for (var t = Math.ceil(t0 / 86400) * 86400; t <= t1; t += 86400) midnights.push(t);
    var stride = Math.max(1, Math.ceil(midnights.length * 46 / pw));

    specs.forEach(function (sp, k) {
      var y0 = ys[k], vmax = sp.fixed || 0;
      if (!vmax) {
        var m = 0;
        sp.series.forEach(function (se) { se.v.forEach(function (v, i) { if (se.t[i] >= t0 && se.t[i] <= t1 && v > m) m = v; }); });
        vmax = niceMax(m, sp.floor);
      }
      function Y(v) { return y0 + PH - Math.min(v, vmax) / vmax * PH; }
      svg.appendChild(svgEl("text", { "class": "sg-title", x: 0, y: tops[k] > GAP ? y0 - 23 : y0 - 10 }, sp.title));
      var lx = W - PR;                       // legend swatches of multi-line charts, right aligned
      if (sp.series.length > 1) sp.series.slice().reverse().forEach(function (se) {
        var w = se.label.length * 5.8 + 16;
        lx -= w;
        svg.appendChild(svgEl("rect", { "class": se.sw, x: lx, y: y0 - 17, width: 8, height: 8, rx: 2 }));
        svg.appendChild(svgEl("text", { x: lx + 11, y: y0 - 9 }, se.label));
      });
      (sp.ticks || [0, vmax / 2, vmax]).forEach(function (v) {
        svg.appendChild(svgEl("line", { "class": "sg-grid", x1: PL, x2: W - PR, y1: Y(v), y2: Y(v) }));
        svg.appendChild(svgEl("text", { x: PL - 4, y: Y(v) + 3, "text-anchor": "end" }, String(+v.toFixed(2))));
      });
      midnights.forEach(function (mt) { svg.appendChild(svgEl("line", { "class": "sg-grid", x1: X(mt), x2: X(mt), y1: y0, y2: y0 + PH })); });
      sp.series.forEach(function (se) {
        if (sp.kind === "bar") {
          se.v.forEach(function (v, i) {
            if (!se.iv[i] || v <= 0) return;
            var xa = X(se.t[i] - se.iv[i] * 3600), xb = X(se.t[i]);
            svg.appendChild(svgEl("rect", { "class": "sg-bar", x: xa + 0.5, y: Y(v), width: Math.max(1, xb - xa - 1), height: y0 + PH - Y(v) }));
          });
          return;
        }
        if (sp.kind === "dots") {
          se.v.forEach(function (v, i) {
            if (se.t[i] >= t0 && se.t[i] <= t1) svg.appendChild(svgEl("circle", { "class": se.sw, cx: X(se.t[i]).toFixed(1), cy: Y(v).toFixed(1), r: 1.7 }));
          });
          return;
        }
        var dstr = "";
        se.v.forEach(function (v, i) {
          if (se.t[i] < t0 || se.t[i] > t1) return;
          dstr += (dstr ? "L" : "M") + X(se.t[i]).toFixed(1) + " " + Y(v).toFixed(1);
        });
        svg.appendChild(svgEl("path", { "class": "sg-line " + se.cls, d: dstr }));
      });
    });
    var ay = H - AX + 2;
    midnights.forEach(function (mt, i) {
      if (i % stride) return;
      var edge = X(mt) > W - PR - 18;       // keep the last label inside the chart
      svg.appendChild(svgEl("text", { x: edge ? W - PR : X(mt), y: ay + 9, "text-anchor": edge ? "end" : "middle" }, fmt(mt, { day: "2-digit", month: "short" })));
    });
    svg.appendChild(svgEl("line", { id: "wv-sg-hov", "class": "sg-hover", x1: 0, x2: 0, y1: GAP - 4, y2: H - AX, visibility: "hidden" }));
    svg.appendChild(svgEl("line", { id: "wv-sg-now", "class": "sg-now", x1: 0, x2: 0, y1: GAP - 4, y2: H - AX, visibility: "hidden" }));
    box.appendChild(svg);
    sgGeo = { X: X, t0: t0, span: span, PL: PL, pw: pw, W: W };

    function idxAt(ev) {
      var r = svg.getBoundingClientRect(), x = (ev.clientX - r.left) / r.width * W;
      return nearest(d.valid, t0 + Math.min(1, Math.max(0, (x - PL) / pw)) * span);
    }
    svg.addEventListener("pointerdown", function (ev) {
      svg.setPointerCapture(ev.pointerId);
      var i = idxAt(ev); sgHover(i); if (!inCdd()) setFrame(i);
    });
    svg.addEventListener("pointermove", function (ev) {
      var i = idxAt(ev); sgHover(i);
      if ((ev.buttons & 1) && !inCdd() && i !== state.t) setFrame(i);   // dragging scrubs the time
    });
    svg.addEventListener("pointerleave", function (ev) { if (!(ev.buttons & 1)) sgHover(null); });
    sgNow();
  }

  function sgText(i) {
    var d = M.models[state.model], s = sgOf(d), p = [fmt(d.valid[i], { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) + "Z"];
    if (d.shading) {
      if (sgChosen().indexOf("aod") >= 0) p.push("total AOD " + s.aod[i].toFixed(2));
      if (sgChosen().indexOf("aodom") >= 0 && s.aodom) p.push("organic matter AOD " + s.aodom[i].toFixed(2));
      var f = d.flowFrom && M.models[d.flowFrom], fs = sgOf(f), j = fs ? f.valid.indexOf(d.valid[i]) : -1;
      var chosen = sgChosen(), wl = M.levels.filter(function (l) { return chosen.indexOf("w" + l) >= 0; });
      if (j >= 0) (wl.length ? wl : chosen.indexOf("dir") >= 0 ? [M.levels[0]] : []).forEach(function (l) {
        p.push(f.label + " " + lvl(l) + " " + (chosen.indexOf("w" + l) >= 0 ? Math.round(fs.speed[l][j]) + " kt" : "") + (fs.dir && chosen.indexOf("dir") >= 0 ? " from " + pad3(fs.dir[l][j]) + "°" : ""));
      });
    } else {
      M.levels.forEach(function (l) { p.push(lvl(l) + " " + Math.round(s.speed[l][i]) + " kt" + (s.dir ? " from " + pad3(s.dir[l][i]) + "°" : "")); });
      if (d.interval[i]) p.push("rain " + s.rain[i].toFixed(1) + " mm in " + d.interval[i] + " h");
      p.push("RH " + s.rh[i] + "%");
    }
    if (sgStat === "max") p.push("(max of cells)");
    return p.join(" · ");
  }
  function sgHover(i) {                     // i: index under the pointer, or null to show the current frame
    var line = document.getElementById("wv-sg-hov");
    sgHovering = i != null;
    if (line && sgGeo) {
      var x = i == null ? 0 : sgGeo.X(M.models[state.model].valid[i]);
      line.setAttribute("x1", x); line.setAttribute("x2", x);
      line.setAttribute("visibility", i == null ? "hidden" : "visible");
    }
    el("wv-sg-read").textContent = sgOf(M.models[state.model]) ? sgText(i == null ? state.t : i) : "";
  }
  function sgNow() {                        // marker of the frame shown on the map
    var line = document.getElementById("wv-sg-now");
    if (!line || !sgGeo) return;
    var x = sgGeo.X(M.models[state.model].valid[state.t]);
    line.setAttribute("x1", x); line.setAttribute("x2", x);
    line.setAttribute("visibility", inCdd() ? "hidden" : "visible");
    if (!sgHovering) el("wv-sg-read").textContent = sgOf(M.models[state.model]) ? sgText(state.t) : "";
  }
  function sgUpdate() {
    if (!sgOpen) return;
    if (sgSig !== state.model + "/" + sgPlace + "/" + sgStat) sgRender(); else sgNow();
  }
  var sgLayers = {};                        // place id -> Leaflet layer of its box or outline
  var SG_STYLE = { color: "#1a1a19", weight: 1.6, fillColor: "#ffffff", fillOpacity: 0.08 };
  var SG_HALO = { color: "#ffffff", weight: 4.5, opacity: 0.85, fill: false, interactive: false };   // white casing so the line reads on any shading
  function sgStyle() {                      // the place shown in the panel is drawn heavier and with more fill
    SGP.forEach(function (p) {
      var on = sgOpen && p.id === sgPlace, layer = sgLayers[p.id];
      if (layer) layer.setStyle(on ? { weight: 3, fillOpacity: 0.25 } : { weight: SG_STYLE.weight, fillOpacity: SG_STYLE.fillOpacity });
    });
  }
  function sgShow(open, id) {
    if (id) sgPlace = id;
    sgOpen = open; el("wv-sg").hidden = !open; sgSig = "";
    if (open) sgRender();
    sgStyle();
  }
  if (SGP.length) {
    // outlines sit above the wind arrows so the areas that have a time series can always be seen; clicks still reach them
    map.createPane("wv-sg-halo"); map.getPane("wv-sg-halo").style.zIndex = 455;
    map.createPane("wv-sg"); map.getPane("wv-sg").style.zIndex = 460;
    var psel = el("wv-sg-place"), og = {};
    function marker(p) {                    // a small ring for areas that are only a few pixels wide when zoomed out (not clickable)
      var c = L.latLngBounds(p.box).getCenter();
      L.circleMarker(c, Object.assign({}, SG_HALO, { pane: "wv-sg-halo", radius: 7 })).addTo(map);
      L.circleMarker(c, { pane: "wv-sg", radius: 7, color: "#1a1a19", weight: 1.6, fill: false, interactive: false }).addTo(map);
    }
    SGP.forEach(function (p) {
      var g = p.group || "Boxes";
      if (!og[g]) { og[g] = document.createElement("optgroup"); og[g].label = g; psel.appendChild(og[g]); }
      og[g].appendChild(new Option(p.name, p.id));
      if (p.cells < 10) marker(p);
      if (p.kind !== "box") return;
      L.rectangle(p.box, Object.assign({ pane: "wv-sg-halo" }, SG_HALO)).addTo(map);
      var rect = L.rectangle(p.box, Object.assign({ pane: "wv-sg" }, SG_STYLE));
      var hit = L.circleMarker(L.latLngBounds(p.box).getCenter(),     // a click target that stays usable when zoomed out
        { pane: "wv-sg", radius: 9, stroke: false, fillColor: "#ffffff", fillOpacity: 0.01 });   // small, so it never covers the districts next to it
      [rect, hit].forEach(function (l) { l.addTo(map); l.on("click", function () { sgShow(true, p.id); }); });
      sgLayers[p.id] = rect;
    });
    if (SGP.some(function (p) { return p.kind === "region"; })) {
      fetch("data/regions.json").then(function (r) { return r.json(); }).then(function (gj) {
        L.geoJSON(gj, { pane: "wv-sg-halo", style: SG_HALO, interactive: false }).addTo(map);
        L.geoJSON(gj, { pane: "wv-sg", style: SG_STYLE,
          onEachFeature: function (f, layer) {
            sgLayers[f.properties.id] = layer;
            layer.on("click", function () { sgShow(true, f.properties.id); });
          } }).addTo(map);
        sgStyle();
      }).catch(function () { /* outlines are optional: the place menu still works */ });
    }
    psel.addEventListener("change", function () { sgShow(true, psel.value); });
    el("wv-sg-close").addEventListener("click", function () { sgShow(false); });
    document.querySelectorAll("#wv-sg-stat button").forEach(function (b) {
      b.addEventListener("click", function () {
        if (sgStat === b.dataset.stat) return;
        sgStat = b.dataset.stat;
        try { localStorage.setItem("wv-sg-stat", sgStat); } catch (e) { /* storage blocked */ }
        sgRender();
      });
    });
    window.addEventListener("resize", function () { if (sgOpen) { sgSig = ""; sgUpdate(); } });
  }

  // ---- EPS tab: the image is loaded by the visitor's browser straight from ECMWF Open Charts ----------------------------
  var EPS = { place: "Singapore", lat: 1.28967, lon: 103.85, epsgram: "classical_10d",
              api: "https://charts.ecmwf.int/opencharts-api/v1/products/opencharts_meteogram/",
              page: "https://charts.ecmwf.int/products/opencharts_meteogram" };
  var epsStarted = false;

  function epsBaseTimes(n) {                // newest 00/12 UTC first
    var d = new Date(); d.setUTCMinutes(0, 0, 0); d.setUTCHours(d.getUTCHours() - d.getUTCHours() % 12);
    var out = [];
    for (var i = 0; i < n; i++) out.push(new Date(d.getTime() - i * 12 * 3600e3));
    return out;
  }
  function baseStr(d) { return d.toISOString().slice(0, 16).replace(/[-:T]/g, ""); }     // YYYYMMDDHHMM
  function epsQuery(d) {
    return "epsgram=" + EPS.epsgram + "&base_time=" + baseStr(d) + "&lat=" + EPS.lat + "&lon=" + EPS.lon +
      "&station_name=" + encodeURIComponent(EPS.place);
  }
  function epsPage(d) { return EPS.page + "?" + "base_time=" + baseStr(d) + "&epsgram=" + EPS.epsgram +
    "&lat=" + EPS.lat + "&lon=" + EPS.lon + "&station_name=" + encodeURIComponent(EPS.place); }

  function findImageUrl(doc) {              // data.link.href, else any image-looking URL in the answer
    var data = doc && doc.data ? doc.data : doc;
    if (data && data.link && typeof data.link.href === "string") return new URL(data.link.href, EPS.api).href;
    var found = null;
    (function walk(o) {
      if (found || o == null) return;
      if (typeof o === "string") { if (/^(https?:)?\/\/|^\//.test(o) && /\.(png|jpe?g|svg|webp)(\?|$)/i.test(o)) found = new URL(o, EPS.api).href; }
      else if (typeof o === "object") Object.keys(o).forEach(function (k) { walk(o[k]); });
    })(doc);
    return found;
  }
  function preload(url) {                   // <img> needs no CORS; resolves once the picture really loads
    return new Promise(function (resolve, reject) {
      var im = new Image();
      im.onload = function () { resolve(url); };
      im.onerror = function () { reject(new Error("image did not load")); };
      im.src = url;
    });
  }
  function epsShow(url, base) {
    var img = el("wv-eps-img");
    img.src = url; img.hidden = false;
    el("wv-eps-full").href = url; el("wv-eps-page").href = epsPage(base);
    el("wv-eps-state").textContent = "";
    var when = fmt(base.getTime() / 1000, { weekday: "short", day: "2-digit", month: "short", hour: "2-digit" }) + " UTC";
    el("wv-eps-sub").textContent = "ECMWF ensemble (ENS) forecast from " + when + " (base time), the latest available";
    el("wv-run").textContent = "10-day EPSgram \u00b7 base time " + when;
  }
  function epsFallback(cands, why) {        // cannot show the picture here: link to the same chart on ECMWF
    var box = el("wv-eps-state");
    box.innerHTML = "The chart could not be loaded into this page (" + why + "). Open it on ECMWF Open Charts: ";
    cands.slice(0, 2).forEach(function (d, i) {
      var a = document.createElement("a");
      a.href = epsPage(d); a.target = "_blank"; a.rel = "noopener";
      a.textContent = fmt(d.getTime() / 1000, { day: "2-digit", month: "short", hour: "2-digit" }) + " UTC run";
      box.appendChild(a); if (i === 0) box.appendChild(document.createTextNode(" \u00b7 "));
    });
  }
  function epsLoad() {
    var cands = epsBaseTimes(4);
    el("wv-eps-page").href = epsPage(cands[0]);
    el("wv-eps-state").textContent = "Loading the latest chart from ECMWF\u2026";
    function attempt(i) {
      if (i >= cands.length) return epsFallback(cands, "no chart found for the last " + cands.length + " runs");
      var d = cands[i];
      fetch(EPS.api + "?" + epsQuery(d)).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        if ((r.headers.get("content-type") || "").indexOf("image/") === 0) return r.blob().then(URL.createObjectURL);
        return r.json().then(function (doc) {
          var u = findImageUrl(doc);
          if (!u) throw new Error("no image link in the answer");
          return u;
        });
      }).then(preload).then(function (url) { epsShow(url, d); })
        .catch(function (err) {
          if (err instanceof TypeError) return epsFallback(cands, "the browser blocked the request to ECMWF");
          attempt(i + 1);                   // not published yet (or an error): try the previous run
        });
    }
    attempt(0);
  }

  function showEps() {
    stop();
    state.view = "eps";
    document.body.classList.add("wv-eps-view");
    if (!epsStarted) { epsStarted = true; epsLoad(); }
    el("wv-eps-title").textContent = EPS.place + " \u00b7 10-day ensemble meteogram (EPSgram)";
    el("wv-valid").textContent = "Ensemble meteogram \u00b7 " + EPS.place;
    if (!el("wv-eps-img").getAttribute("src")) el("wv-run").textContent = "10-day EPSgram \u00b7 loading\u2026";
    document.querySelectorAll("#wv-tabs button").forEach(function (b) {
      b.setAttribute("aria-selected", String(b.dataset.key === "eps"));
    });
  }
  function showMap() {
    if (state.view === "map") return;
    state.view = "map";
    document.body.classList.remove("wv-eps-view");
  }

  // ---- controls -----------------------------------------------------------------------------------------------------------
  models.forEach(function (key) {
    var b = document.createElement("button");
    b.type = "button"; b.setAttribute("role", "tab"); b.dataset.key = key;
    b.textContent = M.models[key].label;
    b.addEventListener("click", function () { showMap(); setModel(key); });
    el("wv-tabs").appendChild(b);
  });
  var eb = document.createElement("button");   // separate tab: the ECMWF ensemble meteogram image
  eb.type = "button"; eb.setAttribute("role", "tab"); eb.dataset.key = "eps";
  eb.innerHTML = "EPS<span class=\"wv-long\"> \u00b7 " + EPS.place + "</span>";
  eb.addEventListener("click", showEps);
  el("wv-tabs").appendChild(eb);

  var optsBtn = el("wv-opts"), phone = window.matchMedia("(max-width: 760px)");
  function setOpts(open) {                  // on phones the controls fold away to leave the map visible
    el("wv-top").classList.toggle("wv-collapsed", !open);
    optsBtn.setAttribute("aria-expanded", String(open));
  }
  optsBtn.addEventListener("click", function () { setOpts(optsBtn.getAttribute("aria-expanded") !== "true"); });
  setOpts(!phone.matches);
  phone.addEventListener("change", function (e) { setOpts(!e.matches); });

  var shadeSel = el("wv-shade"), levelSel = el("wv-level");
  M.levels.forEach(function (l) { levelSel.add(new Option(lvl(l), String(l))); });
  rebuildShadeOptions();
  levelSel.value = String(state.level);
  shadeSel.addEventListener("change", function () {
    var was = inCdd();
    if (!was) state.prevShade = state.shade;
    state.shade = shadeSel.value;
    if (inCdd() && !cddOf(state.model)) {   // option should be disabled, but be safe
      state.shade = state.prevShade; shadeSel.value = state.shade;
      return;
    }
    if (inCdd() && (state.day == null || state.day >= axisLen())) state.day = axisLen() - 1;   // start on the full-forecast maximum
    syncControls();
    refresh();
  });
  function setAccDays(n, keepText) {        // period of the accumulated-rain layer, 1 to 15 days
    n = Math.min(15, Math.max(1, Math.round(+n) || state.accDays));
    state.accDays = n;
    try { localStorage.setItem("wv-acc-days", String(n)); } catch (e) { /* storage blocked */ }
    if (!keepText) el("wv-acc-days").value = n;
    document.querySelectorAll("#wv-acc-quick button").forEach(function (b) { b.setAttribute("aria-pressed", String(+b.dataset.days === n)); });
    if (state.shade === "accum") refresh();
  }
  try { var savedDays = +localStorage.getItem("wv-acc-days"); if (savedDays >= 1 && savedDays <= 15) state.accDays = Math.round(savedDays); } catch (e) { /* storage blocked */ }
  el("wv-acc-days").addEventListener("input", function () { if (this.value !== "") setAccDays(this.value, true); });
  el("wv-acc-days").addEventListener("change", function () { setAccDays(this.value); });
  document.querySelectorAll("#wv-acc-quick button").forEach(function (b) { b.addEventListener("click", function () { setAccDays(b.dataset.days); }); });
  setAccDays(state.accDays);
  levelSel.addEventListener("change", function () { state.level = isNaN(+levelSel.value) ? levelSel.value : +levelSel.value; refresh(); });
  document.querySelectorAll("#wv-style button").forEach(function (b) {
    b.addEventListener("click", function () {
      state.style = b.dataset.style;
      document.querySelectorAll("#wv-style button").forEach(function (o) {
        o.setAttribute("aria-pressed", String(o === b));
      });
      refresh();
    });
  });
  document.querySelectorAll("#wv-cdd-controls input").forEach(function (b) {
    b.addEventListener("change", syncOutlines);
  });

  slider.addEventListener("input", function () { setFrame(+slider.value); });
  function stop() {
    clearInterval(timer); timer = null;
    el("wv-play").innerHTML = "&#9654;"; el("wv-play").setAttribute("aria-label", "Play");
  }
  function play() {
    el("wv-play").innerHTML = "&#10074;&#10074;"; el("wv-play").setAttribute("aria-label", "Pause");
    timer = setInterval(function () {
      var n = axisLen();
      setFrame(axisIdx() + 1 >= n ? 0 : axisIdx() + 1);
    }, PLAY_MS);
  }
  el("wv-play").addEventListener("click", function () { timer ? stop() : play(); });
  document.addEventListener("keydown", function (e) {
    if (state.view === "eps" || e.target === slider || e.target.tagName === "BUTTON" || e.target.tagName === "SELECT" || e.target.tagName === "INPUT") return;
    if (e.key === "ArrowRight") setFrame(axisIdx() + 1);
    if (e.key === "ArrowLeft") setFrame(axisIdx() - 1);
  });

  setModel(state.model);
});
