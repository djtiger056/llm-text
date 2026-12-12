import * as THREE from '/wall-assets/three.module.min.js';

const TAU = 2 * Math.PI;
const V = THREE.Vector3;
const colors = { up: '#38ffdb', down: '#ff486a', degraded: '#ffab41', recovering: '#8fafff', unknown: '#9aaec6' };

// The geography is the surface material. Target positions are abstract orbital slots.
async function surfaceMap() {
  const response = await fetch('/wall-assets/land.json');
  if (!response.ok) throw new Error('Land data unavailable');
  const atlas = await response.json();
  const land = window.topojson.feature(atlas, atlas.objects.land);
  const mask = document.createElement('canvas');
  mask.width = 2048;
  mask.height = 1024;
  const ctx = mask.getContext('2d');
  ctx.fillRect(0, 0, mask.width, mask.height);
  ctx.fillStyle = '#f00';
  ctx.strokeStyle = '#ff0';
  ctx.lineWidth = 2;
  for (const feature of land.features) {
    const geometry = feature.geometry;
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    for (const polygon of polygons) {
      ctx.beginPath();
      for (const ring of polygon) {
        ring.forEach(([lon, lat], i) => {
          const x = (lon + 180) / 360 * mask.width, y = (90 - lat) / 180 * mask.height;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.closePath();
      }
      ctx.fill('evenodd');
      ctx.stroke();
    }
  }
  return new THREE.CanvasTexture(mask);
}

const globeVertex = `
  varying vec3 local, viewN;
  void main() {
    local = normal;
    viewN = normalMatrix * normal;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0);
  }`;

const globeFragment = `
  varying vec3 local, viewN;
  uniform sampler2D land;
  uniform float time;
  float grid(vec2 p){
    vec2 s = abs(fract(p - .5) - .5) / max(fwidth(p), vec2(.0001));
    return 1. - smoothstep(.0, .88, min(s.x,s.y));
  }
  void main() {
    vec3 n = normalize(local), face = normalize(viewN);
    vec2 p = vec2(.5 + atan(n.x,n.z)/6.2831853, .5 + asin(clamp(n.y,-1.,1.))/3.14159265);
    vec2 map = texture2D(land,p).rg;
    float edge = 1.-max(face.z,0.);
    float key = max(0.,dot(face,normalize(vec3(-.6,.7,.25))));
    vec2 cells = p*vec2(300.,150.);
    float dots = 1.-smoothstep(.17,.41,length(fract(cells)-.5));
    dots = mix(dots,.25,smoothstep(.55,1.3,length(fwidth(cells))));
    float sparkle = fract(sin(dot(floor(cells),vec2(17.23,42.14)))*1387.87);
    float band = pow(max(0.,cos(6.2831853*p.y-time*.62)),40.);
    vec3 color = vec3(.008,.046,.115) + vec3(.015,.10,.24)*(key+.4*edge);
    color += vec3(.022,.19,.33)*grid(p*vec2(24.,12.))*.65;
    color += vec3(.025,.18,.26)*map.x*(.48+key);
    color += vec3(.17,.78,1.)*map.x*dots*(.48+.42*sparkle+.4*key+.4*band);
    color += vec3(.20,.73,1.)*map.y*.67;
    color += vec3(.016,.24,.6)*pow(edge,1.8) + vec3(.36,.9,1.)*pow(edge,8.);
    color += vec3(.06,.44,.68)*pow(max(0.,dot(face,normalize(vec3(-.6,.8,.1)))),18.);
    gl_FragColor = vec4(color,1.);
  }`;

function halo() {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(4.8, 4.8), new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `varying vec2 v; void main(){ v=position.xy; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `varying vec2 v; void main(){
      float d = max(0.,length(v)-1.);
      float key = clamp(.68 + v.y*.35-v.x*.24,.35,1.);
      vec3 c = vec3(.13,.64,1.)*exp(-d*31.) + vec3(.03,.32,.82)*exp(-d*5.);
      gl_FragColor=vec4(c*key,1.);
    }`
  }));
  mesh.position.z = -1.1;
  // Keep the transparent canvas clear outside the glow, including on premultiplied contexts.
  mesh.material.blending = THREE.CustomBlending;
  mesh.material.blendSrc = THREE.OneFactor;
  mesh.material.blendDst = THREE.OneFactor;
  mesh.material.blendSrcAlpha = THREE.ZeroFactor;
  mesh.material.blendDstAlpha = THREE.OneFactor;
  return mesh;
}

// All linework shares the camera's world scale, including the elliptical HUD below the sphere.
function stroke(parent, points, color, opacity, dashed = false) {
  const options = { color, transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending };
  const material = dashed ? new THREE.LineDashedMaterial({ ...options, dashSize: .018, gapSize: .035 })
    : new THREE.LineBasicMaterial(options);
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), material);
  if (dashed) line.computeLineDistances();
  parent.add(line);
  return line;
}

function ellipse(a, radius, incline, tilt) {
  const x = radius * Math.cos(a), z = radius * Math.sin(a);
  return new V(x, z * incline, z * Math.sqrt(1 - incline * incline)).applyAxisAngle(Z, tilt);
}
const Z = new V(0, 0, 1);
const sample = (fn, count = 160) => Array.from({ length: count + 1 }, (_, i) => fn(i / count));

function instrument(scene) {
  const base = new THREE.Group();
  base.position.y = -1.03;
  scene.add(base);
  for (const [r, alpha, dash] of [[.6,.6], [.74,.6,true], [.92,.4], [1.28,.34], [1.32,.5,true], [1.65,.18], [2.06,.16,true]]) {
    stroke(base, sample(t => ellipse(t * TAU, r, -.107, 0)), 0x23baff, alpha, dash);
  }
  const rotor = new THREE.Group();
  const ticks = [];
  for (let i = 0; i < 180; i++) {
    const a = TAU * i / 180;
    ticks.push(ellipse(a, 1.03, 0, 0), ellipse(a, i % 5 ? 1.09 : 1.18, 0, 0));
  }
  rotor.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(ticks),
    new THREE.LineBasicMaterial({ color: 0x45ccff, transparent: true, opacity: .6 })));
  rotor.rotation.x = .107;
  base.add(rotor);
  for (const sign of [1,-1]) {
    const dial = sample(t => new V(sign * Math.cos((t-.5)*1.85)*1.34,Math.sin((t-.5)*1.85)*1.34,-1.2));
    stroke(scene, dial, 0x3687aa, .32, true);
    for (const y of [-.62, .62]) {
      stroke(scene, [new V(1.16*sign,y,-1),new V(1.48*sign,y,-1), new V(1.61*sign,y*1.2,-1), new V(2.4*sign,y*1.2,-1)], 0x229dcf,.25);
    }
  }
  return rotor;
}

function stars(scene) {
  const coords = [];
  for (let i = 0; i < 1600; i++) coords.push((Math.random()-.5)*11,(Math.random()-.5)*4,-2-Math.random()*2);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(coords,3));
  const points = new THREE.Points(geo, new THREE.PointsMaterial({ size: 1.25, transparent: true, opacity: .48, color: 0x68ceff, sizeAttenuation: false }));
  scene.add(points);
  return points;
}

// One sprite per target, plus small moving light heads on the telemetry paths.
function beaconTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  const light = ctx.createRadialGradient(64,64,0,64,64,64);
  for (const [stop, alpha] of [[0,1],[.15,1],[.18,.68],[.28,.26],[.55,.08],[1,0]]) {
    light.addColorStop(stop, `rgba(255,255,255,${alpha})`);
  }
  ctx.fillStyle = light;
  ctx.fillRect(0,0,128,128);
  return new THREE.CanvasTexture(c);
}

function pointOnGlobe(lon, lat) {
  const u = lon * Math.PI / 180, v = lat * Math.PI / 180;
  return new V(Math.sin(u)*Math.cos(v), Math.sin(v), Math.cos(u)*Math.cos(v));
}

function relays(parent, glow) {
  const hub = pointOnGlobe(109, 30);
  const paths = [];
  for (const [lon,lat] of [[3,52],[39,10],[78,19],[128,36],[147,-31],[122,59],[-122,38],[-74,41],[-57,-12],[67,57],[18,-30]]) {
    const end = pointOnGlobe(lon,lat);
    const mid = hub.clone().add(end).normalize().multiplyScalar(1 + hub.distanceTo(end)*.69);
    const path = new THREE.QuadraticBezierCurve3(hub,mid,end);
    stroke(parent, path.getPoints(64), 0x45dfff, .43);
    const head = glow(parent, 0xb9ffff, .096);
    glow(parent, 0x74eaff, .17).position.copy(end);
    paths.push({ path, head });
  }
  glow(parent, 0xffffff, .26).position.copy(hub);
  return paths;
}

const tracks = [[1.73,-.22,.31],[1.48,.28,-.36],[1.99,.17,-.06]];

function constellation(scene, pixelRatio) {
  for (const [radius, incline, tilt] of tracks) {
    stroke(scene, sample(t => ellipse(t*TAU, radius, incline, tilt)), 0x40dfff,.46);
    stroke(scene, sample(t => ellipse(t*TAU, radius+.035, incline, tilt)), 0x5dc4ff,.38,true);
  }
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, uniforms: { dpr: { value: pixelRatio } },
    vertexShader: `attribute vec3 tint; attribute float power; uniform float dpr;
      varying vec3 color; varying float strength;
      void main(){
        color=tint; strength=power;
        gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
        gl_PointSize=(33.+power*19.)*dpr;
      }`,
    fragmentShader: `varying vec3 color; varying float strength;
      void main(){
        float d=length(gl_PointCoord-.5)*2.;
        float rim=1.-smoothstep(.012,.069,abs(d-.34));
        float alpha=1.-smoothstep(.10,.21,d)+.74*exp(-d*3.9)+rim*(.42+.5*strength);
        gl_FragColor=vec4(mix(color,vec3(1.),1.-smoothstep(.01,.145,d)),alpha);
      }`
  });
  const nodes = new THREE.Points(new THREE.BufferGeometry(),material);
  nodes.frustumCulled = false;
  scene.add(nodes);
  return nodes;
}

export async function startOrbit({ canvas, tip, open, reset, labels }) {
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: true });
  if (!gl) throw new Error('WebGL 2 unavailable');
  const land = await surfaceMap();
  const renderer = new THREE.WebGLRenderer({ canvas, context: gl, alpha: true });
  renderer.setClearColor(0x000000,0);
  const dpr = Math.min(devicePixelRatio, 1.75);
  renderer.setPixelRatio(dpr);
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1,1,1,-1,.1,30);
  camera.position.z = 8;
  const world = new THREE.Group();
  const dust = stars(scene);
  const rotor = instrument(scene);
  const uniforms = { land: { value: land }, time: { value: 0 } };
  const globe = new THREE.Mesh(new THREE.SphereGeometry(1,112,72), new THREE.ShaderMaterial({
    uniforms, vertexShader: globeVertex, fragmentShader: globeFragment
  }));
  world.add(globe);
  scene.add(world, halo());
  const texture = beaconTexture();
  function glow(parent, color, size) {
    const dot = new THREE.Sprite(new THREE.SpriteMaterial({ color, map: texture, transparent: true,
      depthWrite: false, blending: THREE.AdditiveBlending }));
    dot.scale.setScalar(size);
    parent.add(dot);
    return dot;
  }
  const trails = relays(world, glow);
  const nodes = constellation(scene,dpr);
  const vectors = [], pulses = new Map();
  let cards = [], hover = null, drag = null, focusId = null;
  let stopped = false, visible = false, lost = false, frame = 0, last = 0, time = 0, phase = 0;
  let radius = 1, width = 0, height = 0, yaw = -1.39, pitch = .47;

  function tick(now) {
    frame = 0;
    if (!visible || document.hidden || lost || !width) return;
    if (!stopped) frame = requestAnimationFrame(tick);
    if (!stopped && now - last < 1000/35) return;
    const dt = stopped ? 0 : Math.min((now-last)*.001,.06);
    last = now;
    time += dt;
    if (!hover && !drag) {
      yaw += dt*.052;
      phase += dt*.062;
    }
    world.rotation.set(pitch, yaw, 0, 'XYZ');
    dust.rotation.z = time*.006;
    rotor.rotation.y = time*.14;
    uniforms.time.value = time;
    trails.forEach(({path,head},i) => path.getPoint((time*.41 + i*.387)%1,head.position));
    const { position, power } = nodes.geometry.attributes;
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i], lane = i%tracks.length;
      const total = Math.ceil((cards.length-lane)/tracks.length);
      const angle = (Math.floor(i/tracks.length)+.16+lane*.32)/total*TAU + phase*(lane===1 ? -1 : 1);
      const v = vectors[i].copy(ellipse(angle,...tracks[lane]));
      const pulse = pulses.get(c.id) || 0;
      if (pulse && pulse <= time) pulses.delete(c.id);
      const hot = c.id === hover || c.id === focusId || pulse > time;
      const alert = c.state === 'down' || c.state === 'degraded';
      if (alert || hot) v.z = Math.max(v.z,1.1);
      power.setX(i,hot ? 1.45 : alert ? .68+.22*Math.sin(time*4) : 0);
      position.setXYZ(i,v.x,v.y,v.z);
    }
    if (position) position.needsUpdate = power.needsUpdate = true;
    renderer.render(scene,camera);
  }

  function refresh() {
    if (!frame) frame = requestAnimationFrame(tick);
  }
  function size() {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    if (!width || !height) return;
    radius = Math.min(height / 2.62, width / 4.38);
    renderer.setSize(width,height,false);
    camera.right = width / (2*radius);
    camera.left = -camera.right;
    camera.top = height / (2*radius);
    camera.bottom = -camera.top;
    camera.updateProjectionMatrix();
    refresh();
  }
  new ResizeObserver(size).observe(canvas);
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; refresh(); }).observe(canvas);
  document.addEventListener('visibilitychange',refresh);
  canvas.addEventListener('webglcontextlost', () => { lost = true; canvas.parentElement.classList.add('offline'); });
  canvas.addEventListener('webglcontextrestored', () => { lost = false; canvas.parentElement.classList.remove('offline'); refresh(); });

  function pick(e) {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left - width/2, y = height/2 - (e.clientY - rect.top);
    let closest = e.pointerType === 'touch' ? 19 : 12, index = -1;
    vectors.forEach((v,i) => {
      if (v.z < 0 && v.x*v.x + v.y*v.y < 1) return;
      const d = Math.hypot(x-v.x*radius,y-v.y*radius);
      if (d < closest) { closest = d; index = i; }
    });
    return cards[index];
  }
  function clear() {
    hover = null;
    drag = null;
    tip.hidden = true;
    canvas.style.cursor = '';
    refresh();
  }
  canvas.onpointerdown = e => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { x:e.clientX, y:e.clientY, yaw, pitch, moved:false };
  };
  canvas.onpointermove = e => {
    if (drag) {
      const dx = e.clientX-drag.x, dy = e.clientY-drag.y;
      if (Math.hypot(dx,dy) > 4) drag.moved = true;
      yaw = drag.yaw + dx/radius;
      pitch = THREE.MathUtils.clamp(drag.pitch + dy/radius,-1.2,1.2);
      canvas.style.cursor = 'grabbing';
      tip.hidden = true;
      refresh();
      return;
    }
    const c = pick(e);
    if (!c) { clear(); return; }
    hover = c.id;
    canvas.style.cursor = 'pointer';
    tip.textContent = `${c.channel} · ${c.model}  /  ${labels[c.state]}`;
    tip.hidden = false;
    tip.style.left = `${Math.max(5,Math.min(e.offsetX+14,width-tip.offsetWidth-5))}px`;
    tip.style.top = `${Math.max(5,e.offsetY-tip.offsetHeight-12)}px`;
    refresh();
  };
  canvas.onpointerup = e => {
    const c = drag && !drag.moved && pick(e);
    clear();
    if (c) open(c.id);
  };
  canvas.onpointerleave = canvas.onpointercancel = clear;
  reset.onclick = () => { pitch = .47; yaw = -1.39; phase = 0; refresh(); };
  size();
  return {
    update(next) {
      const hovered = next.find(c => c.id === hover);
      if (hovered) tip.textContent = `${hovered.channel} · ${hovered.model}  /  ${labels[hovered.state]}`;
      else if (hover) clear();
      for (const id of pulses.keys()) if (!next.some(c => c.id === id)) pulses.delete(id);
      if (cards.length !== next.length || !nodes.geometry.attributes.position) {
        nodes.geometry.dispose();
        nodes.geometry = new THREE.BufferGeometry();
        for (const [key, count] of [['position',3],['tint',3],['power',1]]) {
          nodes.geometry.setAttribute(key,new THREE.BufferAttribute(new Float32Array(next.length*count),count));
        }
        vectors.length = 0;
        next.forEach(() => vectors.push(new V()));
        clear();
      }
      cards = next;
      const tint = nodes.geometry.attributes.tint;
      cards.forEach((c,i) => {
        const color = new THREE.Color(colors[c.state]).convertLinearToSRGB();
        tint.setXYZ(i,color.r,color.g,color.b);
      });
      tint.needsUpdate = true;
      refresh();
    },
    focus(id) { focusId = id; refresh(); },
    pulse(id) { if (!stopped && visible && !document.hidden) pulses.set(id,time+1.2); },
    pause(value) { stopped = value; refresh(); }
  };
}
