// Runs KataGo's network on the GPU with WebGPU. The network comes as a list
// of steps and a blob of 16-bit weights, made from KataGo's own network file
// by tools/go/katago/export_net.cpp, which explains the layout.
//
// Images are [position][group of 4 channels][row][col] vec4s on a 9x9 board;
// global vectors are [position][group of 4 channels]. There are four kinds of
// step: convolve (then add, normalise and activate, all in one), pool, and
// fully connected; everything runs in 16-bit floats where the GPU has them.

const N = 9;
const CELLS = N * N;
export const OUT_FLOATS = 2 * CELLS + 2 + 3 + 6 + CELLS;
const SPATIAL_FLOATS = 24 * CELLS;
const GLOBAL_FLOATS = 20;

const ACTIVATE = {
  0: "return x;",
  1: "return max(x, vec4r(0));",
  // Mish, x * tanh(softplus(x)), and the same with x at an eighth of its size.
  // With t = e^x (e^x + 2) the tanh is t / (t + 2). In 32 bits: t is too big
  // for 16 once x passes 5.5, and from 9 up the tanh is 1 to the last bit.
  2: "let e = exp(min(vec4f(x), vec4f(9))); let t = e * (e + 2); return x * vec4r(t / (t + 2));",
  12: "let e = exp(min(8 * vec4f(x), vec4f(9))); let t = e * (e + 2); return x * vec4r(t / (t + 2));"
};

const head = (f16) => `${f16 ? "enable f16;\nalias real = f16;\nalias vec4r = vec4<f16>;\nalias mat4r = mat4x4<f16>;" : "alias real = f32;\nalias vec4r = vec4<f32>;\nalias mat4r = mat4x4<f32>;"}
struct P { weights: u32, scale: u32, shift: u32, unused: u32 }
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read> W: array<mat4r>;
@group(0) @binding(2) var<storage, read> V: array<vec4r>;
@group(0) @binding(3) var<storage, read> src: array<vec4r>;
`;

// One invocation computes a whole row of 9 points for 4 output channels, so
// each weight matrix is read once and used 9 times.
function convShader(s, f16) {
  const pad = (s.k - 1) / 2;
  const width = N + 2 * pad;
  let b = 4;
  const decl = [];
  const bind = (name, mode) => decl.push(`@group(0) @binding(${b++}) var<storage, ${mode}> ${name}: array<vec4r>;`);
  if (s.raw) bind("raw", s.add ? "read_write" : "read_write");
  if (s.bias) bind("bias", "read");
  if (s.dst) bind("dst", "read_write");
  const xs = [...Array(N).keys()];
  return `${head(f16)}${decl.join("\n")}
fn act(x: vec4r) -> vec4r { ${ACTIVATE[s.act ?? 0]} }
@compute @workgroup_size(${N}, 4) fn main(@builtin(global_invocation_id) id: vec3u) {
  let y = id.x; let og = id.y; let n = id.z;
  if (og >= ${s.out}u) { return; }
  ${xs.map((x) => `var a${x} = vec4r(0);`).join(" ")}
  let inBase = n * ${s.in * CELLS}u;
  let wBase = p.weights / 4u + og * ${s.in * s.k * s.k}u;
  for (var ig = 0u; ig < ${s.in}u; ig++) {
    ${[...Array(s.k).keys()]
      .map((dy) => {
        const row = `y + ${dy}u - ${pad}u`;
        const body = `let i = inBase + (ig * ${N}u + ${row}) * ${N}u;
      ${xs.map((x) => `let v${x + pad} = src[i + ${x}u];`).join(" ")}
      ${[...Array(s.k).keys()]
        .map((dx) => {
          const m = `m${dx}`;
          return `let ${m} = W[wBase + ig * ${s.k * s.k}u + ${dy * s.k + dx}u];
      ${xs
        .filter((x) => x + dx >= pad && x + dx < width - pad)
        .map((x) => `a${x} += ${m} * v${x + dx};`)
        .join(" ")}`;
        })
        .join("\n      ")}`;
        // Rows off the board are zeros. (y + dy - pad wraps below zero, and
        // so fails the same test.)
        return pad ? `if (${row} < ${N}u) { ${body} }` : `{ ${body} }`;
      })
      .join("\n    ")}
  }
  let o = (n * ${s.out}u + og) * ${CELLS}u + y * ${N}u;
  ${s.bias ? `let extra = bias[n * ${s.out}u + og];` : ""}
  ${s.act !== undefined ? "let sc = V[p.scale + og]; let sh = V[p.shift + og];" : ""}
  ${xs
    .map(
      (x) => `{ var t = a${x}${s.bias ? " + extra" : ""}${s.add ? ` + raw[o + ${x}u]` : ""};
    ${s.raw ? `raw[o + ${x}u] = t;` : ""}
    ${s.dst ? `dst[o + ${x}u] = act(t * sc + sh);` : ""} }`
    )
    .join("\n  ")}
}`;
}

// Mean, and max (or for the value head, scaled means): KataGo's
// poolRowsGPool and poolRowsValueHead with every point on the board.
function poolShader(s, f16) {
  const d = (N - 14) * 0.1;
  return `${head(f16)}@group(0) @binding(4) var<storage, read_write> dst: array<vec4r>;
@compute @workgroup_size(${Math.min(s.c, 32)}) fn main(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x; let n = id.y;
  if (g >= ${s.c}u) { return; }
  var sum = vec4f(0); var top = vec4r(-1);
  for (var i = 0u; i < ${CELLS}u; i++) {
    let x = src[(n * ${s.c}u + g) * ${CELLS}u + i];
    sum += vec4f(x); top = max(top, x);
  }
  let mean = sum / ${CELLS}.0;
  let o = n * ${s.c * 3}u + g;
  dst[o] = vec4r(mean);
  dst[o + ${s.c}u] = vec4r(mean * ${d.toFixed(6)});
  dst[o + ${2 * s.c}u] = ${s.value ? `vec4r(mean * ${(d * d - 0.1).toFixed(6)})` : "top"};
}`;
}

function fullShader(s, f16) {
  return `${head(f16)}@group(0) @binding(4) var<storage, read_write> dst: array<vec4r>;
fn act(x: vec4r) -> vec4r { ${ACTIVATE[s.act]} }
@compute @workgroup_size(${Math.min(s.out, 32)}) fn main(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x; let n = id.y;
  if (g >= ${s.out}u) { return; }
  var t = vec4r(0);
  for (var i = 0u; i < ${s.in}u; i++) { t += W[p.weights / 4u + g * ${s.in}u + i] * src[n * ${s.in}u + i]; }
  ${s.shift !== undefined ? "t += V[p.shift + g];" : ""}
  dst[n * ${s.out}u + g] = act(t);
}`;
}

// --- 16-bit floats -----------------------------------------------------------------

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
function toHalf(x) {
  f32[0] = x;
  const b = u32[0];
  const sign = (b >>> 16) & 0x8000;
  const e = ((b >>> 23) & 0xff) - 112;
  if (e <= 0) return sign; // too small to matter here
  if (e >= 31) return sign | 0x7bff;
  return (sign | (e << 10) | ((b >>> 13) & 0x3ff)) + ((b >>> 12) & 1);
}
const HALF = new Float32Array(65536);
for (let h = 0; h < 65536; h += 1) {
  const e = (h >> 10) & 31;
  const m = h & 1023;
  HALF[h] = (h & 0x8000 ? -1 : 1) * (e === 0 ? m * 2 ** -24 : e === 31 ? (m ? NaN : Infinity) : (1 + m / 1024) * 2 ** (e - 15));
}

// --- the network ---------------------------------------------------------------------

export class Net {
  // `load(name)` fetches one of the network's files as an ArrayBuffer;
  // `batch` is how many positions go to the GPU at a time.
  static async create({ load, batch, gpu = navigator.gpu }) {
    const adapter = await gpu?.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("no WebGPU");
    const f16 = adapter.features.has("shader-f16");
    const spec = JSON.parse(new TextDecoder().decode(await load("net.json")));
    const parts = await Promise.all([...Array(spec.parts).keys()].map((i) => load(`weights-${i}.bin`)));
    const size = spec.bytes * (f16 ? 1 : 2);
    const device = await adapter.requestDevice({
      requiredFeatures: f16 ? ["shader-f16"] : [],
      requiredLimits: {
        maxStorageBufferBindingSize: Math.max(size, 128 << 20),
        maxBufferSize: Math.max(size, 256 << 20)
      }
    });
    const net = new Net();
    Object.assign(net, { device, f16, batch, spec, name: spec.name });
    await net.build(parts, size);
    return net;
  }

  async build(parts, size) {
    const { device, f16, batch, spec } = this;
    const U = GPUBufferUsage;
    const weights = device.createBuffer({ size, usage: U.STORAGE | U.COPY_DST });
    let at = 0;
    for (const part of parts) {
      let data = new Uint8Array(part);
      if (!f16) {
        const halves = new Uint16Array(part);
        data = new Uint8Array(Float32Array.from(halves, (h) => HALF[h]).buffer);
      }
      device.queue.writeBuffer(weights, at, data);
      at += data.byteLength;
    }
    const vec = f16 ? 8 : 16;
    this.buffers = {};
    const usage = U.STORAGE | U.COPY_SRC | U.COPY_DST;
    for (const [name, groups] of Object.entries(spec.spatial)) {
      this.buffers[name] = device.createBuffer({ size: groups * CELLS * vec * batch, usage });
    }
    for (const [name, groups] of Object.entries(spec.global)) {
      this.buffers[name] = device.createBuffer({ size: groups * vec * batch, usage });
    }

    // One pipeline for each distinct shader.
    const pipelines = new Map();
    const pipeline = (code) => {
      if (!pipelines.has(code)) {
        pipelines.set(code, device.createComputePipelineAsync({
          layout: "auto",
          compute: { module: device.createShaderModule({ code }), entryPoint: "main" }
        }));
      }
      return pipelines.get(code);
    };
    this.steps = await Promise.all(spec.steps.map(async (s) => {
      const code = (s.op === "conv" ? convShader : s.op === "pool" ? poolShader : fullShader)(s, f16);
      const pipe = await pipeline(code);
      const params = device.createBuffer({ size: 16, usage: U.UNIFORM | U.COPY_DST });
      device.queue.writeBuffer(params, 0, new Uint32Array([s.w ?? 0, s.scale ?? 0, s.shift ?? 0, 0]));
      // Only what the shader reads: "auto" layouts leave out the rest.
      const used = s.op === "pool" ? [] : [[0, params], [1, weights]];
      if ((s.op === "conv" && s.act !== undefined) || (s.op === "full" && s.shift !== undefined)) used.push([2, weights]);
      used.push([3, this.buffers[s.src]]);
      let b = 4;
      for (const name of s.op === "conv" ? [s.raw, s.bias, s.dst] : [s.dst]) if (name) used.push([b++, this.buffers[name]]);
      const group = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: used.map(([binding, buffer]) => ({ binding, resource: { buffer } }))
      });
      const size = (n) =>
        s.op === "conv" ? [1, Math.ceil(s.out / 4), n] : [Math.ceil((s.op === "pool" ? s.c : s.out) / 32), n, 1];
      return { pipe, group, size };
    }));

    // Outputs, in the order they're read back: [buffer, vec4s a position].
    this.outs = [["outPolicy", CELLS], ["outOwner", CELLS], ["outPass", 1], ["outValue", 1], ["outScore", 2]];
    this.outVecs = this.outs.reduce((sum, [, v]) => sum + v, 0);
    this.idle = [];
  }

  // Evaluates up to `batch` positions: [{ spatial, global }] in the layout
  // above, as Float32Arrays. Resolves to one Float32Array each: policy (two
  // sets of points), pass (2), value (3), score (6), ownership (points).
  async run(rows) {
    const { device, f16 } = this;
    const n = rows.length;
    const spatial = new (f16 ? Uint16Array : Float32Array)(SPATIAL_FLOATS * n);
    const global = new (f16 ? Uint16Array : Float32Array)(GLOBAL_FLOATS * n);
    rows.forEach((row, r) => {
      if (f16) {
        // Nearly every input is 0 or 1.
        const s = row.spatial;
        for (let i = 0, o = r * SPATIAL_FLOATS; i < SPATIAL_FLOATS; i += 1) if (s[i]) spatial[o + i] = s[i] === 1 ? 0x3c00 : toHalf(s[i]);
        for (let i = 0; i < GLOBAL_FLOATS; i += 1) global[r * GLOBAL_FLOATS + i] = toHalf(row.global[i]);
      } else {
        spatial.set(row.spatial, r * SPATIAL_FLOATS);
        global.set(row.global, r * GLOBAL_FLOATS);
      }
    });
    device.queue.writeBuffer(this.buffers.input, 0, spatial);
    device.queue.writeBuffer(this.buffers.inputGlobal, 0, global);

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    for (const s of this.steps) {
      pass.setPipeline(s.pipe);
      pass.setBindGroup(0, s.group);
      pass.dispatchWorkgroups(...s.size(n));
    }
    pass.end();
    const vec = f16 ? 8 : 16;
    const read = this.idle.pop() ?? device.createBuffer({
      size: this.outVecs * vec * this.batch,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    let at = 0;
    for (const [name, vecs] of this.outs) {
      encoder.copyBufferToBuffer(this.buffers[name], 0, read, at, vecs * vec * n);
      at += vecs * vec * n;
    }
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ, 0, at);
    const mapped = read.getMappedRange(0, at);
    const x = f16 ? Float32Array.from(new Uint16Array(mapped), (h) => HALF[h]) : new Float32Array(mapped).slice();
    read.unmap();
    this.idle.push(read);

    const results = rows.map(() => new Float32Array(OUT_FLOATS));
    const base = [];
    at = 0;
    for (const [, vecs] of this.outs) {
      base.push(at);
      at += vecs * 4 * n;
    }
    results.forEach((out, r) => {
      const [policy, owner, passes, value, score] = this.outs.map(([, vecs], k) => base[k] + r * vecs * 4);
      for (let c = 0; c < CELLS; c += 1) {
        out[c] = x[policy + c * 4];
        out[CELLS + c] = x[policy + c * 4 + 1];
        out[2 * CELLS + 11 + c] = x[owner + c * 4];
      }
      for (let i = 0; i < 2; i += 1) out[2 * CELLS + i] = x[passes + i];
      for (let i = 0; i < 3; i += 1) out[2 * CELLS + 2 + i] = x[value + i];
      for (let i = 0; i < 6; i += 1) out[2 * CELLS + 5 + i] = x[score + i];
    });
    return results;
  }
}
