// oxlint-disable effecttsgo/node-builtin-import -- Host GPU detection invokes platform inspection binaries via node:child_process.
import * as NodeChildProcess from "node:child_process";

import * as HostProcess from "@onicode/shared/HostProcess";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import type { CdpSession } from "../cdp/CdpSession.ts";
import { type JsonObject, isJsonObject, stringAt, toJsonText } from "../cdp/json.ts";
import type { GpuState } from "../core/LaunchFacts.ts";
import { PAGE_SCRIPTS } from "../pageScripts.generated.ts";
import { workerLocalePatch } from "./locale.ts";

export type OsStyle = "LinuxMesa" | "WindowsD3d11" | "MacMetal";

export interface GpuProfile {
  readonly glVendor: string;
  readonly glRenderer: string;
  readonly maxTextureSize: number;
  readonly maxRenderbufferSize: number;
  readonly maxCubeMapSize: number;
  readonly maxCombinedTexUnits: number;
  readonly maxSamples: number;
  readonly maxViewportDims: readonly [number, number];
  readonly pointSizeRange: readonly [number, number];
  readonly lineWidthRange: readonly [number, number];
  readonly precisionFull: boolean;
  readonly ext1Nominal: ReadonlyArray<string> | undefined;
  readonly ext2Nominal: ReadonlyArray<string> | undefined;
}

export type WorkerEvidence =
  | { readonly _tag: "Live"; readonly renderer: string }
  | { readonly _tag: "Null" }
  | { readonly _tag: "Unavailable" };

export type GlLive =
  | { readonly _tag: "Live"; readonly renderer: string }
  | { readonly _tag: "NoContext"; readonly worker: WorkerEvidence }
  | { readonly _tag: "Unknown" };

export type GlReconcile =
  | {
      readonly _tag: "Live";
      readonly spoof: boolean;
      readonly state: GpuState;
      readonly changed: boolean;
    }
  | {
      readonly _tag: "Dead";
      readonly spoof: boolean;
      readonly state: GpuState;
      readonly changed: boolean;
    };

export type OnceReply =
  | { readonly _tag: "Live"; readonly renderer: string }
  | { readonly _tag: "NoContext"; readonly worker: WorkerEvidence }
  | { readonly _tag: "Skip" }
  | { readonly _tag: "Malformed" };

export const INTEL_EXT1_NOMINAL: ReadonlyArray<string> = [
  "ANGLE_instanced_arrays",
  "EXT_blend_minmax",
  "EXT_clip_control",
  "EXT_color_buffer_half_float",
  "EXT_depth_clamp",
  "EXT_disjoint_timer_query",
  "EXT_float_blend",
  "EXT_frag_depth",
  "EXT_polygon_offset_clamp",
  "EXT_sRGB",
  "EXT_texture_compression_bptc",
  "EXT_texture_compression_rgtc",
  "EXT_texture_filter_anisotropic",
  "EXT_texture_mirror_clamp_to_edge",
  "KHR_parallel_shader_compile",
  "OES_element_index_uint",
  "OES_fbo_render_mipmap",
  "OES_standard_derivatives",
  "OES_texture_float",
  "OES_texture_float_linear",
  "OES_texture_half_float",
  "OES_texture_half_float_linear",
  "OES_vertex_array_object",
  "WEBGL_blend_func_extended",
  "WEBGL_color_buffer_float",
  "WEBGL_compressed_texture_astc",
  "WEBGL_compressed_texture_etc",
  "WEBGL_compressed_texture_etc1",
  "WEBGL_compressed_texture_s3tc",
  "WEBGL_compressed_texture_s3tc_srgb",
  "WEBGL_debug_renderer_info",
  "WEBGL_debug_shaders",
  "WEBGL_depth_texture",
  "WEBGL_draw_buffers",
  "WEBGL_lose_context",
  "WEBGL_multi_draw",
];

export const INTEL_EXT2_NOMINAL: ReadonlyArray<string> = [
  "EXT_clip_control",
  "EXT_color_buffer_float",
  "EXT_color_buffer_half_float",
  "EXT_conservative_depth",
  "EXT_depth_clamp",
  "EXT_disjoint_timer_query_webgl2",
  "EXT_float_blend",
  "EXT_polygon_offset_clamp",
  "EXT_render_snorm",
  "EXT_texture_compression_bptc",
  "EXT_texture_compression_rgtc",
  "EXT_texture_filter_anisotropic",
  "EXT_texture_mirror_clamp_to_edge",
  "EXT_texture_norm16",
  "KHR_parallel_shader_compile",
  "NV_shader_noperspective_interpolation",
  "OES_draw_buffers_indexed",
  "OES_sample_variables",
  "OES_shader_multisample_interpolation",
  "OES_texture_float_linear",
  "WEBGL_blend_func_extended",
  "WEBGL_clip_cull_distance",
  "WEBGL_compressed_texture_astc",
  "WEBGL_compressed_texture_etc",
  "WEBGL_compressed_texture_etc1",
  "WEBGL_compressed_texture_s3tc",
  "WEBGL_compressed_texture_s3tc_srgb",
  "WEBGL_debug_renderer_info",
  "WEBGL_debug_shaders",
  "WEBGL_lose_context",
  "WEBGL_multi_draw",
  "WEBGL_stencil_texturing",
];

export const isSoftwareRenderer = (renderer: string): boolean => {
  const lower = renderer.toLowerCase();
  return (
    lower.includes("swiftshader") ||
    lower.includes("llvmpipe") ||
    lower.includes("softpipe") ||
    lower.includes("software") ||
    lower.includes("warp") ||
    lower.includes("basic render")
  );
};

export const classifyGl = (renderer: string): GpuState =>
  isSoftwareRenderer(renderer) ? { _tag: "Software", renderer } : { _tag: "Hardware", renderer };

const gpuStatesEqual = (a: GpuState | undefined, b: GpuState): boolean => {
  if (a === undefined || a._tag !== b._tag) return false;
  if (a._tag === "Missing" || b._tag === "Missing") return true;
  return a.renderer === b.renderer;
};

export const reconcileGl = (state: GpuState | undefined, live: string | undefined): GlReconcile => {
  if (live !== undefined) {
    const next = classifyGl(live);
    return {
      _tag: "Live",
      spoof: next._tag === "Software",
      state: next,
      changed: !gpuStatesEqual(state, next),
    };
  }
  return {
    _tag: "Dead",
    spoof: true,
    state: { _tag: "Missing" },
    changed: state?._tag !== "Missing",
  };
};

export const shouldSpoofGl = (options: {
  readonly webglEnv: string | undefined;
  readonly gpuState: GpuState | undefined;
  readonly probedRenderer?: string | undefined;
}): boolean => {
  if (options.webglEnv === "spoof") return true;
  if (options.webglEnv === "real") return false;
  if (options.probedRenderer !== undefined) return isSoftwareRenderer(options.probedRenderer);
  return options.gpuState?._tag !== "Hardware";
};

export const osStyleFor = (
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): OsStyle => {
  if (platform === "win32") return "WindowsD3d11";
  if (platform === "darwin") return "MacMetal";
  return "LinuxMesa";
};

export const formatAngleRenderer = (style: OsStyle, vendor: string, name: string): string => {
  switch (style) {
    case "LinuxMesa":
      return `ANGLE (${vendor}, ${name}, OpenGL ES 3.2)`;
    case "WindowsD3d11":
      return `ANGLE (${vendor}, ${name} Direct3D11 vs_5_0 ps_5_0, D3D11)`;
    case "MacMetal":
      return `ANGLE (${vendor}, ANGLE Metal Renderer: ${name}, Unspecified Version)`;
  }
};

const intelFallbackName = (style: OsStyle): string => {
  switch (style) {
    case "LinuxMesa":
      return "Mesa Intel(R) UHD Graphics 630 (CFL GT2)";
    case "WindowsD3d11":
      return "Intel(R) UHD Graphics 630";
    case "MacMetal":
      return "Intel(R) Iris(TM) Plus Graphics 640";
  }
};

export const intelProfile = (name: string, style: OsStyle): GpuProfile => {
  const captured = style === "LinuxMesa";
  return {
    glVendor: "Google Inc. (Intel)",
    glRenderer: formatAngleRenderer(style, "Intel", name),
    maxTextureSize: 16384,
    maxRenderbufferSize: 16384,
    maxCubeMapSize: 16384,
    maxCombinedTexUnits: 64,
    maxSamples: 16,
    maxViewportDims: [16384, 16384],
    pointSizeRange: [1.0, 255.0],
    lineWidthRange: [1.0, 1024.0],
    precisionFull: captured,
    ext1Nominal: captured ? INTEL_EXT1_NOMINAL : undefined,
    ext2Nominal: captured ? INTEL_EXT2_NOMINAL : undefined,
  };
};

export const amdProfile = (name: string | undefined, style: OsStyle): GpuProfile => {
  const fallback =
    style === "LinuxMesa"
      ? "Mesa AMD Radeon RX 6700 XT (navi22, LLVM 15.0.7)"
      : style === "WindowsD3d11"
        ? "AMD Radeon RX 6700 XT"
        : "AMD Radeon Pro 5500M";
  return {
    glVendor: "Google Inc. (AMD)",
    glRenderer: formatAngleRenderer(style, "AMD", name ?? fallback),
    maxTextureSize: 16384,
    maxRenderbufferSize: 16384,
    maxCubeMapSize: 16384,
    maxCombinedTexUnits: 64,
    maxSamples: 16,
    maxViewportDims: [16384, 16384],
    pointSizeRange: [1.0, 8192.0],
    lineWidthRange: [1.0, 8192.0],
    precisionFull: false,
    ext1Nominal: undefined,
    ext2Nominal: undefined,
  };
};

export const nvidiaProfile = (name: string | undefined, style: OsStyle): GpuProfile => ({
  glVendor: "Google Inc. (NVIDIA)",
  glRenderer: formatAngleRenderer(style, "NVIDIA", name ?? "NVIDIA GeForce RTX 3060"),
  maxTextureSize: 32768,
  maxRenderbufferSize: 32768,
  maxCubeMapSize: 32768,
  maxCombinedTexUnits: 64,
  maxSamples: 16,
  maxViewportDims: [32768, 32768],
  pointSizeRange: [1.0, 2048.0],
  lineWidthRange: [1.0, 10.0],
  precisionFull: false,
  ext1Nominal: undefined,
  ext2Nominal: undefined,
});

export const appleProfile = (name: string): GpuProfile => ({
  glVendor: "Google Inc. (Apple)",
  glRenderer: formatAngleRenderer("MacMetal", "Apple", name),
  maxTextureSize: 16384,
  maxRenderbufferSize: 16384,
  maxCubeMapSize: 16384,
  maxCombinedTexUnits: 32,
  maxSamples: 4,
  maxViewportDims: [16384, 16384],
  pointSizeRange: [1.0, 511.0],
  lineWidthRange: [1.0, 1.0],
  precisionFull: false,
  ext1Nominal: undefined,
  ext2Nominal: undefined,
});

export const maliProfile = (): GpuProfile => ({
  glVendor: "Google Inc. (ARM)",
  glRenderer: "ANGLE (ARM, Mali-G78, OpenGL ES 3.2)",
  maxTextureSize: 8192,
  maxRenderbufferSize: 8192,
  maxCubeMapSize: 8192,
  maxCombinedTexUnits: 32,
  maxSamples: 4,
  maxViewportDims: [8192, 8192],
  pointSizeRange: [1.0, 1024.0],
  lineWidthRange: [1.0, 1024.0],
  precisionFull: false,
  ext1Nominal: undefined,
  ext2Nominal: undefined,
});

export const adrenoProfile = (): GpuProfile => ({
  glVendor: "Google Inc. (Qualcomm)",
  glRenderer: "ANGLE (Qualcomm, Adreno (TM) 730, OpenGL ES 3.2)",
  maxTextureSize: 16384,
  maxRenderbufferSize: 16384,
  maxCubeMapSize: 16384,
  maxCombinedTexUnits: 32,
  maxSamples: 4,
  maxViewportDims: [16384, 16384],
  pointSizeRange: [1.0, 1024.0],
  lineWidthRange: [1.0, 1024.0],
  precisionFull: false,
  ext1Nominal: undefined,
  ext2Nominal: undefined,
});

export const fallbackGpuProfile = (
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  arch: string = HostProcess.Architecture.defaultValue(),
): GpuProfile => {
  const isArm64 = arch === "arm64" || arch === "aarch64";
  if (platform === "darwin") {
    return isArm64
      ? appleProfile("Apple M1")
      : intelProfile("Intel(R) Iris(TM) Plus Graphics 640", "MacMetal");
  }
  if (platform === "win32") {
    return intelProfile("Intel(R) UHD Graphics 630", "WindowsD3d11");
  }
  if (isArm64) return maliProfile();
  return intelProfile(intelFallbackName("LinuxMesa"), "LinuxMesa");
};

export const firstUsableController = (out: string): string | undefined => {
  for (const raw of out.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const lower = line.toLowerCase();
    if (
      lower === "name" ||
      lower.includes("basic display") ||
      lower.includes("basic render") ||
      lower.includes("remote display") ||
      lower.includes("hyper-v")
    ) {
      continue;
    }
    return line;
  }
  return undefined;
};

export const parseMacosChipsets = (out: string): ReadonlyArray<string> => {
  const result: Array<string> = [];
  for (const raw of out.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line.startsWith("Chipset Model:")) continue;
    const name = line.slice("Chipset Model:".length).trim();
    if (name.length > 0) result.push(name);
  }
  return result;
};

export const profileForName = (name: string, style: OsStyle): GpuProfile | undefined => {
  const lower = name.toLowerCase();
  if (
    lower.includes("basic display") ||
    lower.includes("basic render") ||
    lower.includes("remote display") ||
    lower.includes("hyper-v") ||
    lower.includes("llvmpipe") ||
    lower.includes("swiftshader")
  ) {
    return undefined;
  }
  if (lower.includes("nvidia") || lower.includes("geforce") || lower.includes("quadro")) {
    return nvidiaProfile(name, style);
  }
  if (lower.includes("apple")) return appleProfile(name);
  if (lower.includes("intel")) return intelProfile(name, style);
  if (lower.includes("amd") || lower.includes("ati") || lower.includes("radeon")) {
    return amdProfile(name, style);
  }
  if (lower.includes("qualcomm") || lower.includes("adreno")) return adrenoProfile();
  if (lower.includes("mali") || (lower.includes("arm") && lower.includes("gpu")))
    return maliProfile();
  return undefined;
};

export const parseLspciGpu = (stdout: string): GpuProfile | undefined => {
  for (const line of stdout.split(/\r?\n/u)) {
    const lower = line.toLowerCase();
    if (!lower.includes("vga") && !lower.includes("3d") && !lower.includes("display")) continue;
    if (lower.includes("intel")) {
      if (lower.includes("alder lake-p") || lower.includes("adl-p")) {
        return intelProfile("Mesa Intel(R) Graphics (ADL GT2)", "LinuxMesa");
      }
      if (lower.includes("alder lake-s") || lower.includes("adl-s") || lower.includes("uhd 770")) {
        return intelProfile("Mesa Intel(R) Graphics (ADL-S GT1)", "LinuxMesa");
      }
      if (lower.includes("tiger lake") || lower.includes("tgl")) {
        return intelProfile("Mesa Intel(R) Iris(R) Xe Graphics (TGL GT2)", "LinuxMesa");
      }
      if (lower.includes("coffee lake") || lower.includes("uhd 630") || lower.includes("cfl")) {
        return intelProfile("Mesa Intel(R) UHD Graphics 630 (CFL GT2)", "LinuxMesa");
      }
      if (lower.includes("skylake") || lower.includes("hd 530") || lower.includes("skl")) {
        return intelProfile("Mesa Intel(R) HD Graphics 530 (SKL GT2)", "LinuxMesa");
      }
      if (lower.includes("haswell") || lower.includes("hsw")) {
        return intelProfile("Mesa Intel(R) HD Graphics 4600 (HSW GT2)", "LinuxMesa");
      }
      return intelProfile("Mesa Intel(R) UHD Graphics 630 (CFL GT2)", "LinuxMesa");
    }
    if (lower.includes("amd") || lower.includes("ati") || lower.includes("radeon")) {
      return amdProfile(undefined, "LinuxMesa");
    }
    if (lower.includes("nvidia") || lower.includes("geforce") || lower.includes("quadro")) {
      return nvidiaProfile(undefined, "LinuxMesa");
    }
    if (lower.includes("mali") || (lower.includes("arm") && lower.includes("gpu"))) {
      return maliProfile();
    }
    if (lower.includes("adreno") || lower.includes("qualcomm")) {
      return adrenoProfile();
    }
  }
  return undefined;
};

const runCommandStdout = (
  command: string,
  args: ReadonlyArray<string>,
): Effect.Effect<string | undefined> =>
  Effect.callback<string | undefined>((resume) => {
    const child = NodeChildProcess.execFile(
      command,
      args,
      { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
      (error, stdout) => {
        const value: string | undefined = error !== null ? undefined : stdout;
        resume(Effect.succeed(value));
      },
    );
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  }).pipe(Effect.timeoutOption(Duration.millis(3_000)), Effect.map(Option.getOrUndefined));

export const profileForOverride = (
  override: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
  arch: string = HostProcess.Architecture.defaultValue(),
): GpuProfile => {
  const style = osStyleFor(platform);
  switch (override) {
    case "amd":
      return amdProfile(undefined, style);
    case "nvidia":
      return nvidiaProfile(undefined, style);
    case "apple":
      return appleProfile("Apple M1");
    case "mali":
      return maliProfile();
    case "adreno":
      return adrenoProfile();
    default: {
      const isArm64 = arch === "arm64" || arch === "aarch64";
      return isArm64 ? maliProfile() : intelProfile(intelFallbackName(style), style);
    }
  }
};

export const detectGpuProfile = Effect.fn("stealth.detectGpuProfile")(function* (options?: {
  readonly override?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
}) {
  const platform = options?.platform ?? (yield* HostProcess.Platform);
  const arch = options?.arch ?? (yield* HostProcess.Architecture);
  const style = osStyleFor(platform);

  if (options?.override !== undefined && options.override.length > 0) {
    const profile = profileForOverride(options.override, platform, arch);
    yield* Effect.logDebug(`[stealth] OBU_GPU=${options.override} -> ${profile.glRenderer}`);
    return profile;
  }

  if (platform === "win32") {
    const ps = yield* runCommandStdout("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name",
    ]);
    const name =
      (ps === undefined ? undefined : firstUsableController(ps)) ??
      (yield* runCommandStdout("wmic", ["path", "win32_VideoController", "get", "name"]).pipe(
        Effect.map((out) => (out === undefined ? undefined : firstUsableController(out))),
      ));
    const matched = name === undefined ? undefined : profileForName(name, style);
    if (matched !== undefined) return matched;
  } else if (platform === "darwin") {
    const out = yield* runCommandStdout("system_profiler", ["SPDisplaysDataType"]);
    const first = out === undefined ? undefined : parseMacosChipsets(out)[0];
    const matched = first === undefined ? undefined : profileForName(first, style);
    if (matched !== undefined) return matched;
  } else {
    const out = yield* runCommandStdout("lspci", ["-nn"]);
    const matched = out === undefined ? undefined : parseLspciGpu(out);
    if (matched !== undefined) return matched;
  }

  return fallbackGpuProfile(platform, arch);
});

const glGetParameterJs = (p: GpuProfile): string => {
  const vendor = toJsonText(p.glVendor);
  const renderer = toJsonText(p.glRenderer);
  return `var _fv=${vendor},_fr=${renderer};
var _glCaps={3379:${p.maxTextureSize},34024:${p.maxRenderbufferSize},34076:${p.maxCubeMapSize},35661:${p.maxCombinedTexUnits},36183:${p.maxSamples}};
var _glVP=new Int32Array([${p.maxViewportDims[0]},${p.maxViewportDims[1]}]);
var _glPtR=new Float32Array([${p.pointSizeRange[0]},${p.pointSizeRange[1]}]);
var _glLwR=new Float32Array([${p.lineWidthRange[0]},${p.lineWidthRange[1]}]);
function _glCap(m,n){return (typeof n==='number'&&isFinite(n)&&n>0&&n<m)?n:m;}
function _glPair(m,n){if(!n||n.length!==2||!(n[0]>0)||!(n[1]>0))return m;var lo=m[0]>n[0]?m[0]:n[0];var hi=m[1]<n[1]?m[1]:n[1];return new m.constructor([lo,hi]);}
function _glMin2(m,n){if(!n||n.length!==2||!(n[0]>0)||!(n[1]>0))return m;return new m.constructor([m[0]<n[0]?m[0]:n[0],m[1]<n[1]?m[1]:n[1]]);}
function _mkGP(proto){
  var orig=proto.getParameter;
  var chk=proto.isContextLost;
  _defFn(proto,'getParameter',orig,function(th,a,og){
    if(a.length===0)return og.apply(th,a);
    if(chk){try{Reflect.apply(chk,th,[]);}catch(e){return og.apply(th,a);}}
    var p=Number(a[0])>>>0;
    var r=og.apply(th,[p]);
    if(r===null||r===undefined)return r;
    if(p===37445)return _fv;
    if(p===37446)return _fr;
    if(p===3386)return _glMin2(_glVP,r);
    if(p===33902)return _glPair(_glPtR,r);
    if(p===33901)return _glPair(_glLwR,r);
    if(_glCaps[p]!==undefined)return _glCap(_glCaps[p],r);
    return r;
  });
}
if(typeof WebGLRenderingContext!=='undefined')_mkGP(WebGLRenderingContext.prototype);
if(typeof WebGL2RenderingContext!=='undefined'){_mkGP(WebGL2RenderingContext.prototype);}`;
};

const precisionRemapPatch = (enabled: boolean): string =>
  enabled
    ? `
function _mkPrec(proto){
  var orig=proto.getShaderPrecisionFormat;
  var chk=proto.isContextLost;
  _defFn(proto,'getShaderPrecisionFormat',orig,function(th,a,og){
    if(a.length<2)return og.apply(th,a);
    if(chk){try{Reflect.apply(chk,th,[]);}catch(e){return og.apply(th,a);}}
    var s=Number(a[0])>>>0,p=Number(a[1])>>>0;
    if(p===36337||p===36336)p=36338;
    if(p===36340||p===36339)p=36341;
    return og.apply(th,[s,p]);
  });
}
_mkPrec(WebGLRenderingContext.prototype);
if(typeof WebGL2RenderingContext!=='undefined'){_mkPrec(WebGL2RenderingContext.prototype);}
`
    : "";

const buildExtPatch = (
  ext1: ReadonlyArray<string> | undefined,
  ext2: ReadonlyArray<string> | undefined,
): string => {
  if (ext1 === undefined && ext2 === undefined) return "";
  const formatList = (list: ReadonlyArray<string>) => `[${list.map((n) => `'${n}'`).join(",")}]`;
  const l1 = ext1 === undefined ? "null" : formatList(ext1);
  const l2 = ext2 === undefined ? "null" : formatList(ext2);
  return `
function _mkExts(proto,list){
  var set=Object.create(null);for(var i=0;i<list.length;i++)set[list[i].toLowerCase()]=1;
  var chk=proto.isContextLost;
  var oge=proto.getSupportedExtensions;
  _defFn(proto,'getSupportedExtensions',oge,function(th,a,og){
    var r=og.apply(th,a);
    if(!r||typeof r.length!=='number')return r;
    var out=[];for(var j=0;j<r.length;j++){if(set[String(r[j]).toLowerCase()])out.push(r[j]);}
    return out;
  });
  var ogx=proto.getExtension;
  _defFn(proto,'getExtension',ogx,function(th,a,og){
    if(a.length===0)return og.apply(th,a);
    if(chk){try{Reflect.apply(chk,th,[]);}catch(e){return og.apply(th,a);}}
    var k=String(a[0]);
    var r=og.apply(th,[k]);
    if(r!=null&&!set[k.toLowerCase()])return null;
    return r;
  });
}
var _ex1=${l1};
if(_ex1)_mkExts(WebGLRenderingContext.prototype,_ex1);
var _ex2=${l2};
if(_ex2&&typeof WebGL2RenderingContext!=='undefined')_mkExts(WebGL2RenderingContext.prototype,_ex2);
`;
};

export const buildGlSpoof = (p: GpuProfile): string => `try{
${glGetParameterJs(p)}
${precisionRemapPatch(p.precisionFull)}
${buildExtPatch(p.ext1Nominal, p.ext2Nominal)}
}catch(e){}`;

export const buildWorkerGlSpoof = (p: GpuProfile, locale?: string | undefined): string => {
  const localeBlock =
    locale === undefined
      ? ""
      : `
try{
${workerLocalePatch(locale)}
}catch(e){}
`;
  return `${PAGE_SCRIPTS.stealthProxyHelpers}
try{
${glGetParameterJs(p)}
${precisionRemapPatch(p.precisionFull)}
${buildExtPatch(p.ext1Nominal, p.ext2Nominal)}
}catch(e){}
${localeBlock}`;
};

export const GL_PROBE_ONCE_EXPR = `(async()=>{try{var p=location.protocol;if(p!=='http:'&&p!=='https:'&&p!=='file:'&&p!=='about:'&&p!=='data:'&&p!=='blob:')return '__bb_skip__';}catch(e){}
var R=function(g){try{var e=g.getExtension('WEBGL_debug_renderer_info');return e?String(g.getParameter(e.UNMASKED_RENDERER_WEBGL)):String(g.getParameter(g.RENDERER));}catch(_){return '';}};
var m='';
try{var c=document.createElement('canvas');var g=c.getContext('webgl');if(g)m=R(g);}catch(err){}
if(m)return JSON.stringify({m:m,w:null});
var w=null;
try{
if(typeof Worker!=='undefined'&&typeof Blob!=='undefined'&&typeof OffscreenCanvas!=='undefined'){
var src='self.onmessage=function(){var s="";try{var c=new OffscreenCanvas(1,1);var g=c.getContext("webgl");if(g){try{var e=g.getExtension("WEBGL_debug_renderer_info");s=e?String(g.getParameter(e.UNMASKED_RENDERER_WEBGL)):String(g.getParameter(g.RENDERER));}catch(_){}}}catch(_){}postMessage(s)};';
var u=URL.createObjectURL(new Blob([src],{type:'text/javascript'}));
var wk=new Worker(u);
w=await new Promise(function(res){var done=false;var t=setTimeout(function(){if(!done){done=true;res(null);}},1200);wk.onmessage=function(ev){if(!done){done=true;clearTimeout(t);res(String(ev.data||''));}};wk.onerror=function(){if(!done){done=true;clearTimeout(t);res(null);}};wk.postMessage('go');});
try{wk.terminate()}catch(_){}
try{URL.revokeObjectURL(u)}catch(_){}
}
}catch(_){w=null;}
return JSON.stringify({m:'',w:w});})()`;

const parseOncePayload = (raw: string): OnceReply => {
  if (raw === "__bb_skip__") return { _tag: "Skip" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { _tag: "Malformed" };
  }
  if (!isJsonObject(parsed)) return { _tag: "Malformed" };
  const main = typeof parsed.m === "string" ? parsed.m : "";
  if (main.length > 0) return { _tag: "Live", renderer: main };
  const workerField = parsed.w;
  const worker: WorkerEvidence =
    typeof workerField === "string"
      ? workerField.length > 0
        ? { _tag: "Live", renderer: workerField }
        : { _tag: "Null" }
      : { _tag: "Unavailable" };
  return { _tag: "NoContext", worker };
};

export const extractOnceReply = (reply: JsonObject): OnceReply => {
  const value = stringAt(reply, "result", "value");
  return value === undefined ? { _tag: "Malformed" } : parseOncePayload(value);
};

const workerEvidenceRank = (evidence: WorkerEvidence): number => {
  switch (evidence._tag) {
    case "Live":
      return 2;
    case "Null":
      return 1;
    case "Unavailable":
      return 0;
  }
};

/** Probes live WebGL state on the main world up to 3 times (300ms apart) so transient GPU restarts don't read as loss. */
export const probeGlLive = Effect.fn("stealth.probeGlLive")(function* (session: CdpSession) {
  let noContextCount = 0;
  let worker: WorkerEvidence = { _tag: "Unavailable" };
  const main = session.mainWorld();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const outcome = yield* Effect.result(
      main.evalIsolated(GL_PROBE_ONCE_EXPR, {
        returnByValue: true,
        awaitPromise: true,
        timeoutMs: 4_000,
      }),
    );
    if (Result.isSuccess(outcome)) {
      const reply = extractOnceReply(outcome.success);
      if (reply._tag === "Live") return { _tag: "Live", renderer: reply.renderer } satisfies GlLive;
      if (reply._tag === "Skip") return { _tag: "Unknown" } satisfies GlLive;
      if (reply._tag === "NoContext") {
        noContextCount += 1;
        if (workerEvidenceRank(reply.worker) > workerEvidenceRank(worker)) worker = reply.worker;
      }
    } else if (outcome.failure._tag === "CdpClosed") {
      break;
    }
    if (attempt < 2) yield* Effect.sleep(Duration.millis(300));
  }
  return noContextCount === 3
    ? ({ _tag: "NoContext", worker } satisfies GlLive)
    : ({ _tag: "Unknown" } satisfies GlLive);
});
