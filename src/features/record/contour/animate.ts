import vertex from './vertex.glsl?raw';
import fragment from './fragment.glsl?raw';

// Same word-length geometry and full-loop bounds as the mobile silk field.
export function silkShape(text: string) {
  const lengths = (text.match(/[\p{L}\p{N}]+/gu) ?? []).map(word => word.length);
  const mean = lengths.reduce((sum, length) => sum + length, 0) / Math.max(1, lengths.length);
  return {
    amplitude: 10 + 1.8 * Math.min(10, mean),
    phase: .05 * lengths.slice(0, 5).reduce((sum, length, i) => sum + (i + 1) * length, 0),
  };
}

const longitude = 240, across = 64;

// Bound every vertex for the whole loop. The sin/cos displacements in surface()
// have bounded amplitudes, so folds between sampled frames have room as well.
export function silkBounds(shape: ReturnType<typeof silkShape>) {
  let x = 0, y = 0;
  for (let i = 0; i <= longitude; i++) {
    const a = i * 2 * Math.PI / longitude;
    for (let j = 0; j <= across; j++) {
      const u = j / across;
      const r = 46 + 26 * u + shape.amplitude * Math.sin(2*a + shape.phase + 3.1*u) + 5*Math.sin(3*a + 4*u);
      const twist = a + .6*u + .18*Math.sin(a + shape.phase);
      const px = r * Math.cos(twist), py = r * Math.sin(twist);
      const baseX = Math.abs((1.14*px + .45*py + 15*Math.sin(u*Math.PI) - 10) * .01) + .030;
      const baseY = Math.abs((-.66*py + .29*px - 14*(u-.5) + 5) * .01) + .072 + .021;
      const baseZ = Math.abs(.30*Math.sin(a+.42) + .18*Math.cos(2*a+shape.phase+2.6*u) + .19*(u-.5)*Math.cos(a-.8)) + .115 + .027;
      const yawZ = baseZ + Math.sin(.145) * baseX;
      const minW = 1 - .085 * (yawZ + Math.sin(.115)*baseY);
      x = Math.max(x, (baseX + Math.sin(.145)*baseZ) / minW);
      y = Math.max(y, (baseY + Math.sin(.115)*yawZ) / minW);
    }
  }
  return { x, y };
}

export function silkProjection(bounds: { x: number; y: number }, aspect: number) {
  // 0.88 in clip space leaves at least 6% of the view free at each edge.
  return Math.min(1.17, .88 * aspect / bounds.x, .88 / bounds.y);
}

export function animate(canvas: HTMLCanvasElement, text: string) {
  const gl = canvas.getContext("webgl2", { alpha: true, antialias: true });
  const program = gl?.createProgram();
  if (!gl || !program) return;
  const figure = canvas.parentElement!;
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const shaders = [vertex, fragment];
  for (const [i, source] of shaders.entries()) {
    const shader = gl.createShader(i ? gl.FRAGMENT_SHADER : gl.VERTEX_SHADER)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return;
  }
  gl.useProgram(program);
  const x = longitude, y = across;
  const points = [], indices = [];
  for (let i = 0; i <= x; i++) {
    for (let j = 0; j <= y; j++) {
      points.push(i/x, j/y);
      const k = i*(y+1)+j, next = k+y+1;
      if (i < x && j < y) indices.push(k,next,k+1,k+1,next,next+1);
    }
  }
  const vertices = gl.createBuffer(), triangles = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points), gl.STATIC_DRAW);
  const uv = gl.getAttribLocation(program, "uv");
  gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(uv);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, triangles);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
  gl.enable(gl.DEPTH_TEST);
  const uniform = (name: string, value: number) => gl.uniform1f(gl.getUniformLocation(program, name), value);
  const shape = silkShape(text);
  uniform("aspect", 1.55);
  uniform("projectionScale", silkProjection(silkBounds(shape), 1.55));
  uniform("phase", shape.phase);
  uniform("amplitude", shape.amplitude);
  const time = gl.getUniformLocation(program, "time");
  let frame = 0, last = -100, visible = false;
  const draw = (t: number) => {
    frame = requestAnimationFrame(draw);
    if (t - last < 32) return;
    last = t;
    gl.uniform1f(time, t%4800 * Math.PI/2400);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
    figure.classList.add("live");
  };
  const update = () => {
    cancelAnimationFrame(frame);
    if (visible && !motion.matches && !document.hidden && !gl.isContextLost()) {
      frame = requestAnimationFrame(draw);
    } else {
      figure.classList.remove("live");
    }
  };
  const observer = new IntersectionObserver(([entry]) => { visible = !!entry?.isIntersecting; update(); });
  observer.observe(canvas);
  document.addEventListener("visibilitychange", update);
  motion.addEventListener("change", update);
  canvas.addEventListener("webglcontextlost", update);
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
    document.removeEventListener("visibilitychange", update);
    motion.removeEventListener("change", update);
    canvas.removeEventListener("webglcontextlost", update);
    gl.deleteBuffer(vertices);
    gl.deleteBuffer(triangles);
    gl.deleteProgram(program);
    figure.classList.remove("live");
  };
}
