import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as ts from "typescript";

const script = path.resolve("scripts/patch-movi-player.mjs");
const originalCache = 'cache: { type: "lru", maxSizeMB: 520 }';
const patchedCache = 'cache: { type: "lru", maxSizeMB: this._bufferSize > 0 ? this._bufferSize : 520 }';
const cacheFiles = [
  "dist/element.slim.js",
  "dist/element.js",
  "dist/element.slim.cjs",
  "dist/element.cjs",
  "dist/element.slim.global.js",
  "dist/element.global.js",
  "dist/index.js",
  "dist/index.cjs",
  "dist/render/MoviElement.js",
];
const modularElementFile = "dist/render/MoviElement.js";
const setterFiles = cacheFiles.filter((file) => file !== modularElementFile);
const modularSetterFile = "dist/source/HttpSource.js";
const modularNativeWrapperFile = "dist/render/NativeVideoWrapper.js";
const nativeWrapperFiles = [
  ...cacheFiles.filter((file) => file !== modularElementFile),
  modularNativeWrapperFile,
];
const wrapperFiles = ["dist/react/wrapper.js", "dist/react/wrapper.tsx"];
const modularSetterOriginal = `  setMaxBufferSize(megabytes) {
        if (!(megabytes > 0))
            return;
        this.maxBufferSizeMB = megabytes;
        if (this.size > 0) {`;

function nativeWrapperFixture(modular: boolean) {
  if (modular) {
    return `export class NativeVideoWrapper extends EventEmitter {
    async load(url, opts = {}) {
        if (opts.autoplay) {
            this._playIntent = true;
            try {
                await this.video.play();
            }
            catch {
                // Autoplay blocked while unmuted — retry muted, matching Movi's policy.
                this.video.muted = true;
                this._muted = true;
                try {
                    await this.video.play();
                }
                catch {
                    this._playIntent = false;
                }
            }
            if (this._playIntent)
                this.resumeAudio();
        }
    }
    async play() {}
}
`;
  }
  return `class NativeVideoWrapper extends EventEmitter {
  async load(A, I = {}) {
    if (I.autoplay) {
      this._playIntent = true;
      try {
        await this.video.play();
      } catch {
        this.video.muted = true, this._muted = true;
        try {
          await this.video.play(), this.emit("autoplaymuted", void 0);
        } catch {
          this._playIntent = false;
        }
      }
      this._playIntent && this.resumeAudio();
    }
  }
  async play() {}
}
`;
}

function bundledSetter() {
  return `class HttpSource {
  setMaxBufferSize(A) {
    if (A > 0 && (this.maxBufferSizeMB = A, this.size > 0)) {
      this.resizeBuffer(1);
    }
  }
}
${nativeWrapperFixture(false)}`;
}

function mediaSessionFixture(second = false) {
  return `    ${second ? "updatePlaylistMediaSession" : "setupMediaSession"}() {
      const ms = navigator.mediaSession;
      const set = (action, handler) => {
        try {
          ms.setActionHandler(action, handler);
        } catch {}
      };
    }
`;
}

function moviElementFixture(modular: boolean) {
  const settings = modular
    ? `      new MutationObserver(sync).observe(menu, {
                attributes: true,
                attributeFilter: ["class"],
            });
`
    : `      new MutationObserver(sync).observe(menu, { attributes: true, attributeFilter: ["class"] });
`;
  const hostResize = modular
    ? `      const resizeObserver = new ResizeObserver(() => {
        this.updateCanvasSize();
      });
      resizeObserver.observe(this);
      window.addEventListener("resize", () => {
        this.updateCanvasSize();
      });
`
    : `      "undefined" != typeof ResizeObserver ? new ResizeObserver(() => {
        this.updateCanvasSize();
      }).observe(this) : window.addEventListener("resize", () => {
        this.updateCanvasSize();
      });
`;
  const sourceScope = modular
    ? `        this._sourceAbort.abort();
        // Drop any pending rounding re-applies
        for (const timer of this._roundingTimers) {
          clearTimeout(timer);
        }
`
    : `        this._sourceAbort.abort();
        for (const timer of this._roundingTimers) {
          clearTimeout(timer);
        }
`;
  return `${modular ? "export " : ""}class MoviElement extends HTMLElement {
    connectedCallback() {
    }
    disconnectedCallback() {
${sourceScope}    }
    reviewedObservers() {
      this._captionObserver.observe(this.subtitleOverlay, { childList: true });
      new MutationObserver(() => this.updateTimelineArrows()).observe(this.shadowRoot, { childList: true });
      new ResizeObserver(() => this.updateTimelineArrows()).observe(this.timeline, { box: "border-box" });
${settings}      this._iconObserver.observe(this.shadowRoot, { childList: true });
      this._iconObserver.observe(this._menuPortalRoot, { childList: true });
${hostResize}    }
    reviewedListeners() {
      const closeVolume = () => {};
      setTimeout(() => {
        document.addEventListener("click", closeVolume);
      }, 10);
      document.removeEventListener("click", closeVolume);
      document.addEventListener("click", this.audioHandler);
      document.addEventListener("click", this.subtitleHandler);
      document.addEventListener("click", this.speedHandler);
      document.addEventListener("click", this.expansionHandler);
      document.addEventListener("click", this.contextHandler);
      document.addEventListener("mousemove", this.moveHandler);
      document.addEventListener("mouseup", this.upHandler);
      document.addEventListener("touchmove", this.touchMoveHandler);
      document.addEventListener("touchend", this.touchEndHandler);
      document.addEventListener("fullscreenchange", this.fullscreenHandler);
      window.addEventListener("pointermove", this.pointerMoveHandler);
      window.addEventListener("pointerup", this.pointerUpHandler);
      window.addEventListener("pointercancel", this.pointerCancelHandler);
      window.removeEventListener("pointermove", this.pointerMoveHandler);
      window.removeEventListener("pointerup", this.pointerUpHandler);
      window.removeEventListener("pointercancel", this.pointerCancelHandler);
    }
${mediaSessionFixture()}${mediaSessionFixture(true)}    async setupAudioOutputs() {
      navigator.mediaDevices.addEventListener("devicechange", () => {
        this.refreshAudioOutputs();
      });
    }
    async refreshAudioOutputs() {}
}
// This intentional module-level listener is outside the reviewed class.
document.addEventListener("mousemove", () => {});
`;
}

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dhakaflix-movi-patch-"));
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ version: "0.4.1" }));
  for (const relative of cacheFiles) {
    const file = path.join(directory, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const modular = relative === modularElementFile;
    fs.writeFileSync(
      file,
      `const config = { ${originalCache} };\n${moviElementFixture(modular)}${modular ? "" : bundledSetter()}`,
    );
  }
  const modularFile = path.join(directory, modularSetterFile);
  fs.mkdirSync(path.dirname(modularFile), { recursive: true });
  fs.writeFileSync(modularFile, `class HttpSource {\n${modularSetterOriginal}\n    }\n  }\n}\n`);
  const nativeFile = path.join(directory, modularNativeWrapperFile);
  fs.mkdirSync(path.dirname(nativeFile), { recursive: true });
  fs.writeFileSync(nativeFile, nativeWrapperFixture(true));
  for (const relative of wrapperFiles) {
    const file = path.join(directory, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const comma = relative.endsWith(".tsx") ? "," : "";
    fs.writeFileSync(file, `      {\n        wasmurl: props.wasmurl${comma}\n      },\n`);
  }
  return directory;
}

function run(directory: string) {
  return execFileSync(process.execPath, [script, directory], { encoding: "utf8" });
}

function contents(directory: string) {
  const files = [...new Set([...cacheFiles, modularSetterFile, modularNativeWrapperFile, ...wrapperFiles])];
  return Object.fromEntries(files.map((relative) => [
    relative,
    fs.readFileSync(path.join(directory, relative), "utf8"),
  ]));
}

test("Movi patch caps buffers, owns native lifecycles, and is idempotent", () => {
  const directory = fixture();
  try {
    run(directory);
    const patched = contents(directory);
    for (const relative of cacheFiles) {
      const source = patched[relative];
      assert.ok(source.includes(patchedCache), relative);
      assert.ok(!source.includes(originalCache), relative);
      assert.ok(source.includes("_observerBindings = new Map();"), relative);
      assert.ok(source.includes("_globalListenerBindings = [];"), relative);
      assert.ok(source.includes("this._resumeGlobalListeners();"), relative);
      assert.ok(source.includes("this._disconnectGlobalListeners();"), relative);
      assert.ok(source.includes("_teardownMediaSession() {"), relative);
      assert.ok(source.includes("this._teardownMediaSession();"), relative);
      assert.ok(source.includes("this._setMediaSessionAction("), relative);
      assert.ok(source.includes("this._audioOutputsHandler = null;"), relative);
      assert.ok(source.includes("this._audioOutputsBound = false;"), relative);
      assert.ok(source.includes("this.abortSourceRequests();"), relative);
      assert.ok(source.includes('navigator.mediaDevices.addEventListener("devicechange", this._audioOutputsHandler = () => {'), relative);
      assert.equal(source.split('this._listenGlobal(document, "click",').length - 1, 5, relative);
      assert.equal(source.split('document.addEventListener("mousemove",').length - 1, 1, `${relative}: module-level listener must remain`);
      assert.equal(source.split('this._listenGlobal(document, "mousemove",').length - 1, 1, relative);
      assert.ok(!source.includes("ms.setActionHandler(action, handler);"), relative);
      if (relative.endsWith(".tsx")) continue;
      execFileSync(process.execPath, ["--check", path.join(directory, relative)]);
    }
    for (const relative of setterFiles) {
      assert.match(patched[relative], /this\.maxBufferSizeMB !== A/, relative);
    }
    assert.ok(patched[modularSetterFile].includes("|| this.maxBufferSizeMB === megabytes"));
    execFileSync(process.execPath, ["--check", path.join(directory, modularSetterFile)]);
    for (const relative of nativeWrapperFiles) {
      const source = patched[relative];
      assert.equal(source.split("if (this._destroyed || this.video.error)").length - 1, 1, relative);
      assert.ok(source.includes("!this._destroyed && !this.video.error"), relative);
      execFileSync(process.execPath, ["--check", path.join(directory, relative)]);
    }
    for (const relative of wrapperFiles) {
      assert.ok(patched[relative].includes("buffersize: props.buffersize"), relative);
    }
    run(directory);
    assert.deepEqual(contents(directory), patched);
    const modal = fs.readFileSync(path.resolve("components/video-player-modal.tsx"), "utf8");
    assert.match(modal, /buffersize=\{64\}/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Movi patch rejects a changed wrapper before writing any file", () => {
  const directory = fixture();
  try {
    const invalid = path.join(directory, wrapperFiles[1]);
    fs.writeFileSync(invalid, "distribution changed\n");
    const before = contents(directory);
    assert.throws(() => run(directory), /expected one reviewed React wrapper mount site/);
    assert.deepEqual(contents(directory), before);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Movi patch rejects changed Media Session registrations before writing", () => {
  const directory = fixture();
  try {
    const invalid = path.join(directory, modularElementFile);
    const original = fs.readFileSync(invalid, "utf8");
    fs.writeFileSync(invalid, original.replace("ms.setActionHandler(action, handler);", "ms.setActionHandler(action);"));
    const before = contents(directory);
    assert.throws(() => run(directory), /expected 2 reviewed Media Session registration helpers/);
    assert.deepEqual(contents(directory), before);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Movi patch rejects a changed native wrapper before writing any file", () => {
  const directory = fixture();
  try {
    const invalid = path.join(directory, modularNativeWrapperFile);
    const original = fs.readFileSync(invalid, "utf8");
    fs.writeFileSync(invalid, original.replace("this.video.muted = true;", "this.video.muted = false;"));
    const before = contents(directory);
    assert.throws(() => run(directory), /native fatal-error autoplay guard/);
    assert.deepEqual(contents(directory), before);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

type DynamicHarness = Record<string, unknown>;
type HarnessConstructor = new () => DynamicHarness;

const realElementFile = path.resolve("node_modules/movi-player/dist/render/MoviElement.js");

let realClassCache: { sourceFile: ts.SourceFile; declaration: ts.ClassDeclaration } | undefined;

function realClass() {
  if (realClassCache) return realClassCache;
  const source = fs.readFileSync(realElementFile, "utf8");
  const sourceFile = ts.createSourceFile(
    realElementFile,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  let declaration: ts.ClassDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name?.text === "MoviElement") {
      declaration = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(declaration, "the real MoviElement class must be present");
  realClassCache = { sourceFile, declaration };
  return realClassCache;
}

function realMethodNode(name: string): ts.MethodDeclaration {
  const { sourceFile, declaration } = realClass();
  const method = declaration.members.find((member) =>
    ts.isMethodDeclaration(member) && member.name?.getText(sourceFile) === name
  );
  assert.ok(method && ts.isMethodDeclaration(method), `missing real method ${name}`);
  return method;
}

function realMethod(name: string): string {
  const { sourceFile, declaration } = realClass();
  const method = declaration.members.find((member) =>
    ts.isMethodDeclaration(member) && member.name?.getText(sourceFile) === name
  );
  assert.ok(method, `missing real method ${name}`);
  return method.getText(sourceFile);
}

function invoke(target: DynamicHarness, name: string, ...args: unknown[]): unknown {
  const method = target[name];
  assert.equal(typeof method, "function", `missing harness method ${name}`);
  return (method as (...values: unknown[]) => unknown).apply(target, args);
}

function makeHarness(
  names: string[],
  globals: { navigator?: unknown; window?: unknown; MoviElement?: unknown } = {},
  extraMethods: string[] = []
): DynamicHarness {
  const methods = names.map(realMethod);
  const factory = new Function(
    "navigator",
    "window",
    "MoviElement",
    `return class Harness {\n${[...methods, ...extraMethods].join("\n")}\n}`
  ) as (...values: unknown[]) => HarnessConstructor;
  const Harness = factory(globals.navigator, globals.window, globals.MoviElement);
  return new Harness();
}

class FakeEventTarget {
  private listeners = new Map<string, Set<unknown>>();

  addEventListener(type: string, listener: unknown, _options?: unknown) {
    const listeners = this.listeners.get(type) ?? new Set<unknown>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: unknown, _options?: unknown) {
    this.listeners.get(type)?.delete(listener);
  }

  count(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }
}

class FakeMediaSession {
  handlers = new Map<string, unknown>();
  playbackState = "playing";
  metadata: unknown = { title: "runtime" };
  positionClears = 0;

  setActionHandler(action: string, handler: unknown) {
    if (handler == null) this.handlers.delete(action);
    else this.handlers.set(action, handler);
  }

  setPositionState(..._args: unknown[]) {
    this.positionClears += 1;
  }
}

function realDistributionFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dhakaflix-movi-real-"));
  const files = ["package.json", ...new Set([...cacheFiles, modularSetterFile, modularNativeWrapperFile, ...wrapperFiles])];
  for (const relative of files) {
    const destination = path.join(directory, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.resolve("node_modules/movi-player", relative), destination);
  }
  return directory;
}

test("the real Movi distribution converges and a second patch is a no-op", () => {
  const directory = realDistributionFixture();
  try {
    run(directory);
    const once = contents(directory);
    const second = run(directory);
    assert.match(second, /\(0 updated\)/);
    assert.deepEqual(contents(directory), once);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("real native load guards fatal errors but preserves muted autoplay recovery", async () => {
  const file = path.resolve("node_modules/movi-player", modularNativeWrapperFile);
  const source = fs.readFileSync(file, "utf8");
  const start = source.indexOf("    async load(url, opts = {}) {");
  const end = source.indexOf("    async play() {", start);
  assert.ok(start >= 0 && end > start, "the reviewed native load method must be present");
  const factory = new Function(
    "Logger",
    "TAG",
    `return class NativeHarness {\n${source.slice(start, end)}\n}`
  ) as (logger: unknown, tag: string) => HarnessConstructor;
  const Harness = factory({ info() {} }, "NativeVideoWrapper");

  async function runLoad(
    play: (context: { harness: DynamicHarness; call: number }) => Promise<void>,
    destroyed = false,
    mediaError = false
  ) {
    const harness = new Harness();
    let calls = 0;
    const video = {
      error: mediaError ? new Error("fatal media error") : null as Error | null,
      removeAttribute() {},
      load() {},
      play: () => play({ harness, call: ++calls }),
      volume: 1,
      playbackRate: 1,
      muted: false,
    };
    let resumes = 0;
    Object.assign(harness, {
      video,
      _destroyed: destroyed,
      _playIntent: false,
      setState() {},
      attachSplitAudio() {},
      resumeAudio() { resumes += 1; },
      emit() {},
    });
    await invoke(harness, "load", "movie.mp4", { autoplay: true });
    return { harness, video, resumes, calls };
  }

  function deferred() {
    let resolve: () => void = () => undefined;
    let reject: (reason: Error) => void = () => undefined;
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = () => resolvePromise();
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  async function runDestructionRace(targetCall: 1 | 2, outcome: "resolve" | "reject") {
    const pending = [deferred(), deferred()];
    const started = deferred();
    let harness: DynamicHarness | undefined;
    const loading = runLoad(({ harness: current, call }) => {
      harness = current;
      if (call === targetCall) started.resolve();
      if (call === 1 && targetCall === 2) {
        return Promise.reject(new Error("autoplay policy"));
      }
      return pending[call - 1].promise;
    });
    await started.promise;
    assert.ok(harness, "play must start before the wrapper is destroyed");
    harness._destroyed = true;
    harness._playIntent = false;
    if (outcome === "resolve") pending[targetCall - 1].resolve();
    else pending[targetCall - 1].reject(new Error("play aborted by destroy"));
    const result = await loading;
    const label = `destroy during play ${targetCall} (${outcome})`;
    assert.equal(result.calls, targetCall, `${label}: no additional play retry`);
    assert.equal(result.resumes, 0, `${label}: no companion audio resume`);
    assert.equal(result.harness._playIntent, false, `${label}: play intent stays cleared`);
    assert.equal(result.video.muted, targetCall === 2, `${label}: mute only after a policy retry`);
  }

  for (const targetCall of [1, 2] as const) {
    for (const outcome of ["resolve", "reject"] as const) {
      await runDestructionRace(targetCall, outcome);
    }
  }

  let fatalCalls = 0;
  const fatal = await runLoad(async () => {
    fatalCalls += 1;
    throw new Error("fatal media error");
  }, true);
  assert.equal(fatalCalls, 1, "a destroyed wrapper must not retry muted playback");
  assert.equal(fatal.harness._playIntent, false);
  assert.equal(fatal.resumes, 0);
  assert.equal(fatal.video.muted, false);

  let errorCalls = 0;
  const mediaError = await runLoad(async () => {
    errorCalls += 1;
    throw new Error("fatal media error");
  }, false, true);
  assert.equal(errorCalls, 1, "a media error must not retry muted playback");
  assert.equal(mediaError.harness._playIntent, false);
  assert.equal(mediaError.resumes, 0);

  let policyCalls = 0;
  const policy = await runLoad(async () => {
    policyCalls += 1;
    if (policyCalls === 1) throw new Error("autoplay policy");
  });
  assert.equal(policyCalls, 2, "an ordinary policy rejection still retries muted");
  assert.equal(policy.video.muted, true);
  assert.equal(policy.resumes, 1);
});

test("real global listener bindings remove temporary listeners and re-arm persistent ones", () => {
  const harness = makeHarness([
    "_listenGlobal",
    "_listenTemporaryGlobal",
    "_unlistenGlobal",
    "_resumeGlobalListeners",
    "_disconnectGlobalListeners",
  ]);
  harness._globalListenerBindings = [];
  const target = new FakeEventTarget();
  const persistent = () => undefined;
  const temporary = () => undefined;
  invoke(harness, "_listenGlobal", target, "click", persistent);
  invoke(harness, "_listenTemporaryGlobal", target, "pointermove", temporary);
  assert.equal(target.count("click"), 1);
  assert.equal(target.count("pointermove"), 1);

  invoke(harness, "_disconnectGlobalListeners");
  assert.equal(target.count("click"), 0);
  assert.equal(target.count("pointermove"), 0);
  assert.equal((harness._globalListenerBindings as unknown[]).length, 1);
  invoke(harness, "_resumeGlobalListeners");
  invoke(harness, "_resumeGlobalListeners");
  assert.equal(target.count("click"), 1, "reconnect must not duplicate a persistent listener");
  assert.equal(target.count("pointermove"), 0, "temporary listeners stay retired");
  invoke(harness, "_disconnectGlobalListeners");
  assert.equal(target.count("click"), 0);
});

test("real observer bindings disconnect and restore every registered target", () => {
  const harness = makeHarness(["_observe", "_resumeObservers", "_disconnectObservers"]);
  harness._observerBindings = new Map();
  const firstTarget = {};
  const secondTarget = {};
  const targets = new Set<unknown>();
  const observer = {
    observe(target: unknown) { targets.add(target); },
    disconnect() { targets.clear(); },
  };
  invoke(harness, "_observe", observer, firstTarget, { childList: true });
  invoke(harness, "_observe", observer, secondTarget, { attributes: true });
  assert.equal(targets.size, 2);
  invoke(harness, "_disconnectObservers");
  assert.equal(targets.size, 0);
  invoke(harness, "_resumeObservers");
  assert.deepEqual(targets, new Set([firstTarget, secondTarget]));
});

test("real Media Session teardown preserves a replacement owner and can re-arm", () => {
  const mediaSession = new FakeMediaSession();
  const harness = makeHarness(
    ["_setMediaSessionAction", "_teardownMediaSession", "setupMediaSession"],
    { navigator: { mediaSession } }
  );
  const replacement = makeHarness(
    ["_setMediaSessionAction", "_teardownMediaSession", "setupMediaSession"],
    { navigator: { mediaSession } }
  );
  invoke(harness, "setupMediaSession");
  invoke(replacement, "setupMediaSession");
  const replacementPlay = mediaSession.handlers.get("play");
  assert.equal(typeof replacementPlay, "function");
  assert.equal(mediaSession.handlers.size, 6);

  invoke(harness, "_teardownMediaSession");
  assert.equal(mediaSession.handlers.get("play"), replacementPlay);
  assert.equal(mediaSession.playbackState, "playing");
  assert.deepEqual(mediaSession.metadata, { title: "runtime" });
  invoke(replacement, "_teardownMediaSession");
  assert.equal(mediaSession.handlers.size, 0);
  assert.equal(mediaSession.playbackState, "none");
  assert.equal(mediaSession.metadata, null);
  assert.equal(mediaSession.positionClears, 1);

  invoke(replacement, "setupMediaSession");
  assert.equal(mediaSession.handlers.size, 6, "a reconnected element registers fresh handlers");
  assert.equal(replacement._mediaSessionReady, true);
  invoke(replacement, "_teardownMediaSession");
});

test("real disconnect ownership prefix removes device listeners and reconnect gets a fresh abort scope", async () => {
  const disconnected = realMethodNode("disconnectedCallback");
  const statements = disconnected.body?.statements ?? [];
  const abortIndex = statements.findIndex((statement) =>
    statement.getText().includes("this.abortSourceRequests()")
  );
  assert.ok(abortIndex >= 0, "the real disconnect must abort source requests");
  const ownershipPrefix = statements.slice(0, abortIndex + 1)
    .map((statement) => statement.getText())
    .join("\n");
  const devices = new FakeEventTarget();
  const windowTarget = new FakeEventTarget();
  const harness = makeHarness(
    ["setupAudioOutputs", "abortSourceRequests"],
    {
      navigator: { mediaDevices: devices },
      window: windowTarget,
      MoviElement: { audioSinkSupported: () => true },
    },
    [`disconnectOwnedResources() {\n${ownershipPrefix}\n}`]
  );
  harness._audioOutputsBound = false;
  harness._audioOutputDeviceId = "";
  harness.refreshAudioOutputs = async () => undefined;
  harness._teardownMediaSession = () => undefined;
  harness._disconnectGlobalListeners = () => undefined;
  harness._disconnectObservers = () => undefined;
  harness._resizeHandler = null;
  harness._sourceAbort = new AbortController();
  await invoke(harness, "setupAudioOutputs");
  await invoke(harness, "setupAudioOutputs");
  assert.equal(devices.count("devicechange"), 1, "the setup guard binds only once");
  const oldHandler = harness._audioOutputsHandler;
  invoke(harness, "disconnectOwnedResources");
  assert.equal(devices.count("devicechange"), 0);
  assert.equal(harness._audioOutputsHandler, null);
  assert.equal(harness._audioOutputsBound, false);

  const oldAbort = harness._sourceAbort as AbortController;
  invoke(harness, "abortSourceRequests");
  assert.equal(oldAbort.signal.aborted, true);
  assert.notEqual(harness._sourceAbort, oldAbort);
  await invoke(harness, "setupAudioOutputs");
  assert.equal(devices.count("devicechange"), 1);
  assert.notEqual(harness._audioOutputsHandler, oldHandler);

  const connected = realMethod("connectedCallback");
  assert.match(connected, /this\._resumeGlobalListeners\(\);/);
  assert.match(connected, /this\._resumeObservers\(\);/);
  const disconnectedText = realMethod("disconnectedCallback");
  assert.match(disconnectedText, /this\._teardownMediaSession\(\);/);
  assert.match(disconnectedText, /this\._disconnectGlobalListeners\(\);/);
  assert.match(disconnectedText, /this\._disconnectObservers\(\);/);
});
