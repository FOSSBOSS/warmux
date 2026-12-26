/* The "Edit maps" window: swaps the background and the ground of a map.
 *
 * A map is a folder in /data/map with a config.xml that names its pictures.
 * The game puts empty margins ("pads") around the ground picture; both together
 * are the map, and the background always spans all of it. A changed ground is
 * saved as large as the whole map, with the margins switched off, so that it
 * can be anywhere.
 *
 * Changed pictures are kept in user_bg/MAP.jpg and user_map/MAP.png beside the
 * page when serve.py runs it, or else in the browser, in /save/maps/MAP/FILE.
 * They are put in place of the original ones before the game starts.
 */
'use strict';
const MapEditor = (() => {
  const DATA = '/data/map', MINE = '/save/maps';
  const SCREEN = { w: 1280, h: 800 };  // backgrounds must cover the largest screen
  const DEEP = 130;                    // the game puts nobody this close to the bottom
  const PARTS = [
    { key: 'sky', folder: 'user_bg', type: 'jpg', title: 'Background', help: 'Any picture. It is scaled to fill the map, and cropped if the shape differs.' },
    { key: 'map', folder: 'user_map', type: 'png', title: 'Ground', help: 'What players stand on. See-through parts of the picture are open air, the rest is solid. You can move and resize it.' },
  ];
  const [SKY, GROUND] = PARTS;
  let maps = [], current = null, fs = null;
  let canSave = false;    // serve.py is there to write to the folders
  let placing = null;     // the ground being moved: { map, src, box, start }
  const problems = [];    // pictures in the folders that cannot be used
  const sources = {};     // per map, the ground as chosen, to place it again without loss

  const el = id => document.getElementById(id);
  const exists = path => fs.analyzePath(path).exists;
  const isPng = bytes => bytes[0] === 0x89 && bytes[1] === 0x50;
  const isJpeg = bytes => bytes[0] === 0xFF && bytes[1] === 0xD8;
  const blobOf = bytes => new Blob([bytes], { type: isPng(bytes) ? 'image/png' : isJpeg(bytes) ? 'image/jpeg' : 'image/webp' });
  const pngSize = bytes => {
    const v = new DataView(bytes.buffer, bytes.byteOffset);
    return { w: v.getUint32(16), h: v.getUint32(20) };
  };
  const same = (a, b) => a.w === b.w && a.h === b.h;

  // ---- The maps in the game -------------------------------------------------
  function readMap(id) {
    const config = fs.readFile(`${DATA}/${id}/config.xml`, { encoding: 'utf8' });
    const root = new DOMParser().parseFromString(config, 'text/xml').documentElement;
    const text = tag => [...root.children].find(e => e.tagName === tag)?.textContent.trim();
    const files = {}, pads = {};
    for (const s of root.getElementsByTagName('surface')) files[s.getAttribute('name')] = s.getAttribute('file');
    if (!files.sky || !files.map || !files.preview) return null;
    for (const p of root.getElementsByTagName('point')) pads[p.getAttribute('name')] = { x: +p.getAttribute('x'), y: +p.getAttribute('y') };
    const on = tag => ['1', 'true', 'on'].includes(text(tag));
    const padded = on('is_open') && on('add_pad') && pads.upper_left_pad && pads.lower_right_pad;
    const before = padded ? pads.upper_left_pad : { x: 0, y: 0 }, after = padded ? pads.lower_right_pad : { x: 0, y: 0 };
    const own = pngSize(fs.readFile(`${DATA}/${id}/${files.map}`));
    return {
      id, files, config, name: text('name') || id,
      wet: !['no', undefined].includes(text('water')),
      slot: { ...before, ...own },                                             // where the original ground is
      size: { w: before.x + own.w + after.x, h: before.y + own.h + after.y },  // the whole map
      base: {},     // the pictures to go back to
      changed: {},  // per part: 'folder', 'browser' or nothing
    };
  }

  const fileOf = (map, key) => `${DATA}/${map.id}/${map.files[key]}`;
  const mineOf = (map, key) => `${MINE}/${map.id}/${map.files[key]}`;
  const bytesOf = (map, key) => fs.readFile(fileOf(map, key));

  function put(map, key, bytes) { // puts a picture in the game
    map.base[key] ??= bytesOf(map, key).slice();
    fs.writeFile(fileOf(map, key), bytes);
    if (key !== GROUND.key) return;
    const whole = !same(pngSize(bytes), map.slot);
    fs.writeFile(`${DATA}/${map.id}/config.xml`, whole ? map.config.replace(/(<add_pad>)[^<]*/, '$10') : map.config);
  }

  // Where the present ground is on the map
  const groundBox = map => same(pngSize(bytesOf(map, 'map')), map.slot) ? map.slot : { x: 0, y: 0, ...map.size };

  // ---- Pictures -------------------------------------------------------------
  async function picture(blob) {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      if (!img.naturalWidth) throw new Error('That picture has no size of its own.');
      return img;
    } catch (e) {
      throw e instanceof DOMException ? new Error('That file could not be read as a picture.') : e;
    } finally { URL.revokeObjectURL(url); }
  }
  const pictureOf = (map, key) => picture(blobOf(bytesOf(map, key)));
  const sizeOf = img => ({ w: img.naturalWidth, h: img.naturalHeight });

  function canvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.round(w); c.height = Math.round(h);
    const g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    return [c, g];
  }

  const encode = async (c, type) => new Uint8Array(await (await new Promise(ok => c.toBlob(ok, type, 0.9))).arrayBuffer());

  function cover(g, img, w, h) {
    const s = Math.max(w / img.naturalWidth, h / img.naturalHeight), iw = img.naturalWidth * s, ih = img.naturalHeight * s;
    g.drawImage(img, (w - iw) / 2, (h - ih) / 2, iw, ih);
  }

  // The largest box of that shape inside the map, standing on the bottom
  function fitBox(size, map) {
    const s = Math.min(map.size.w / size.w, map.size.h / size.h), w = size.w * s, h = size.h * s;
    return { x: (map.size.w - w) / 2, y: map.size.h - h, w, h };
  }

  // Pictures with the size of the original, or the shape of the map, have an exact place
  function exactBox(size, map) {
    if (same(size, map.slot)) return { ...map.slot };
    const shape = (size.w / size.h) / (map.size.w / map.size.h);
    return shape > 0.98 && shape < 1.02 ? { x: 0, y: 0, ...map.size } : null;
  }

  // A new background gets the shape of the map, and about as many pixels as the original
  async function convertSky(map, img) {
    const old = sizeOf(await picture(blobOf(map.base.sky || bytesOf(map, 'sky')))), { w, h } = map.size;
    if (same(sizeOf(img), old)) var [c, g] = canvas(old.w, old.h);
    else {
      const s = Math.min(1, Math.max(Math.sqrt(old.w * old.h / (w * h)), SCREEN.w / w, SCREEN.h / h));
      [c, g] = canvas(w * s, h * s);
    }
    cover(g, img, c.width, c.height);
    return encode(c, 'image/jpeg');
  }

  function drawGround(map, src, box) { // as large as the whole map
    const [c, g] = canvas(map.size.w, map.size.h);
    g.drawImage(src, box.x, box.y, box.w, box.h);
    return [c, g];
  }

  function checkGround(map, c, g) {
    const { w, h } = map.size, px = g.getImageData(0, 0, w, h).data, end = w * (h - DEEP) * 4;
    let solid = 0;
    for (let i = 3; i < end; i += 4) if (px[i] > 127) solid++;
    solid /= end / 4;
    if (solid > 0.92) throw new Error('The ground fills nearly the whole map, so players have no room. Make it smaller, or use a picture with see-through parts.');
    if (solid < 0.003) throw new Error('There is almost nothing to stand on inside the frame' + (map.wet ? ' and above the water.' : '.'));
  }

  // Cuts off see-through edges, so that the handles sit on what can be seen
  function trim(img, box) {
    const size = img.naturalWidth ? sizeOf(img) : { w: img.width, h: img.height };
    const s = Math.min(1, 5000 / Math.max(size.w, size.h));
    const [c, g] = canvas(size.w * s, size.h * s);
    g.drawImage(img, 0, 0, c.width, c.height);
    const px = g.getImageData(0, 0, c.width, c.height).data, w = c.width;
    let x0 = w, x1 = -1, y0 = c.height, y1 = -1;
    for (let y = 0, i = 3; y < c.height; y++)
      for (let x = 0; x < w; x++, i += 4)
        if (px[i] > 8) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          y1 = y;
        }
    if (x1 < 0) throw new Error('That picture is completely see-through.');
    const [src, sg] = canvas(x1 - x0 + 1, y1 - y0 + 1);
    sg.drawImage(c, -x0, -y0);
    const fx = box.w / c.width, fy = box.h / c.height;
    return { src, box: { x: box.x + x0 * fx, y: box.y + y0 * fy, w: src.width * fx, h: src.height * fy } };
  }

  // ---- Keeping changes --------------------------------------------------------
  const persist = () => new Promise((ok, no) => fs.syncfs(false, err => err ? no(err) : ok()));

  async function ask(method, part, map, body) {
    const r = await fetch(`${part.folder}/${map.id}.${part.type}`, { method, body })
      .catch(() => { throw new Error('serve.py is not running any more.'); });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `The server refused it (${r.status}).`);
  }

  function dropMine(map, key) {
    if (exists(mineOf(map, key))) fs.unlink(mineOf(map, key));
  }

  // Returns where it went, for the message
  async function keep(part, map, bytes) {
    let trouble = '';
    put(map, part.key, bytes);
    if (canSave) {
      try {
        await ask('PUT', part, map, bytes);
        map.changed[part.key] = 'folder';
        dropMine(map, part.key);
        persist().catch(() => {});
        return `Saved as ${part.folder}/${map.id}.${part.type}.`;
      } catch (e) {
        trouble = `The folder ${part.folder} could not be used: ${e.message.replace(/\.$/, '')}. `;
      }
    }
    fs.mkdirTree(`${MINE}/${map.id}`);
    fs.writeFile(mineOf(map, part.key), bytes);
    map.changed[part.key] = 'browser';
    try { await persist(); } catch (e) {
      console.warn(e);
      return `${trouble}This browser did not let the page save it, so it is lost when you close the page.`;
    }
    return `${trouble}Saved in this browser.`;
  }

  async function undo(part, map) {
    if (map.changed[part.key] === 'folder') await ask('DELETE', part, map);
    dropMine(map, part.key);
    put(map, part.key, map.base[part.key]);
    map.changed[part.key] = undefined;
    if (part === GROUND) delete sources[map.id];
    await persist().catch(() => {});
  }

  async function updatePreview(map) { // the small picture in the lists
    if (!map.base.sky && !map.base.map) return;
    const isBase = PARTS.every(p => !map.base[p.key] || (!map.changed[p.key] && !map.published));
    if (isBase && map.base.preview) return put(map, 'preview', map.base.preview);
    const small = sizeOf(await pictureOf(map, 'preview')), [c, g] = canvas(small.w, small.h);
    const s = Math.max(small.w / map.size.w, small.h / map.size.h);
    g.translate((small.w - map.size.w * s) / 2, small.h - map.size.h * s);
    g.scale(s, s);
    await paint(map, g);
    put(map, 'preview', await encode(c, 'image/jpeg'));
  }

  // A picture from the folders may have been made or changed by hand
  async function usable(part, map, bytes) {
    const img = await picture(blobOf(bytes)), size = sizeOf(img);
    if (part === SKY) {
      const good = (isPng(bytes) || isJpeg(bytes)) && size.w >= SCREEN.w && size.h >= SCREEN.h && size.w * size.h < 2e7;
      return good ? bytes : convertSky(map, img);
    }
    const plain = isPng(bytes) && bytes[28] === 0; // not interlaced
    if (plain && (same(size, map.size) || same(size, map.slot))) return bytes;
    return encode(drawGround(map, img, exactBox(size, map) || fitBox(size, map))[0], 'image/png');
  }

  // Called once, when the game files are there and before the game starts
  async function load() {
    fs = Module.FS;
    maps = fs.readdir(DATA).filter(id => exists(`${DATA}/${id}/config.xml`)).sort().map(readMap).filter(Boolean);
    let list = {};
    try {
      const r = await fetch('user_maps.json', { cache: 'no-store' });
      if (r.ok) list = await r.json();
    } catch (e) { console.warn('No list of user maps', e); }
    canSave = list.save === true;

    for (const map of maps) {
      for (const part of PARTS) {
        const mine = mineOf(map, part.key);
        const [name, time] = (list[part.folder] || []).filter(([n]) => n.replace(/\.[^.]*$/, '') === map.id).pop() || [];
        try {
          if (name) {
            const r = await fetch(`${part.folder}/${name}`, { cache: 'no-cache' });
            if (!r.ok) throw new Error(`The server refused it (${r.status}).`);
            put(map, part.key, await usable(part, map, new Uint8Array(await r.arrayBuffer())));
            if (canSave) map.changed[part.key] = 'folder';
            else { // published with the page: that is what "Undo changes" goes back to
              map.base[part.key] = bytesOf(map, part.key).slice();
              map.published = true;
            }
          }
        } catch (e) { problems.push(`${part.folder}/${name}: ${e.message}`); }
        try {
          if (exists(mine)) {
            if (canSave && name && time >= fs.stat(mine).mtime.getTime()) dropMine(map, part.key);
            else if (canSave) await keep(part, map, fs.readFile(mine)); // made before serve.py was used
            else {
              put(map, part.key, fs.readFile(mine));
              map.changed[part.key] = 'browser';
            }
          }
        } catch (e) { problems.push(`${map.name}: ${e.message}`); }
      }
      dropMine(map, 'preview');
      await updatePreview(map);
    }
    persist().catch(() => {});
  }

  // ---- The large preview --------------------------------------------------------
  async function paint(map, g) { // in map pixels
    cover(g, await pictureOf(map, 'sky'), map.size.w, map.size.h);
    const { x, y, w, h } = groundBox(map);
    g.drawImage(await pictureOf(map, 'map'), x, y, w, h);
  }

  let view = { scale: 1, edge: 0 }; // canvas pixels per map pixel, and the space around the frame

  function setView(map, edge) {
    const c = el('maps-view'), w = map.size.w + 2 * edge, h = map.size.h + 2 * edge;
    const scale = Math.min(1400 / w, 1400 / h);
    c.width = Math.round(w * scale); c.height = Math.round(h * scale);
    view = { scale, edge };
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.setTransform(scale, 0, 0, scale, edge * scale, edge * scale);
    return g;
  }

  // Screen pixels per canvas pixel, and where the canvas is (it keeps its shape inside its box)
  function onScreen() {
    const c = el('maps-view'), r = c.getBoundingClientRect(), s = Math.min(r.width / c.width, r.height / c.height);
    return { s, x: r.x + (r.width - c.width * s) / 2, y: r.y + (r.height - c.height * s) / 2 };
  }
  function toMap(e) {
    const o = onScreen();
    return { x: ((e.clientX - o.x) / o.s) / view.scale - view.edge, y: ((e.clientY - o.y) / o.s) / view.scale - view.edge };
  }

  // ---- Placing the ground ---------------------------------------------------------
  const HANDLES = [[0, 0], [.5, 0], [1, 0], [1, .5], [1, 1], [.5, 1], [0, 1], [0, .5]];
  const CURSORS = ['nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize'];

  async function place(map, src, box, start) {
    const sky = await pictureOf(map, 'sky');
    placing = { map, src, box: { ...box }, start: { ...start }, drag: null };
    setView(map, map.size.w * 0.05);
    // The background does not change meanwhile, so it is drawn once
    const [back, g] = canvas(map.size.w * view.scale, map.size.h * view.scale);
    cover(g, sky, back.width, back.height);
    if (map.wet) {
      g.fillStyle = 'rgb(40 120 230 / .45)';
      g.fillRect(0, back.height - 120 * view.scale, back.width, 120 * view.scale);
    }
    placing.back = back;
    el('maps-water').hidden = !map.wet;
    for (const [id, on] of [['maps-adjust', true], ['maps-parts', false], ['maps-note', false]]) el(id).hidden = !on;
    el('maps-list').inert = true;
    el('maps-close').disabled = true;
    const v = el('maps-view');
    v.classList.add('placing');
    v.tabIndex = 0;
    v.setAttribute('aria-label', 'Ground. Arrow keys move it, plus and minus resize it.');
    redraw();
    v.focus({ preventScroll: true });
  }

  function stopPlacing() {
    placing = null;
    for (const [id, on] of [['maps-adjust', false], ['maps-parts', true], ['maps-note', true]]) el(id).hidden = !on;
    el('maps-list').inert = false;
    el('maps-close').disabled = false;
    const v = el('maps-view');
    v.classList.remove('placing');
    v.removeAttribute('tabindex');
    v.removeAttribute('aria-label');
    v.style.cursor = '';
  }

  function redraw() {
    const { map, src, box, back, start } = placing, c = el('maps-view'), g = c.getContext('2d');
    const { w, h } = map.size, unit = 1 / (view.scale * onScreen().s); // one screen pixel
    g.save();
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, c.width, c.height);
    g.restore();
    g.drawImage(back, 0, 0, w, h);
    g.drawImage(src, box.x, box.y, box.w, box.h);
    g.beginPath(); // dims what will be cut off
    g.rect(-view.edge, -view.edge, w + 2 * view.edge, h + 2 * view.edge);
    g.rect(0, 0, w, h);
    g.fillStyle = 'rgb(20 32 46 / .78)';
    g.fill('evenodd');
    g.lineWidth = unit;
    g.strokeStyle = '#c3cfdb';
    g.strokeRect(0, 0, w, h);
    g.lineWidth = 2 * unit;
    g.strokeStyle = '#ffa51f';
    g.strokeRect(box.x, box.y, box.w, box.h);
    for (const [hx, hy] of HANDLES) {
      const r = 6 * unit, x = box.x + box.w * hx, y = box.y + box.h * hy;
      g.fillStyle = '#ffa51f';
      g.fillRect(x - r, y - r, 2 * r, 2 * r);
      g.strokeStyle = '#14202e';
      g.lineWidth = 1.5 * unit;
      g.strokeRect(x - r, y - r, 2 * r, 2 * r);
    }
    el('maps-size').value = 100 * Math.sqrt(box.w * box.h / (start.w * start.h));
  }

  function resize(factor) { // around the middle
    const b = placing.box, w = Math.max(20, b.w * factor), h = Math.max(20, b.h * factor);
    placing.box = { x: b.x + (b.w - w) / 2, y: b.y + (b.h - h) / 2, w, h };
    redraw();
  }

  function handleAt(p) {
    const reach = 13 / (view.scale * onScreen().s), b = placing.box;
    let best = -1, least = reach;
    HANDLES.forEach(([hx, hy], i) => {
      const d = Math.max(Math.abs(p.x - b.x - b.w * hx), Math.abs(p.y - b.y - b.h * hy));
      if (d <= least) { best = i; least = d; }
    });
    return best;
  }

  function dragTo(p, free) {
    const { drag, map } = placing, b = drag.box, snap = 8 / (view.scale * onScreen().s);
    const dx = p.x - drag.from.x, dy = p.y - drag.from.y;
    const near = (v, edges) => edges.find(e => Math.abs(v - e) < snap) ?? v; // edges of the map attract
    const { w: W, h: H } = map.size;
    if (drag.handle < 0) {
      let x = b.x + dx, y = b.y + dy;
      x = near(x, [0, W - b.w]); y = near(y, [0, H - b.h]);
      placing.box = { ...b, x, y };
    } else {
      const [hx, hy] = HANDLES[drag.handle], least = 20;
      const side = (at, size, d, handle, edge) => { // new start and size along one direction
        if (handle === .5) return [at, size];
        const fixed = handle ? at : at + size, moved = near((handle ? at + size : at) + d, [0, edge]);
        const len = Math.max(least, handle ? moved - fixed : fixed - moved);
        return [handle ? fixed : fixed - len, len];
      };
      let [x, w] = side(b.x, b.w, dx, hx, W), [y, h] = side(b.y, b.h, dy, hy, H);
      if (hx !== .5 && hy !== .5 && !free) { // corners keep the shape
        const s = Math.max(w / b.w, h / b.h);
        w = b.w * s; h = b.h * s;
        x = hx ? b.x : b.x + b.w - w;
        y = hy ? b.y : b.y + b.h - h;
      }
      placing.box = { x, y, w, h };
    }
    redraw();
  }

  function setUpPlacing() {
    const v = el('maps-view');
    v.onpointerdown = e => {
      if (!placing || e.button) return;
      e.preventDefault();
      v.focus({ preventScroll: true });
      v.setPointerCapture(e.pointerId);
      const from = toMap(e);
      placing.drag = { from, handle: handleAt(from), box: { ...placing.box } };
    };
    v.onpointermove = e => {
      if (!placing) return;
      const p = toMap(e);
      if (placing.drag) return dragTo(p, e.shiftKey);
      const i = handleAt(p);
      v.style.cursor = i < 0 ? 'move' : CURSORS[i % 4];
    };
    v.onpointerup = v.onpointercancel = () => { if (placing) placing.drag = null; };
    v.onkeydown = e => {
      if (!placing) return;
      const step = (e.shiftKey ? .002 : .01) * placing.map.size.w;
      const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (move) { placing.box.x += move[0]; placing.box.y += move[1]; redraw(); }
      else if (e.key === '+' || e.key === '=') resize(1.05);
      else if (e.key === '-') resize(1 / 1.05);
      else return;
      e.preventDefault();
    };
    el('maps-size').oninput = e => {
      const { box, start } = placing;
      resize(e.target.value / 100 / Math.sqrt(box.w * box.h / (start.w * start.h)));
    };
    for (const b of el('maps-adjust').querySelectorAll('[data-place]'))
      b.onclick = () => {
        const { map, src, start } = placing, { w: W, h: H } = map.size, shape = { w: src.width, h: src.height };
        placing.box = {
          fit: () => fitBox(shape, map),
          wide: () => ({ x: 0, y: H - W * shape.h / shape.w, w: W, h: W * shape.h / shape.w }),
          stretch: () => ({ x: 0, y: 0, w: W, h: H }),
          start: () => ({ ...start }),
        }[b.dataset.place]();
        redraw();
      };
    el('maps-save').onclick = () => {
      const { map, src, box, start } = placing;
      work(map, async () => {
        const [c, g] = drawGround(map, src, box);
        checkGround(map, c, g);
        const where = await keep(GROUND, map, await encode(c, 'image/png'));
        sources[map.id] = { src, box, start };
        stopPlacing();
        return `Ground changed. ${where}`;
      });
    };
    el('maps-cancel').onclick = () => { const { map } = placing; stopPlacing(); say(''); show(map); };
  }

  // ---- Window -------------------------------------------------------------------
  function say(text, bad) {
    el('maps-status').textContent = text;
    el('maps-status').classList.toggle('bad', !!bad);
  }

  // Runs a task with the window blocked, then shows its message and the result
  async function work(map, task) {
    el('maps').inert = true;
    say('Working…');
    try {
      say(await task() || '');
      if (!placing) await updatePreview(map);
    } catch (e) {
      console.warn(e);
      say(e.message, true);
    }
    el('maps').inert = false;
    if (placing) el('maps-view').focus({ preventScroll: true });
    else await show(map);
  }

  function choose(part, file) {
    const map = current;
    if (!file || placing) return;
    work(map, async () => {
      const img = await picture(file);
      if (part === SKY) return `Background changed. ${await keep(SKY, map, await convertSky(map, img))}`;
      const exact = exactBox(sizeOf(img), map), { src, box } = trim(img, exact || fitBox(sizeOf(img), map));
      const start = exact ? box : fitBox({ w: src.width, h: src.height }, map); // see-through edges do not count
      await place(map, src, start, start);
    });
  }

  function adjust() {
    const map = current;
    work(map, async () => {
      let s = sources[map.id];
      if (!s) {
        s = trim(await pictureOf(map, 'map'), groundBox(map));
        s.start = s.box;
      }
      await place(map, s.src, s.box, s.start);
    });
  }

  function download(part) {
    const bytes = bytesOf(current, part.key), a = document.createElement('a');
    a.href = URL.createObjectURL(blobOf(bytes));
    a.download = `${current.id}-${part.title.toLowerCase()}.${isPng(bytes) ? 'png' : 'jpg'}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  function build() {
    el('maps-list').replaceChildren(...maps.map(map => {
      const b = document.createElement('button');
      b.dataset.id = map.id;
      b.append(new Image(96, 72), map.name);
      b.firstChild.alt = '';
      b.onclick = () => { say(''); show(map); };
      return b;
    }));
    el('maps-parts').replaceChildren(...PARTS.map(part => {
      const box = document.createElement('section'), row = document.createElement('div'), input = document.createElement('input');
      box.innerHTML = `<h3>${part.title}</h3><p>${part.help}</p>`;
      row.className = 'row';
      Object.assign(input, { type: 'file', accept: 'image/*', hidden: true });
      const button = (text, what, action) => {
        const b = document.createElement('button');
        b.textContent = text;
        b.setAttribute('aria-label', `${what} ${part.title.toLowerCase()}`);
        b.onclick = action;
        row.append(b);
        return b;
      };
      button('Choose picture', 'Choose picture for', () => input.click()).className = 'main';
      if (part === GROUND) button('Move and resize', 'Move and resize', adjust);
      button('Download', 'Download', () => download(part));
      part.undo = button('Undo changes', 'Undo changes to', () => {
        const map = current;
        work(map, async () => { await undo(part, map); return `${part.title} is the original again.`; });
      });
      input.onchange = () => { choose(part, input.files[0]); input.value = ''; };
      box.append(row, input);
      box.ondragover = e => { e.preventDefault(); box.classList.add('drop'); };
      box.ondragleave = () => box.classList.remove('drop');
      box.ondrop = e => { e.preventDefault(); box.classList.remove('drop'); choose(part, e.dataTransfer.files[0]); };
      return box;
    }));
    const local = /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(location.hostname);
    el('maps-note').textContent = canSave
      ? 'Your pictures are in the folders user_bg and user_map, beside the game. You can change them there too: reload the page to see it.'
      : local ? 'Changes are kept in this browser. To save them in the folders user_bg and user_map, start the game with "python3 serve.py" instead.'
        : 'Changes are kept in this browser.';
    setUpPlacing();
    el('maps-close').onclick = () => el('maps').close();
    el('maps').oncancel = e => { // the Esc key
      if (!placing) return;
      e.preventDefault();
      el('maps-cancel').click();
    };
    el('maps').onclose = () => { if (placing) stopPlacing(); el('play').focus(); };
    // A picture dropped beside the boxes must not replace the page
    for (const type of ['dragover', 'drop']) el('maps').addEventListener(type, e => e.preventDefault());
  }

  function thumbnail(map) {
    const img = el('maps-list').querySelector(`[data-id="${map.id}"] img`);
    URL.revokeObjectURL(img.src);
    img.src = URL.createObjectURL(blobOf(bytesOf(map, 'preview')));
  }

  async function show(map) {
    current = map;
    for (const b of el('maps-list').children) b.setAttribute('aria-pressed', b.dataset.id === map.id);
    thumbnail(map);
    const changed = PARTS.filter(p => map.changed[p.key]).map(p => p.title.toLowerCase());
    el('maps-name').textContent = `${map.name}${changed.length ? ` (${changed.join(' and ')} changed)` : ''}. ` +
      `The whole map is ${map.size.w} × ${map.size.h} pixels.`;
    for (const p of PARTS) p.undo.disabled = !map.changed[p.key];
    const [c, g] = canvas(1400 * Math.min(1, map.size.w / map.size.h), 1400 * Math.min(1, map.size.h / map.size.w));
    g.scale(c.width / map.size.w, c.height / map.size.h);
    await paint(map, g);
    if (current !== map || placing) return;
    setView(map, 0).drawImage(c, 0, 0, map.size.w, map.size.h);
  }

  function open() {
    if (!el('maps-list').children.length) {
      build();
      maps.forEach(thumbnail);
    }
    say(problems.splice(0).join(' '), true);
    el('maps').showModal();
    show(current || maps[0]);
  }

  return { load, open };
})();
