// The bridge: a small raymarched scene drawn at one sample per character cell,
// then printed through a glyph atlas. "Pons" is Latin for bridge.
const GLYPHS = " .`:-~=+/\\|*x#%@";
const VERT = `#version 300 es
void main(){ vec2 p = vec2((gl_VertexID<<1)&2, gl_VertexID&2); gl_Position = vec4(p*2.-1.,0.,1.); }`;

const SCENE = `#version 300 es
precision highp float;
uniform vec2 uGrid; uniform float uAspect, uTime; uniform vec2 uMouse, uCenter; uniform float uZoom;
uniform vec3 uPtr; // cursor in cells, and how present it is
uniform vec3 uRip[4]; // ripple centre in cells, and its age (negative when unused)
uniform float uReveal; uniform vec2 uTurn;
out vec4 o;
const float GAP = 2.2;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453); }
float noise(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.-2.*f);
  return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y); }
float box(vec3 p, vec3 b){ vec3 q=abs(p)-b; return length(max(q,0.))+min(max(q.x,max(q.y,q.z)),0.); }
vec3 bend(vec3 p){ p.y += .022*p.x*p.x; return p; }
float coinX(float x){ return mod(x - uTime*.32 + 1.4, 2.8) - 1.4; }
vec2 map(vec3 p){
  p = bend(p);
  float qx = p.x - GAP*round(p.x/GAP);
  float c = length(vec2(qx, p.y+1.)) - .84;
  vec2 r = vec2(max(box(p-vec3(0,-.27,0), vec3(6.5,.75,.55)), -c), 1.);
  float ring = max(max(abs(c-.05)-.06, abs(p.z)-.62), -p.y-1.);
  if (ring < r.x) r = vec2(ring, 2.);
  float hx = p.x - GAP*(floor(p.x/GAP)+.5);
  float pier = box(vec3(hx, p.y+1.06, p.z), vec3(.27,.13,.78));
  if (pier < r.x) r = vec2(pier, 1.);
  float rail = box(vec3(p.x, p.y-.55, abs(p.z)-.5), vec3(6.5,.1,.05));
  if (rail < r.x) r = vec2(rail, 1.);
  float coin = max(length(vec2(coinX(p.x), p.y-.97))-.47, abs(p.z)-.075);
  if (coin < r.x) r = vec2(coin, 3.);
  return r;
}
vec3 normalAt(vec3 p){ vec2 e=vec2(.004,0.); return normalize(vec3(
  map(p+e.xyy).x-map(p-e.xyy).x, map(p+e.yxy).x-map(p-e.yxy).x, map(p+e.yyx).x-map(p-e.yyx).x)); }
void main(){
  vec2 cell = floor(gl_FragCoord.xy);
  // Cells are taller than wide, so distances are measured in cell widths.
  vec2 q = gl_FragCoord.xy*vec2(1.,1.6), away = q-uPtr.xy;
  float near = exp(-dot(away,away)/520.)*uPtr.z, ring = 0.;
  for (int i=0;i<4;i++) if (uRip[i].z >= 0.) {
    vec2 d = q-uRip[i].xy; float k = exp(-pow((length(d)-uRip[i].z*62.)/5., 2.))*exp(-uRip[i].z*1.5);
    if (k > ring && k > near) away = d;
    ring = max(ring, k);
  }
  vec2 uv = (gl_FragCoord.xy/uGrid - uCenter)*vec2(uAspect,1.)*uZoom;
  // Backdrop: a quiet field of strokes that drifts with a slow flow.
  float flow = noise(cell*.045 + vec2(uTime*.05, -uTime*.03));
  float g = 8. + floor(hash(cell)*3.);
  float on = step(.62 - .5*max(near, ring), hash(cell+7.3));
  vec3 col = (vec3(.36,.47,.66)*(.10 + .34*smoothstep(.55,.95,flow)) + vec3(.30,.55,1.)*max(near*.8, ring))*on*mix(.45, 1., smoothstep(-.35, .1, uv.x/uZoom/uAspect));
  // Around the cursor and along a ripple the strokes turn to follow the circle: - / | and backslash.
  if (max(near, ring) > .16) { float a = mod(atan(away.y, away.x)/3.14159*4. + 2.5, 4.); g = a < 1. ? 4. : a < 2. ? 8. : a < 3. ? 10. : 9.; }
  float glyph = on > 0. ? g : 0.;
  col *= smoothstep(0., .3, uReveal);
  vec4 back = vec4(col, glyph);

  float yaw = .50 + .07*sin(uTime*.2) + uMouse.x*.16 + uTurn.x, pitch = .20 + uMouse.y*.05 + uTurn.y;
  vec3 ro = vec3(sin(yaw)*cos(pitch), sin(pitch), cos(yaw)*cos(pitch))*8.5;
  vec3 f = normalize(-ro), s = normalize(cross(f, vec3(0,1,0))), u = cross(s,f);
  vec3 rd = normalize(f*2.3 + s*uv.x*2. + u*uv.y*2.);
  float t = 4., m = 0.;
  for (int i=0;i<90;i++){ vec2 h = map(ro+rd*t); if (h.x < .003*t){ m = h.y; break; } t += h.x*.8; if (t > 17.) break; }
  float tw = (-1.22-ro.y)/rd.y;
  if (tw > 0. && (m == 0. || tw < t)) { m = 4.; t = tw; }
  vec3 p = ro+rd*t;
  float fade = smoothstep(5.8, 2.6, abs(p.x));
  if (m == 4.) {
    fade *= smoothstep(4.2, .6, abs(p.z - .4));
    float w = sin(p.z*7. + sin(p.x*1.6+uTime*.6)*1.3 + uTime*.9)*.5+.5;
    w *= noise(p.xz*vec2(1.2,3.)+uTime*.15);
    float under = smoothstep(1.5,.2,abs(p.z));
    float l = (w*.75 + under*.12 + ring*.6 + near*.16)*fade;
    if (l > .13) { col = mix(vec3(.16,.32,.62), vec3(.40,.66,1.), w)*(.35+l); glyph = l > .42 ? 6. : l > .24 ? 5. : 4.; }
  } else if (m > 0.) {
    vec3 n = normalAt(p);
    float d = max(dot(n, normalize(vec3(.35,.75,.6))), 0.);
    float l = .20 + .80*d + .22*pow(1.-max(dot(n,-rd),0.), 3.);
    vec3 b = bend(p), tint = vec3(.86,.89,.93);
    if (m == 1.) {
      float row = floor(b.y*5.5), mort = min(fract(b.y*5.5), fract(b.x*2.4 + mod(row,2.)*.5)*1.6);
      l *= mort < .16 ? .55 : .82 + .3*hash(vec2(row, floor(b.x*2.4 + mod(row,2.)*.5)));
      if (abs(n.z) < .3 && n.y < .3) l *= .5;
    } else if (m == 2.) { tint = vec3(.36,.62,1.); l = l*.85+.18; }
    else {
      vec2 q = vec2(coinX(p.x), b.y-.97);
      float a = -uTime*.32/.47; q = mat2(cos(a),-sin(a),sin(a),cos(a))*q;
      float r = length(q), arch = abs(length(q-vec2(0,-.12))-.19);
      bool mark = (arch < .055 && q.y > -.12) || (abs(q.y+.15) < .045 && abs(q.x) < .29);
      tint = r > .37 ? vec3(.93,.95,.98) : mark ? vec3(.45,.72,1.) : vec3(.22,.40,.75);
      l = r > .37 ? l*1.1 : mark ? 1. : l*.62;
    }
    l = clamp(l + near*.2 + ring*.4, 0., 1.)*fade;
    if (l > .05) { col = tint*(.22+.78*l); glyph = 1. + floor(l*14.4); }
  }
  // Opening: the bridge is laid across from left to right, with loose glyphs at the working edge.
  if (uReveal < 1. && m > 0.) {
    float edge = mix(-7., 8., uReveal) - p.x + (hash(cell)-.5)*1.4;
    if (edge < 0.) { col = back.rgb; glyph = back.a; }
    else if (edge < 1.1 && glyph > 0.) { glyph = 1. + floor(hash(cell + floor(uTime*18.))*14.); col = vec3(.36,.62,1.); }
  }
  o = vec4(col, glyph/255.);
}`;

const PRINT = `#version 300 es
precision highp float;
uniform sampler2D uScene, uAtlas; uniform vec2 uCell; uniform float uCount;
out vec4 o;
void main(){
  vec4 c = texelFetch(uScene, ivec2(gl_FragCoord.xy/uCell), 0);
  vec2 f = fract(gl_FragCoord.xy/uCell);
  float g = floor(c.a*255.+.5);
  float a = texture(uAtlas, vec2((g+f.x)/uCount, 1.-f.y)).r;
  o = vec4(c.rgb*a, a*max(c.r, max(c.g, c.b))); // dim glyphs must never darken the page
}`;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function program(gl, frag) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, frag]]) {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  return { p, u: (n) => gl.getUniformLocation(p, n) };
}

export async function mountBridge(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false });
  if (!gl) return;
  await document.fonts.load('500 16px "IBM Plex Mono"').catch(() => {});
  const scene = program(gl, SCENE), print = program(gl, PRINT);
  gl.bindVertexArray(gl.createVertexArray());
  const sceneTex = gl.createTexture(), atlas = gl.createTexture(), fbo = gl.createFramebuffer();
  const setup = (tex, filter) => { gl.bindTexture(gl.TEXTURE_2D, tex);
    for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, filter);
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE); };
  let cw = 0, ch = 0, gw = 0, gh = 0, narrow = false;

  function resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2), w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    narrow = w < 900;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const px = narrow ? 5 : 6;
    cw = Math.round(px * dpr); ch = Math.round(px * 1.6 * dpr);
    gw = Math.ceil(canvas.width / cw); gh = Math.ceil(canvas.height / ch);
    setup(sceneTex, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gw, gh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const c = document.createElement('canvas'); c.width = cw * GLYPHS.length; c.height = ch;
    const x = c.getContext('2d'); x.fillStyle = '#000'; x.fillRect(0, 0, c.width, ch);
    x.fillStyle = '#fff'; x.font = `500 ${ch * .92}px "IBM Plex Mono", monospace`; x.textAlign = 'center'; x.textBaseline = 'middle';
    [...GLYPHS].forEach((g, i) => x.fillText(g, (i + .5) * cw, ch * .52));
    setup(atlas, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
  }

  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const mouse = [0, 0], eased = [0, 0], turn = [0, 0], turnTo = [0, 0], spot = [0, 0, 0], ripples = [];
  let movedAt = -1e9, drag = null, openedAt = 0;
  // The full opening plays once per visit; coming back to Home gets a shorter one.
  let opening = 1700;
  try { if (sessionStorage.getItem('ponspan.opened')) opening = 750; sessionStorage.setItem('ponspan.opened', '1'); } catch { /* storage is off */ }
  const cellAt = (e) => { const b = canvas.getBoundingClientRect(), k = canvas.width / b.width; return [(e.clientX - b.left) * k / cw, (b.bottom - e.clientY) * k / ch * 1.6]; };
  addEventListener('pointermove', (e) => {
    mouse[0] = e.clientX / innerWidth * 2 - 1; mouse[1] = 1 - e.clientY / innerHeight * 2;
    const at = cellAt(e);
    if (spot[2] < .02) [spot[0], spot[1]] = at;
    [spot[3], spot[4]] = at; movedAt = performance.now();
    if (drag) { turnTo[0] = clamp(drag.turn[0] - (e.clientX - drag.x) * .005, -1, .5); turnTo[1] = clamp(drag.turn[1] + (e.clientY - drag.y) * .002, -.12, .35); }
  }, { passive: true });
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    ripples.unshift([...cellAt(e), performance.now()]); ripples.length = Math.min(ripples.length, 4);
    drag = { x: e.clientX, y: e.clientY, turn: [...turn] }; canvas.classList.add('held');
  });
  const release = () => { drag = null; turnTo.fill(0); canvas.classList.remove('held'); };
  addEventListener('pointerup', release); addEventListener('pointercancel', release); addEventListener('blur', release);

  function draw(time) {
    if (!gw) return;
    const now = performance.now(), calm = still.matches;
    eased.forEach((v, i) => { eased[i] = calm ? 0 : v + (mouse[i] - v) * .06; });
    turn.forEach((v, i) => { turn[i] = calm ? 0 : v + (turnTo[i] - v) * (drag ? .25 : .045); });
    if (spot.length > 3) { spot[0] += (spot[3] - spot[0]) * .22; spot[1] += (spot[4] - spot[1]) * .22; }
    spot[2] = calm ? 0 : spot[2] + ((now - movedAt < 1600 ? 1 : 0) - spot[2]) * .07;
    openedAt ||= now;
    const x = calm ? 1 : Math.min(1, (now - openedAt) / opening), reveal = x < .5 ? 2 * x * x : 1 - 2 * (1 - x) ** 2;
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sceneTex, 0);
    gl.viewport(0, 0, gw, gh); gl.useProgram(scene.p);
    gl.uniform2f(scene.u('uGrid'), gw, gh); gl.uniform1f(scene.u('uAspect'), canvas.width / canvas.height);
    gl.uniform1f(scene.u('uTime'), time); gl.uniform2f(scene.u('uMouse'), ...eased);
    gl.uniform3f(scene.u('uPtr'), spot[0], spot[1], spot[2]); gl.uniform2f(scene.u('uTurn'), ...turn); gl.uniform1f(scene.u('uReveal'), reveal);
    gl.uniform3fv(scene.u('uRip'), [0, 1, 2, 3].flatMap((i) => { const r = ripples[i], age = r ? (now - r[2]) / 1000 : -1; return r && age < 4 && !calm ? [r[0], r[1], age] : [0, 0, -1]; }));
    gl.uniform2f(scene.u('uCenter'), narrow ? .5 : canvas.clientWidth < 1300 ? .86 : .74, narrow ? .24 : .47); gl.uniform1f(scene.u('uZoom'), narrow ? 2.1 : 1.22);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height); gl.useProgram(print.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, sceneTex); gl.uniform1i(print.u('uScene'), 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, atlas); gl.uniform1i(print.u('uAtlas'), 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform2f(print.u('uCell'), cw, ch); gl.uniform1f(print.u('uCount'), GLYPHS.length);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  let visible = true, raf = 0, last = 0;
  const loop = (ms) => { raf = requestAnimationFrame(loop); if (ms - last > 32) { last = ms; draw(ms / 1000 + 20); } };
  const sync = () => { cancelAnimationFrame(raf); raf = 0; if (still.matches) draw(20); else if (visible && !document.hidden) raf = requestAnimationFrame(loop); };
  new ResizeObserver(() => { resize(); draw(last / 1000 + 20); }).observe(canvas);
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; sync(); }).observe(canvas);
  document.addEventListener('visibilitychange', sync); still.addEventListener('change', sync);
  resize(); draw(20); sync();
}

/** Keeps the launch coin alive: light follows the cursor, and a press flips it. Draws only while something moves. */
export function mountCoin(canvas) {
  const still = matchMedia('(prefers-reduced-motion: reduce)'), light = [-.5, -.8], to = [-.5, -.8];
  let img = null, flipAt = 0, raf = 0;
  const frame = () => {
    raf = 0;
    const t = flipAt ? Math.min(1, (performance.now() - flipAt) / 700) : 1;
    if (t === 1) flipAt = 0;
    light.forEach((v, i) => { light[i] = v + (to[i] - v) * .14; });
    printCoin(canvas, img, light, Math.cos((1 - (1 - t) ** 3) * Math.PI * 2));
    if (flipAt || Math.hypot(to[0] - light[0], to[1] - light[1]) > .01) wake();
  };
  const wake = () => { raf ||= requestAnimationFrame(frame); };
  addEventListener('pointermove', (e) => {
    if (still.matches) return;
    const b = canvas.getBoundingClientRect(), x = e.clientX - b.left - b.width / 2, y = e.clientY - b.top - b.height / 2, r = Math.hypot(x, y) || 1, k = Math.min(1, r / (b.width / 2)) * .95;
    to[0] = x / r * k; to[1] = y / r * k; wake();
  }, { passive: true });
  const flip = () => { if (!still.matches) { flipAt = performance.now(); wake(); } };
  canvas.addEventListener('pointerdown', flip);
  addEventListener('resize', wake);
  document.fonts.load('500 16px "IBM Plex Mono"').finally(wake);
  return (next) => { img = next; flip(); wake(); };
}
/** Prints an image as a character coin on a 2D canvas (used for launch logos). `turn` runs from 1 (facing) to -1. */
function printCoin(canvas, img, [lx, ly], turn) {
  const cols = 64, rows = 40, dpr = Math.min(devicePixelRatio || 1, 2);
  const w = canvas.clientWidth, cw = w / cols, ch = w / rows;
  canvas.width = w * dpr; canvas.height = w * dpr;
  const src = document.createElement('canvas'); src.width = cols; src.height = rows;
  const s = src.getContext('2d', { willReadFrequently: true });
  if (img) { const k = Math.min(img.width, img.height); s.drawImage(img, (img.width - k) / 2, (img.height - k) / 2, k, k, cols * .14, rows * .14, cols * .72, rows * .72); }
  const d = s.getImageData(0, 0, cols, rows).data, x = canvas.getContext('2d');
  x.scale(dpr, dpr); x.font = `500 ${ch * .95}px "IBM Plex Mono", monospace`; x.textAlign = 'center'; x.textBaseline = 'middle';
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const wide = Math.max(.06, Math.abs(turn)), u = ((i + .5) / cols * 2 - 1) / wide, v = (j + .5) / rows * 2 - 1, r = Math.hypot(u, v), from = clamp(Math.round((u + 1) / 2 * cols - .5), 0, cols - 1), k = (j * cols + from) * 4;
    let g = ' ', c = '';
    if (r < .98 && r > .8) { const l = clamp(.5 + .5 * (u * lx + v * ly), 0, 1); g = '=+*x#%@'[Math.floor(l * 6.9)] ?? '#'; c = `rgba(214,224,240,${.45 + l * .5})`; }
    else if (r <= .76) {
      const a = d[k + 3] / 255, l = clamp((d[k] * .3 + d[k + 1] * .59 + d[k + 2] * .11) / 255 + (u * lx + v * ly) * .22, 0, 1);
      if (a > .2) { g = '.:-=+*x#%@'[Math.min(9, Math.floor(l * 10))]; const lift = (n) => Math.round(60 + n * .76); c = `rgb(${lift(d[k])},${lift(d[k + 1])},${lift(d[k + 2])})`; }
      else { g = (i + j) % 3 ? '.' : ':'; c = 'rgba(91,157,255,.38)'; }
    }
    if (c) { x.fillStyle = c; x.fillText(g, (i + .5) * cw, (j + .5) * ch); }
  }
}
