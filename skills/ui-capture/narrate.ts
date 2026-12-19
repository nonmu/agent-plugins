#!/usr/bin/env node
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const OVERLAY = path.join(import.meta.dirname, "overlay.js");
const ENGINE_URL = "http://127.0.0.1:10101";
const ENGINE_RUN = path.join(
  process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
  "aivisspeech-engine", "current", "run",
);
const ENGINE_TIMEOUT = 180;

const LEAD = 0.5;
const TAIL = 0.5;
const HOLD = 1.0;
const HOVER_WAIT = 0.4;
const VOICE_GAP = 0.3;
const KEY_SHOW = 1.5;
const ZOOM = { pc: 2.0, device: 1.5 };
const ZOOM_MOVE = 0.8;
const ZOOM_MARGIN = 1.3;
const ZOOM_MIN = 1.2;
const TITLE_SEC = 3.5;
const TITLE_FADE = 0.4;
const CAPTION_BOTTOM = 84;
const KEY_BOTTOM = 24;
const HD = [1920, 1080] as const;
const FPS = 30;
const SHOW = { pointer: true, keys: true, zoom: true, captions: false, voice: false };

const KEY_NAMES: Record<string, string> = {
  Enter: "⏎", Tab: "⇥", Backspace: "⌫", Delete: "⌦", Escape: "Esc", Space: "␣", " ": "␣",
  ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
  PageUp: "PgUp", PageDown: "PgDn",
};

const RENDER_PAGE = `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body { margin: 0; background: #000; font-family: -apple-system, BlinkMacSystemFont, 'Hiragino Sans', sans-serif; }
.part { display: none; position: fixed; }
#caption { left: 50%; bottom: 0; transform: translateX(-50%); width: max-content; max-width: 88vw;
  padding: .35em .8em; background: #000; color: #fff; text-align: center;
  font-weight: 600; font-size: max(17px, min(28px, 4.5vw)); line-height: 1.45; white-space: pre-wrap; line-break: strict; }
#keys { left: 50%; bottom: 0; transform: translateX(-50%); padding: 8px 18px; border-radius: 6px;
  background: #111; color: #fff; font-weight: 600; font-size: 22px; line-height: 1.2; white-space: nowrap; }
#title { left: clamp(14px, 2.5vw, 32px); top: clamp(14px, 2.5vw, 32px); max-width: calc(100vw - 2 * clamp(14px, 2.5vw, 32px));
  background: #fff; border-radius: clamp(12px, 1.1vw, 14px); padding: clamp(12px, 1.25vw, 16px) clamp(16px, 1.7vw, 22px);
  border-left: clamp(5px, .47vw, 6px) solid #4f46e5; box-shadow: 0 12px 32px -8px rgba(15, 23, 42, .35); }
#title .label { font-size: clamp(11px, 1vw, 13px); font-weight: 600; color: #4f46e5; letter-spacing: .04em; }
#title .main { font-size: clamp(19px, 2.03vw, 26px); font-weight: 700; color: #0f172a; line-height: 1.3; }
#title .sub { font-size: clamp(12px, 1.17vw, 15px); color: #475569; }
#title > * + * { margin-top: 4px; }
</style>
<div id="caption" class="part"></div><div id="keys" class="part"></div><div id="title" class="part"></div>
<script>
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
window.show = (id, text) => {
  document.querySelectorAll('.part').forEach((el) => { el.style.display = 'none'; });
  const el = document.getElementById(id);
  el.style.display = 'block';
  el.textContent = text;
};
window.title = (c, bg) => {
  window.show('title', '');
  document.body.style.background = bg;
  document.getElementById('title').innerHTML = (c.label ? \`<div class="label">\${esc(c.label)}</div>\` : '')
    + \`<div class="main">\${esc(c.title)}</div>\` + (c.subtitle ? \`<div class="sub">\${esc(c.subtitle)}</div>\` : '');
};
</script>`;

export class Failure extends Error {}

type Op = string[];
type Scene = { say?: string; caption?: string | null; do: Op[]; hold?: number };
type Show = typeof SHOW;
type Title = { label?: string; title: string; subtitle?: string; seconds?: number };
export type Script = {
  url: string;
  device?: string;
  viewport?: number[];
  session?: string;
  restore?: boolean;
  speaker?: number | null;
  speed?: number;
  output?: string;
  show: Show;
  title?: Title;
  scenes: Scene[];
};
type Rect = [number, number, number, number];
type ZoomEvent = { t: number; rect: Rect | null; vw: number | null };
type KeyPress = { t: number; label: string };
export type Timeline = {
  key: ReturnType<typeof timelineKey>;
  record_viewport: number[] | null;
  video: { width: number; height: number; duration: number };
  scenes: Array<{ start: number }>;
  zooms: ZoomEvent[];
  keys: KeyPress[];
};
type Voice = { path: string; duration: number } | null;
type Parts = { captions: Array<string | null>; keys: string[]; title: string | null; dpr?: number };

function log(msg: string) {
  process.stderr.write(`narrate: ${msg}\n`);
}

const sleep = (sec: number) => delay(sec * 1000);

const interruptCleanups = new Set<() => void | Promise<void>>();
let interrupted = false;

function onInterrupt(fn: () => void | Promise<void>): () => void {
  interruptCleanups.add(fn);
  return () => interruptCleanups.delete(fn);
}

function handleInterrupts() {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, async () => {
      interrupted = true;
      log("Interrupted");
      for (const fn of [...interruptCleanups].reverse()) {
        try {
          await fn();
        } catch {}
      }
      process.exit(130);
    });
  }
}

export function validateScript(s: any): Script {
  if (!s || typeof s.url !== "string" || !/^(?:https?:\/\/|about:blank$|data:text\/html[;,]|file:\/\/)/i.test(s.url)) throw new Failure("Expected a URL");
  if (s.session !== undefined && !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(s.session)) throw new Failure("Invalid session name");
  if (s.restore !== undefined && typeof s.restore !== "boolean") throw new Failure("Invalid restore flag");
  if (s.restore && !s.session) throw new Failure("Restoring a session requires its name");
  if (("device" in s) === ("viewport" in s)) throw new Failure("Specify exactly one of device or viewport");
  if ("device" in s && (typeof s.device !== "string" || !s.device.trim() || s.device.startsWith("-"))) throw new Failure("Invalid device");
  if ("viewport" in s && (!Array.isArray(s.viewport) || ![2, 3].includes(s.viewport.length)
    || !s.viewport.every((v: number) => Number.isFinite(v) && v > 0))) throw new Failure("Invalid viewport");
  if (!Array.isArray(s.scenes) || !s.scenes.length) throw new Failure("Expected at least one scene");
  const unknown = Object.keys(s.show ?? {}).filter((k) => !Object.hasOwn(SHOW, k) || typeof s.show[k] !== "boolean").sort();
  if (unknown.length) {
    throw new Failure(`Invalid show settings: ${unknown.join(", ")}`);
  }
  s.show = { ...SHOW, ...s.show };
  if ("summary" in s) throw new Failure("Replace summary with title");
  if ("title" in s && !(s.title && typeof s.title === "object" && s.title.title)) {
    throw new Failure("title.title is required");
  }
  s.scenes.forEach((scene: any, idx: number) => {
    const i = idx + 1;
    if (!scene || typeof scene !== "object" || !Array.isArray(scene.do ?? [])) throw new Failure(`Invalid scene ${i}`);
    scene.do = (scene.do ?? []).map((op: unknown[]) => {
      if (!Array.isArray(op) || op.some((arg) => !["number", "string"].includes(typeof arg))) throw new Failure(`Invalid operation in scene ${i}`);
      return op.map(String);
    });
    if ("focus" in scene) throw new Failure(`Scene ${i}: replace focus with zoom`);
    for (const op of scene.do as Op[]) {
      if (!["click", "dblclick", "tap", "hover", "focus", "press", "keyboard", "fill", "type", "select", "check", "uncheck",
        "wait", "scroll", "scrollintoview", "drag", "zoom", "back", "forward", "reload"].includes(op[0])
        || op.some((a) => a.startsWith("--"))
        || (op[0] === "keyboard" && (op[1] !== "type" || op.length !== 3))
        || (op.length < 2 && !["back", "forward", "reload", "zoom"].includes(op[0]))) {
        throw new Failure(`Unsupported operation in scene ${i}`);
      }
      if (op[0] === "zoom" && op.length !== 2) throw new Failure(`Scene ${i}: zoom needs a CSS selector or out`);
      if (op[0] === "press" && op.length > 1 && op[1].length > 1 && op[1].includes("+")) {
        throw new Failure(`Scene ${i}: modifier shortcuts are unsupported`);
      }
    }
  });
  return s as Script;
}

function loadScript(file: string): Script {
  return validateScript(JSON.parse(fs.readFileSync(file, "utf8")));
}

export function sceneCaption(scene: Scene): string {
  return scene.caption ?? scene.say ?? "";
}

function hasZoom(script: Script): boolean {
  return script.scenes.some((sc) => sc.do.some((op) => op[0] === "zoom"));
}

export function recordViewport(script: Script): number[] | null {
  if (!script.viewport) return null;
  const [w, h, ...rest] = script.viewport;
  let dpr = rest.length ? Number(rest[0]) : 1.0;
  if (hasZoom(script)) dpr = Math.max(dpr, 2.0);
  return [w, h, dpr];
}

export function keyLabel(key: string): string | null {
  if (Object.hasOwn(KEY_NAMES, key)) return KEY_NAMES[key];
  return /^(?:F(?:[1-9]|1[0-2])|Home|End|Insert|CapsLock)$/.test(key) ? key : null;
}

class Browser {
  base: string[];
  initScripts: string[];
  opened = false;
  offInterrupt: (() => void) | null = null;
  beforeClose: (() => void) | null = null;

  constructor(session: string, restore = false, initScripts: string[] = []) {
    this.base = ["--session", session, ...(restore ? ["--restore"] : [])];
    this.initScripts = initScripts;
  }

  run(...args: string[]): string {
    const cmd = [...this.base];
    if (!this.opened) {
      for (const p of this.initScripts) cmd.push("--init-script", p);
    }
    const p = spawnSync("agent-browser", [...cmd, ...args], { encoding: "utf8" });
    if (p.error) throw new Failure(`Cannot run agent-browser: ${p.error.message}`);
    if (p.status !== 0) throw new Failure(`agent-browser ${args[0]} failed (exit ${p.status ?? p.signal})`);
    if (!this.opened) this.offInterrupt = onInterrupt(() => this.close());
    this.opened = true;
    return p.stdout;
  }

  eval(js: string): any {
    const p = spawnSync("agent-browser", [...this.base, "--json", "eval", js], { encoding: "utf8" });
    let out;
    try {
      out = JSON.parse(p.stdout);
    } catch {
      throw new Failure(`agent-browser eval: ${(p.stderr || p.stdout || "").trim()}`);
    }
    if (!out.success) throw new Failure(`agent-browser eval: ${out.error}`);
    return out.data.result;
  }

  setup(device: string | undefined, viewport: number[] | null, url: string) {
    this.run("open");
    if (device) this.run("set", "device", device);
    else this.run("set", "viewport", ...viewport!.map(String));
    this.run("open", url);
  }

  rect(selector: string): { rect: Rect; vw: number } | null {
    const js = `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null;`
      + " const r = e.getBoundingClientRect();"
      + " return r.width ? {rect: [r.x, r.y, r.width, r.height], vw: innerWidth} : null; })()";
    try {
      return this.eval(js);
    } catch (e) {
      if (e instanceof Failure) return null;
      throw e;
    }
  }

  close() {
    if (!this.opened) return;
    this.beforeClose?.();
    spawnSync("agent-browser", [...this.base, "close"], { encoding: "utf8" });
    this.opened = false;
    this.offInterrupt?.();
  }
}

function overlayBrowser(script: Script, tmp: string): Browser {
  const config = path.join(tmp, "overlay-config.js");
  fs.writeFileSync(config, `window.__uicConfig = ${JSON.stringify({ pointer: script.show.pointer })};\n`);
  return new Browser(script.session ?? "narrate", script.restore ?? false, [config, OVERLAY]);
}

class Recorder {
  t0 = performance.now();
  scenes: Timeline["scenes"] = [];
  zooms: ZoomEvent[] = [];
  keys: KeyPress[] = [];

  now(): number {
    return Math.round(performance.now() - this.t0) / 1000;
  }
}

async function zoomTo(browser: Browser, op: Op, rec: Recorder | null, wait: boolean) {
  let found: { rect: Rect | null; vw: number | null } = { rect: null, vw: null };
  if (op[1] !== "out") {
    const r = browser.rect(op[1]);
    if (!r) throw new Failure("Zoom target missing. Check the CSS selector.");
    found = r;
  }
  rec?.zooms.push({ t: rec.now(), ...found });
  if (wait) await sleep(ZOOM_MOVE);
}

async function runScenes(browser: Browser, script: Script, rec: Recorder | null = null, hold = true) {
  const hover = script.show.pointer && !("device" in script);
  for (const [idx, scene] of script.scenes.entries()) {
    rec?.scenes.push({ start: rec.now() });
    for (const op of scene.do) {
      try {
        if (op[0] === "zoom") {
          await zoomTo(browser, op, rec, hold);
          continue;
        }
        if (op[0] === "click" && hover && op.length > 1) {
          browser.run("hover", op[1]);
          await sleep(HOVER_WAIT);
        }
        browser.run(...op);
        const label = op[0] === "press" && op.length > 1 ? keyLabel(op[1]) : null;
        if (rec && label) rec.keys.push({ t: rec.now(), label });
      } catch (e) {
        if (e instanceof Failure) throw new Failure(`Scene ${idx + 1}: ${e.message}`);
        throw e;
      }
    }
    if (hold) await sleep(Number(scene.hold ?? HOLD));
    log(`Scene ${idx + 1}/${script.scenes.length} completed`);
  }
}

async function rehearse(script: Script, tmp: string) {
  const browser = overlayBrowser(script, tmp);
  try {
    browser.setup(script.device, recordViewport(script), script.url);
    await runScenes(browser, script, null, false);
  } finally {
    browser.close();
  }
  log("Rehearsal completed");
}

export function timelineKey(script: Script) {
  return {
    device: script.device ?? null,
    viewport: script.viewport ?? null,
    pointer: script.show.pointer,
    recording: createHash("sha256")
      .update(JSON.stringify([script.url, script.scenes.map((s) => [s.do, s.hold ?? HOLD])]))
      .digest("hex"),
  };
}

async function record(script: Script, workdir: string, tmp: string): Promise<Timeline> {
  const raw = path.join(workdir, "raw.mp4");
  const browser = overlayBrowser(script, tmp);
  const viewport = recordViewport(script);
  let recording = false;
  let ok = false;
  browser.beforeClose = () => {
    if (recording) spawnSync("agent-browser", [...browser.base, "record", "stop"], { encoding: "utf8" });
    recording = false;
  };
  const cleanup = () => {
    browser.close();
    if (!ok) {
      fs.rmSync(raw, { force: true });
      if (fs.existsSync(workdir) && !fs.readdirSync(workdir).length) fs.rmdirSync(workdir);
    }
  };
  const offInterrupt = onInterrupt(cleanup);
  let rec: Recorder;
  try {
    browser.setup(script.device, viewport, script.url);
    browser.run("record", "start", raw);
    recording = true;
    rec = new Recorder();
    await sleep(LEAD);
    await runScenes(browser, script, rec);
    await sleep(TAIL);
    browser.run("record", "stop");
    recording = false;
    ok = true;
  } finally {
    offInterrupt();
    cleanup();
  }

  const [width, height, duration] = probeVideo(raw);
  const timeline: Timeline = {
    key: timelineKey(script),
    record_viewport: viewport,
    video: { width, height, duration },
    scenes: rec.scenes,
    zooms: rec.zooms,
    keys: rec.keys,
  };
  fs.writeFileSync(path.join(workdir, "timeline.json"), JSON.stringify(timeline, null, 2), { mode: 0o600, flag: "wx" });
  return timeline;
}

function loadTimeline(script: Script, workdir: string): Timeline {
  const file = path.join(workdir, "timeline.json");
  if (!fs.existsSync(file) || !fs.existsSync(path.join(workdir, "raw.mp4"))) {
    throw new Failure(`Recording missing in ${workdir}. Record before recomposing.`);
  }
  const timeline = JSON.parse(fs.readFileSync(file, "utf8")) as Timeline;
  const legacy = { device: script.device ?? null, viewport: script.viewport ?? null, pointer: script.show.pointer, scenes: script.scenes.map(s => s.do) };
  if (!isDeepStrictEqual(timeline.key, timelineKey(script)) && !isDeepStrictEqual(timeline.key, legacy)) {
    throw new Failure("Recording inputs changed. Record again at a new path.");
  }
  return timeline;
}

function renderParts(script: Script, timeline: Timeline, captions: Array<string | null>, keyLabels: string[], tmp: string): Parts {
  const browser = new Browser(`${script.session ?? "narrate"}-render`);
  const out: Parts = { captions: [], keys: [], title: null };
  try {
    browser.setup(script.device, timeline.record_viewport, "data:text/html;charset=utf-8," + encodeURIComponent(RENDER_PAGE));
    out.dpr = Number(browser.eval("devicePixelRatio"));

    const shot = (name: string, part: string) => {
      const file = path.join(tmp, `${name}.png`);
      browser.run("screenshot", `#${part}`, file);
      return file;
    };

    captions.forEach((text, i) => {
      if (text) browser.eval(`show('caption', ${JSON.stringify(text)})`);
      out.captions.push(text ? shot(`caption${i}`, "caption") : null);
    });
    keyLabels.forEach((label, i) => {
      browser.eval(`show('keys', ${JSON.stringify(label)})`);
      out.keys.push(shot(`keys${i}`, "keys"));
    });
    if (script.title) {
      for (const bg of ["black", "white"]) {
        browser.eval(`title(${JSON.stringify(script.title)}, '${bg}')`);
        browser.run("screenshot", path.join(tmp, `title-${bg}.png`));
      }
      out.title = path.join(tmp, "title.png");
      check("ffmpeg", [
        "-v", "error", "-y", "-i", path.join(tmp, "title-black.png"),
        "-i", path.join(tmp, "title-white.png"), "-filter_complex",
        "[1]format=gray[w];[0]format=gray[k];[w][k]blend=all_expr='255-(A-B)'[a];"
          + "[0]format=rgba[c];[c][a]alphamerge,unpremultiply=inplace=1",
        "-frames:v", "1", out.title,
      ]);
    }
  } finally {
    browser.close();
  }
  return out;
}

async function engineAlive(): Promise<boolean> {
  try {
    const res = await fetch(`${ENGINE_URL}/version`, { signal: AbortSignal.timeout(1000) });
    await res.arrayBuffer();
    return res.ok;
  } catch {
    return false;
  }
}

class Engine {
  proc: ChildProcess | null = null;
  logFile = "";
  offInterrupt: (() => void) | null = null;

  static async start(): Promise<Engine> {
    const engine = new Engine();
    if (await engineAlive()) return engine;
    try {
      fs.accessSync(ENGINE_RUN, fs.constants.X_OK);
    } catch {
      throw new Failure(`Start AivisSpeech or install the engine at ${ENGINE_RUN}`);
    }
    engine.logFile = path.join(os.tmpdir(), `aivisspeech-${process.pid}-${Date.now()}.log`);
    const fd = fs.openSync(engine.logFile, "w");
    engine.proc = spawn(ENGINE_RUN, ["--host", "127.0.0.1"], { stdio: ["ignore", fd, fd], detached: true });
    fs.closeSync(fd);
    engine.offInterrupt = onInterrupt(() => engine.stop(true));
    try {
      await engine.wait();
    } catch (e) {
      await engine.stop(true);
      throw e;
    }
    return engine;
  }

  exited(): boolean {
    return !this.proc || this.proc.exitCode !== null || this.proc.signalCode !== null;
  }

  async wait() {
    const deadline = performance.now() + ENGINE_TIMEOUT * 1000;
    let nextNotice = performance.now() + 5000;
    log("Starting AivisSpeech Engine. The first model download may take a while.");
    while (!(await engineAlive())) {
      if (this.exited()) throw new Failure(`Engine exited on startup. See ${this.logFile}`);
      if (performance.now() > deadline) {
        throw new Failure(`Engine startup timed out after ${ENGINE_TIMEOUT}s. See ${this.logFile}`);
      }
      if (performance.now() > nextNotice) {
        log("Waiting for engine");
        nextNotice += 5000;
      }
      await sleep(1);
    }
  }

  kill(signal: NodeJS.Signals) {
    if (this.exited()) return;
    try {
      process.kill(-this.proc!.pid!, signal);
    } catch {}
  }

  async stop(failed: boolean) {
    this.offInterrupt?.();
    if (this.exited()) return;
    const exited = new Promise((resolve) => this.proc!.once("exit", resolve));
    this.kill("SIGTERM");
    if ((await Promise.race([exited, delay(10_000, "timeout")])) === "timeout") this.kill("SIGKILL");
    if (!failed) fs.rmSync(this.logFile, { force: true });
  }
}

async function api(apiPath: string, params: Record<string, string | number> = {}, body?: unknown, method = "POST"): Promise<Buffer> {
  const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  let res: Response;
  try {
    res = await fetch(`${ENGINE_URL}${apiPath}?${query}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? (method === "POST" ? "" : undefined) : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw new Failure(`Cannot reach AivisSpeech Engine at ${apiPath}`);
  }
  if (!res.ok) {
    throw new Failure(`AivisSpeech Engine ${apiPath} returned HTTP ${res.status}. Check speaker ID.`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function defaultSpeaker(): Promise<number> {
  const speakers = JSON.parse((await api("/speakers", {}, undefined, "GET")).toString());
  if (!speakers.length) throw new Failure("No AivisSpeech speakers available");
  return speakers[0].styles[0].id;
}

async function synthesize(script: Script, tmp: string): Promise<Voice[]> {
  const speaker = script.speaker ?? (await defaultSpeaker());
  const speed = Number(script.speed ?? 1.1);
  const voices: Voice[] = [];
  for (const [i, scene] of script.scenes.entries()) {
    if (!scene.say) {
      voices.push(null);
      continue;
    }
    const query = JSON.parse((await api("/audio_query", { text: scene.say, speaker })).toString());
    query.speedScale = speed;
    const file = path.join(tmp, `voice${i}.wav`);
    fs.writeFileSync(file, await api("/synthesis", { speaker }, query));
    voices.push({ path: file, duration: probeDuration(file) });
  }
  return voices;
}

function check(cmd: string, args: string[], capture = false): string {
  const p = spawnSync(cmd, args, { encoding: "utf8", stdio: capture ? "pipe" : "inherit", maxBuffer: 64 * 1024 * 1024 });
  if (p.error) throw new Failure(`Cannot run ${cmd}: ${p.error.message}`);
  if (p.status !== 0) throw new Failure(`${cmd} failed (exit ${p.status ?? p.signal})`);
  return p.stdout ?? "";
}

function probeVideo(file: string): [number, number, number] {
  const info = JSON.parse(check("ffprobe", [
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=width,height:format=duration", "-of", "json", file,
  ], true));
  const s = info.streams[0];
  return [s.width, s.height, Number(info.format.duration)];
}

function probeDuration(file: string): number {
  const info = JSON.parse(check("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", file], true));
  return Number(info.format.duration);
}

export function hdSize(width: number, height: number): [number, number] {
  const [boxW, boxH] = width >= height ? HD : [HD[1], HD[0]];
  const scale = Math.min(1.0, boxW / width, boxH / height);
  const even = (v: number) => Math.floor(Math.trunc(v * scale) / 2) * 2;
  return [even(width), even(height)];
}

export class Clock {
  cuts: number[];
  segments: Array<[number, number, number]> = [];
  starts: number[] = [];
  total: number;

  constructor(timeline: Pick<Timeline, "scenes" | "video">, voices: Voice[]) {
    const starts = timeline.scenes.map((s) => s.start);
    this.cuts = [0.0, ...starts, timeline.video.duration];
    for (let k = 0; k <= starts.length; k++) {
      const length = this.cuts[k + 1] - this.cuts[k];
      const voice = k ? voices[k - 1] : null;
      const extend = voice ? Math.max(0.0, voice.duration + VOICE_GAP - length) : 0.0;
      this.segments.push([this.cuts[k], this.cuts[k + 1], extend]);
    }
    let t = 0.0;
    for (const [a, b, extend] of this.segments) {
      this.starts.push(t);
      t += b - a + extend;
    }
    this.total = t;
  }

  at(t: number): number {
    let k = 0;
    for (let i = 0; i < this.segments.length; i++) if (this.cuts[i] <= t) k = i;
    const [a, b] = this.segments[k];
    return this.starts[k] + Math.min(t, b) - a;
  }

  scene(i: number): [number, number] {
    const end = i + 2 < this.starts.length ? this.starts[i + 2] : this.total;
    return [this.starts[i + 1], end];
  }
}

type Keyframe = [number, number, number, number];

export function cameraKeyframes(timeline: Pick<Timeline, "video" | "zooms">, clock: Clock, zoom: number): Keyframe[] {
  const { width: w, height: h } = timeline.video;
  const rest: [number, number, number] = [1.0, w / 2, h / 2];
  const keys: Keyframe[] = [[0.0, ...rest]];
  for (const ev of timeline.zooms) {
    const r = ev.rect;
    let state = rest;
    if (r) {
      const px = w / ev.vw!;
      const fit = Math.min(zoom, w / (r[2] * px * ZOOM_MARGIN), h / (r[3] * px * ZOOM_MARGIN));
      if (fit >= ZOOM_MIN) {
        state = [fit, (r[0] + r[2] / 2) * px, (r[1] + r[3] / 2) * px];
      } else {
        log(`Zoom skipped. Target too large (${r[2].toFixed(0)} x ${r[3].toFixed(0)} CSS px).`);
      }
    }
    const last = keys[keys.length - 1];
    const t = Math.max(clock.at(ev.t), last[0]);
    keys.push([t, last[1], last[2], last[3]]);
    keys.push([t + ZOOM_MOVE, ...state]);
  }
  return keys;
}

export function easeExpr(keys: Keyframe[], idx: 1 | 2 | 3): string {
  let expr = `lt(it,${keys[0][0].toFixed(3)})*${keys[0][idx].toFixed(2)}`;
  for (let j = 0; j + 1 < keys.length; j++) {
    const [a, b] = [keys[j], keys[j + 1]];
    if (b[0] <= a[0]) continue;
    const p = `(it-${a[0].toFixed(3)})/${(b[0] - a[0]).toFixed(3)}`;
    expr += `+gte(it,${a[0].toFixed(3)})*lt(it,${b[0].toFixed(3)})`
      + `*(${a[idx].toFixed(2)}+${(b[idx] - a[idx]).toFixed(2)}*(${p})*(${p})*(3-2*(${p})))`;
  }
  const last = keys[keys.length - 1];
  return expr + `+gte(it,${last[0].toFixed(3)})*${last[idx].toFixed(2)}`;
}

function compose(timeline: Timeline, raw: string, clock: Clock, parts: Parts, titleSec: number, voices: Voice[], show: Show, output: string): number[] {
  const { width: w, height: h } = timeline.video;
  const n = clock.segments.length;
  const dpr = parts.dpr ?? 1.0;

  const inputs = ["-i", raw];
  const graph = [`[0:v]split=${n}` + clock.segments.map((_, k) => `[r${k}]`).join("")];
  clock.segments.forEach(([a, b, extend], k) => {
    const pad = extend ? `,tpad=stop_mode=clone:stop_duration=${extend.toFixed(3)}` : "";
    graph.push(`[r${k}]trim=start=${a.toFixed(3)}:end=${b.toFixed(3)},setpts=PTS-STARTPTS${pad}[s${k}]`);
  });
  graph.push(clock.segments.map((_, k) => `[s${k}]`).join("") + `concat=n=${n}:v=1:a=0[v0]`);
  let last = "v0";

  if (show.zoom && timeline.zooms.length) {
    const keys = cameraKeyframes(timeline, clock, timeline.key.device ? ZOOM.device : ZOOM.pc);
    const [z, cx, cy] = ([1, 2, 3] as const).map((i) => easeExpr(keys, i));
    graph.push(
      `[${last}]zoompan=z='${z}':x='clip(${cx}-iw/zoom/2,0,iw-iw/zoom)'`
        + `:y='clip(${cy}-ih/zoom/2,0,ih-ih/zoom)':d=1:s=${w}x${h}:fps=${FPS}[vz]`,
    );
    last = "vz";
  }

  const overlays: Array<[string, number, number, number]> = [];
  parts.captions.forEach((png, i) => {
    if (png) overlays.push([png, ...clock.scene(i), Math.round(CAPTION_BOTTOM * dpr)]);
  });
  const presses = show.keys ? timeline.keys : [];
  presses.slice(0, parts.keys.length).forEach((press, j) => {
    const begin = clock.at(press.t);
    let end = begin + KEY_SHOW;
    if (j + 1 < presses.length && clock.at(presses[j + 1].t) < end) end = clock.at(presses[j + 1].t);
    overlays.push([parts.keys[j], begin, end, Math.round(KEY_BOTTOM * dpr)]);
  });
  let idx = 1;
  for (const [png, begin, end, margin] of overlays) {
    inputs.push("-i", png);
    graph.push(`[${idx}:v]format=rgba,colorchannelmixer=aa=0.8[o${idx}]`);
    graph.push(`[${last}][o${idx}]overlay=x=(W-w)/2:y=H-h-${margin}`
      + `:enable='between(t,${begin.toFixed(3)},${end.toFixed(3)})'[v${idx}]`);
    last = `v${idx}`;
    idx++;
  }

  if (parts.title) {
    inputs.push("-loop", "1", "-framerate", String(FPS), "-t", titleSec.toFixed(3), "-i", parts.title);
    graph.push(
      `[${idx}:v]scale=${w}:${h},format=rgba,fade=t=in:st=0:d=${TITLE_FADE}:alpha=1,`
        + `fade=t=out:st=${(titleSec - TITLE_FADE).toFixed(3)}:d=${TITLE_FADE}:alpha=1[ttl]`,
    );
    graph.push(`[${last}][ttl]overlay=0:0:eof_action=pass[vt]`);
    last = "vt";
    idx++;
  }

  const [outW, outH] = hdSize(w, h);
  graph.push(`[${last}]scale=${outW}:${outH},format=yuv420p[vout]`);

  const audio: string[] = [];
  voices.forEach((voice, i) => {
    if (!voice) return;
    inputs.push("-i", voice.path);
    const delayMs = Math.round(clock.scene(i)[0] * 1000);
    graph.push(`[${idx}:a]adelay=delays=${delayMs}:all=1[a${i}]`);
    audio.push(`[a${i}]`);
    idx++;
  });
  const maps = ["-map", "[vout]"];
  if (audio.length) {
    graph.push(audio.join("") + `amix=inputs=${audio.length}:normalize=0:duration=longest[aout]`);
    maps.push("-map", "[aout]", "-c:a", "aac", "-b:a", "128k");
  }

  check("ffmpeg", [
    "-v", "error", "-y", ...inputs, "-filter_complex", graph.join(";"), ...maps,
    "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-r", String(FPS), "-movflags", "+faststart",
    "-t", clock.total.toFixed(3), output,
  ]);
  return timeline.scenes.map((_, i) => Math.round(clock.scene(i)[0] * 1000) / 1000);
}

export function keyGroups(presses: KeyPress[], clock: Clock): string[] {
  const labels: string[] = [];
  presses.forEach((press, j) => {
    if (j && clock.at(press.t) - clock.at(presses[j - 1].t) < KEY_SHOW) {
      labels.push([...labels[labels.length - 1].split(" "), press.label].slice(-6).join(" "));
    } else {
      labels.push(press.label);
    }
  });
  return labels;
}

const USAGE = `Usage: narrate.ts <script.json> [-o output.mp4] [--dry-run | --rehearse | --recompose]

  --dry-run     Validate the script without opening a browser.
  --rehearse    Perform real actions without recording. Use disposable test data.
  --recompose   Reuse a recording at the specified output path.
  -o, --output  Use a new path for each recording. Defaults to a private temporary directory.`;

async function main(): Promise<number> {
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        output: { type: "string", short: "o" },
        "dry-run": { type: "boolean" },
        rehearse: { type: "boolean" },
        recompose: { type: "boolean" },
        "voice-only": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    process.stderr.write(`${USAGE}\nnarrate: ${e instanceof Error ? e.message : e}\n`);
    return 2;
  }
  const { values, positionals } = args;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const recompose = Boolean(values.recompose || values["voice-only"]);
  if (positionals.length !== 1 || [values["dry-run"], values.rehearse, recompose].filter(Boolean).length > 1) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }

  process.umask(0o077);
  handleInterrupts();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "narrate-"));
  const offInterrupt = onInterrupt(() => fs.rmSync(tmp, { recursive: true, force: true }));
  try {
    const script = loadScript(positionals[0]);
    const show = script.show;
    if (values["dry-run"]) {
      log("Script valid. No browser actions performed.");
      return 0;
    }
    if (values.rehearse) {
      await rehearse(script, tmp);
      return 0;
    }

    const requested = values.output ?? script.output;
    if (recompose && !requested) throw new Failure("Specify the original output with -o");
    const output = requested ? path.resolve(requested) : path.join(fs.mkdtempSync(path.join(os.tmpdir(), "capture-")), "narrate.mp4");
    if (path.extname(output).toLowerCase() !== ".mp4") throw new Failure("Expected an .mp4 output path");
    const workdir = output.slice(0, output.length - path.extname(output).length) + ".narrate";
    let timeline: Timeline;
    if (recompose) {
      timeline = loadTimeline(script, workdir);
    } else {
      fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
      if (fs.existsSync(output) || fs.existsSync(workdir)) throw new Failure("Recording already exists. Choose a new output or use --recompose.");
      fs.mkdirSync(workdir, { mode: 0o700 });
      timeline = await record(script, workdir, tmp);
      log(`Recording saved to ${workdir}/raw.mp4`);
    }

    const n = script.scenes.length;
    let voices: Voice[] = Array(n).fill(null);
    if (show.voice) {
      const engine = await Engine.start();
      let failed = true;
      try {
        voices = await synthesize(script, tmp);
        failed = false;
      } finally {
        await engine.stop(failed);
      }
    }
    const clock = new Clock(timeline, voices);

    const captions = show.captions ? script.scenes.map(sceneCaption) : Array(n).fill(null);
    const keyLabels = show.keys ? keyGroups(timeline.keys, clock) : [];
    let parts: Parts = { captions: Array(n).fill(null), keys: [], title: null };
    if (captions.some(Boolean) || keyLabels.length || script.title) {
      parts = renderParts(script, timeline, captions, keyLabels, tmp);
    }
    const titleSec = Number(script.title?.seconds ?? TITLE_SEC);
    const staging = fs.mkdtempSync(path.join(path.dirname(output), ".render-"));
    const movie = path.join(staging, "movie.mp4");
    let starts: number[];
    try {
      starts = compose(timeline, path.join(workdir, "raw.mp4"), clock, parts, titleSec, voices, show, movie);
      if (recompose) fs.renameSync(movie, output);
      else fs.linkSync(movie, output);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    log(`Saved ${output}`);
    log("Scene start times (s): " + starts.map((t) => t.toFixed(2)).join(", "));
    return 0;
  } catch (e) {
    if (!(e instanceof Failure)) throw e;
    if (!interrupted) log(`Error: ${e.message}`);
    return 1;
  } finally {
    offInterrupt();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const isMain = import.meta.main ?? (process.argv[1] !== undefined && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) process.exitCode = await main();
