// movi-player 0.4.1 constructs HttpSource and its LRU cache before applying
// the element's buffersize attribute. Its React wrapper also reflects that
// attribute only after connection. Patch the pinned distribution so an explicit
// cap is present at creation and source construction. The HTTP setter also
// ignores an unchanged cap so the element's post-load notification cannot
// reallocate a live linear buffer. An optional package directory argument lets
// tests use a fixture instead of node_modules.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(root, "node_modules", "movi-player");
const originalCache = 'cache: { type: "lru", maxSizeMB: 520 }';
const previousCachePatch = 'cache: { type: "lru", maxSizeMB: this._bufferSize > 0 ? this._bufferSize : 64 }';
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
const bundledSetterFiles = cacheFiles.filter((file) => !file.includes("/render/"));
const modularElementFile = "dist/render/MoviElement.js";
const modularSetterFile = "dist/source/HttpSource.js";
const modularSetterOriginal = `  setMaxBufferSize(megabytes) {
        if (!(megabytes > 0))
            return;
        this.maxBufferSizeMB = megabytes;
        if (this.size > 0) {`;
const modularSetterPatched = `  setMaxBufferSize(megabytes) {
        if (!(megabytes > 0) || this.maxBufferSizeMB === megabytes)
            return;
        this.maxBufferSizeMB = megabytes;
        if (this.size > 0) {`;
const bundledSetterOriginal = /setMaxBufferSize\(([\w$]+)\) \{\n( +)if \(\1 > 0 && \(this\.maxBufferSizeMB = \1, this\.size > 0\)\) \{/g;
const bundledSetterPatched = /setMaxBufferSize\(([\w$]+)\) \{\n( +)if \(\1 > 0 && this\.maxBufferSizeMB !== \1 && \(this\.maxBufferSizeMB = \1, this\.size > 0\)\) \{/g;

const modularNativeWrapperFile = "dist/render/NativeVideoWrapper.js";
const nativeWrapperFiles = [
  ...cacheFiles.filter((file) => file !== modularElementFile),
  modularNativeWrapperFile,
];
const nativeCatchOriginal = /(\}[ \t]*(?:\n[ \t]*)?catch \{\n)([ \t]*)(?=(?:\/\/ Autoplay blocked while unmuted[^\n]*\n\2this\.video\.muted = true;\n\2this\._muted = true;|this\.video\.muted = true, this\._muted = true;))/g;
const nativeCatchPatched = /if \(this\._destroyed \|\| this\.video\.error\) \{\n[ \t]*this\._playIntent = false;\n[ \t]*return;\n[ \t]*\}/g;
const nativeResumeOriginal = /if \(this\._playIntent\)\n[ \t]*this\.resumeAudio\(\);|this\._playIntent && this\.resumeAudio\(\);/g;
const nativeResumePatched = /if \(this\._playIntent && !this\._destroyed && !this\.video\.error\)\n[ \t]*this\.resumeAudio\(\);|this\._playIntent && !this\._destroyed && !this\.video\.error && this\.resumeAudio\(\);/g;

const wrapperPatches = [
  {
    relative: "dist/react/wrapper.js",
    original: "        wasmurl: props.wasmurl\n",
    patched: "        wasmurl: props.wasmurl,\n        buffersize: props.buffersize\n",
  },
  {
    relative: "dist/react/wrapper.tsx",
    original: "        wasmurl: props.wasmurl,\n",
    patched: "        wasmurl: props.wasmurl,\n        buffersize: props.buffersize,\n",
  },
];

const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
if (manifest.version !== "0.4.1") {
  throw new Error(`movi-player ${manifest.version} is not the reviewed 0.4.1 distribution`);
}

// Compose every transformation in memory and write each file at most once.
// No file is touched until every reviewed target has passed validation.
const updates = [];
function readCurrent(file) {
  return updates.find((update) => update.file === file)?.after ?? readFileSync(file, "utf8");
}
function stage(file, before, after) {
  const index = updates.findIndex((update) => update.file === file);
  if (index === -1) {
    updates.push({ file, before, after });
  } else {
    updates[index] = { file, before: updates[index].before, after };
  }
}
function patternCount(pattern, text) {
  pattern.lastIndex = 0;
  return Array.from(text.matchAll(pattern)).length;
}
function occurrenceCount(text, pattern) {
  return typeof pattern === "string"
    ? text.split(pattern).length - 1
    : patternCount(pattern, text);
}
function replaceReviewed(text, relative, label, original, patched, replacement) {
  const originalCount = occurrenceCount(text, original);
  const patchedCount = occurrenceCount(text, patched);
  if (originalCount === 0 && patchedCount === 1) return text;
  if (originalCount !== 1 || patchedCount !== 0) {
    throw new Error(
      `${relative}: expected one reviewed ${label}; ` +
        `found original=${originalCount}, patched=${patchedCount}`
    );
  }
  if (typeof original === "string") return text.replace(original, replacement);
  original.lastIndex = 0;
  return text.replace(original, replacement);
}
function mapClass(text, relative, className, transform) {
  const declaration = new RegExp(`^([ \\t]*)(?:export )?class ${className} extends [^\\n{]+\\{`, "gm");
  const match = declaration.exec(text);
  if (!match || occurrenceCount(text, declaration) !== 1) {
    throw new Error(`${relative}: expected one reviewed ${className} class`);
  }
  const contentStart = match.index + match[0].length;
  const rest = text.slice(contentStart);
  const end = new RegExp(`\\n${match[1]}\\}\\n`).exec(rest);
  if (!end) throw new Error(`${relative}: expected one reviewed ${className} class end`);
  const contentEnd = contentStart + end.index;
  return text.slice(0, contentStart) +
    transform(text.slice(contentStart, contentEnd)) +
    text.slice(contentEnd);
}
function mapMoviElementClass(text, relative, transform) {
  return mapClass(text, relative, "MoviElement", transform);
}
function mapClassMethod(text, relative, className, methodName, transform) {
  return mapClass(text, relative, className, (classText) => {
    const declaration = new RegExp(`^([ \\t]*)async ${methodName}\\([^\\n]*\\) \\{$`, "gm");
    const match = declaration.exec(classText);
    if (!match || occurrenceCount(classText, declaration) !== 1) {
      throw new Error(`${relative}: expected one reviewed ${className}.${methodName}`);
    }
    const contentStart = match.index + match[0].length;
    const rest = classText.slice(contentStart);
    const end = new RegExp(`\\n${match[1]}\\}\\n`).exec(rest);
    if (!end) throw new Error(`${relative}: expected one reviewed ${className}.${methodName} end`);
    const contentEnd = contentStart + end.index;
    return classText.slice(0, contentStart) +
      transform(classText.slice(contentStart, contentEnd)) +
      classText.slice(contentEnd);
  });
}
function insertLifecycleCall(text, relative, callback, method) {
  const marker = `this.${method}();`;
  const count = occurrenceCount(text, marker);
  if (count === 1) return text;
  if (count !== 0) throw new Error(`${relative}: duplicate reviewed ${method} call`);
  const pattern = new RegExp(`^([ \\t]*)${callback}\\(\\) \\{$`, "gm");
  const match = pattern.exec(text);
  if (!match || occurrenceCount(text, pattern) !== 1) {
    throw new Error(`${relative}: expected one reviewed ${callback}`);
  }
  return text.replace(match[0], `${match[0]}\n${match[1]}  ${marker}`);
}
function replaceAllReviewed(
  text, relative, label, original, patched, replacement, expected
) {
  const originalCount = occurrenceCount(text, original);
  const patchedCount = occurrenceCount(text, patched);
  if (originalCount === 0 && patchedCount === expected) return text;
  if (originalCount !== expected || patchedCount !== 0) {
    throw new Error(
      `${relative}: expected ${expected} reviewed ${label}; ` +
        `found original=${originalCount}, patched=${patchedCount}`
    );
  }
  if (typeof original === "string") return text.split(original).join(replacement);
  original.lastIndex = 0;
  return text.replace(original, replacement);
}

for (const relative of cacheFiles) {
  const file = path.join(packageDir, relative);
  const before = readCurrent(file);
  if (before.split(patchedCache).length - 1 === 1) {
    stage(file, before, before);
    continue;
  }
  const previousCount = before.split(previousCachePatch).length - 1;
  const originalCount = before.split(originalCache).length - 1;
  if (previousCount === 1 && originalCount === 0) {
    stage(file, before, before.replace(previousCachePatch, patchedCache));
    continue;
  }
  if (originalCount !== 1 || previousCount !== 0) {
    throw new Error(
      `${relative}: expected one reviewed Movi cache construction site; ` +
        `found original=${originalCount}, previousPatch=${previousCount}`
    );
  }
  stage(file, before, before.replace(originalCache, patchedCache));
}

for (const relative of bundledSetterFiles) {
  const file = path.join(packageDir, relative);
  const before = readCurrent(file);
  const originalCount = patternCount(bundledSetterOriginal, before);
  const patchedCount = patternCount(bundledSetterPatched, before);
  if (patchedCount === 1 && originalCount === 0) {
    stage(file, before, before);
    continue;
  }
  if (originalCount !== 1 || patchedCount !== 0) {
    throw new Error(
      `${relative}: expected one reviewed HTTP buffer setter; ` +
        `found original=${originalCount}, patched=${patchedCount}`
    );
  }
  bundledSetterOriginal.lastIndex = 0;
  const after = before.replace(
    bundledSetterOriginal,
    (_match, parameter, indent) =>
      `setMaxBufferSize(${parameter}) {\n${indent}if (${parameter} > 0 && ` +
      `this.maxBufferSizeMB !== ${parameter} && (this.maxBufferSizeMB = ${parameter}, ` +
      `this.size > 0)) {`
  );
  stage(file, before, after);
}

{
  const file = path.join(packageDir, modularSetterFile);
  const before = readCurrent(file);
  const originalCount = before.split(modularSetterOriginal).length - 1;
  const patchedCount = before.split(modularSetterPatched).length - 1;
  if (patchedCount === 1 && originalCount === 0) {
    stage(file, before, before);
  } else if (originalCount === 1 && patchedCount === 0) {
    stage(file, before, before.replace(modularSetterOriginal, modularSetterPatched));
  } else {
    throw new Error(
      `${modularSetterFile}: expected one reviewed modular HTTP buffer setter; ` +
        `found original=${originalCount}, patched=${patchedCount}`
    );
  }
}

// MoviElement creates several observers with callbacks that close over the
// element. Anonymous observers keep the whole shadow tree (including canvases
// and their GPU contexts) alive after React removes the element. Register each
// persistent observer with its target, disconnect them on removal, and re-arm
// the same bindings if the element is reconnected. The source-child observer
// already has independent disconnect/recreate logic and is deliberately left
// out of this registry.
for (const relative of cacheFiles) {
  const file = path.join(packageDir, relative);
  const before = readCurrent(file);
  let after = before;
  const modular = relative.includes("/render/");
  const registryMarker = "_observerBindings = new Map();";
  const resumeMarker = "this._resumeObservers();";
  const disconnectMarker = "this._disconnectObservers();";
  const registryCount = occurrenceCount(after, registryMarker);
  const resumeCount = occurrenceCount(after, resumeMarker);
  if (registryCount === 0 && resumeCount === 0) {
    const connected = /^([ \t]*)connectedCallback\(\) \{/m.exec(after);
    if (!connected || occurrenceCount(after, /^[ \t]*connectedCallback\(\) \{/gm) !== 1) {
      throw new Error(`${relative}: expected one reviewed connected callback`);
    }
    const indent = connected[1];
    const body = `${indent}  `;
    const registry = [
      `${indent}_observerBindings = new Map();`,
      `${indent}_observe(observer, target, options) {`,
      `${body}let bindings = this._observerBindings.get(observer);`,
      `${body}if (!bindings) {`,
      `${body}  bindings = new Map();`,
      `${body}  this._observerBindings.set(observer, bindings);`,
      `${body}}`,
      `${body}bindings.set(target, options);`,
      `${body}observer.observe(target, options);`,
      `${body}return observer;`,
      `${indent}}`,
      `${indent}_resumeObservers() {`,
      `${body}for (const [observer, bindings] of this._observerBindings) {`,
      `${body}  for (const [target, options] of bindings) observer.observe(target, options);`,
      `${body}}`,
      `${indent}}`,
      `${indent}_disconnectObservers() {`,
      `${body}for (const observer of this._observerBindings.keys()) observer.disconnect();`,
      `${indent}}`,
      "",
    ].join("\n");
    after = after.replace(connected[0], `${registry}${connected[0]}\n${body}${resumeMarker}`);
  } else if (registryCount !== 1 || resumeCount !== 1) {
    throw new Error(`${relative}: incomplete reviewed observer registry`);
  }

  const disconnectedCount = occurrenceCount(after, disconnectMarker);
  if (disconnectedCount === 0) {
    const disconnected = /^([ \t]*)disconnectedCallback\(\) \{/m.exec(after);
    if (!disconnected || occurrenceCount(after, /^[ \t]*disconnectedCallback\(\) \{/gm) !== 1) {
      throw new Error(`${relative}: expected one reviewed disconnected callback`);
    }
    const indent = disconnected[1];
    const body = `${indent}  `;
    const cleanup = [
      disconnected[0],
      `${body}${disconnectMarker}`,
      `${body}if (this._resizeHandler) {`,
      `${body}  window.removeEventListener("resize", this._resizeHandler);`,
      `${body}  this._resizeHandler = null;`,
      `${body}}`,
    ].join("\n");
    after = after.replace(disconnected[0], cleanup);
  } else if (disconnectedCount !== 1) {
    throw new Error(`${relative}: duplicate reviewed observer cleanup`);
  }

  after = replaceReviewed(
    after, relative, "caption observer binding",
    "this._captionObserver.observe(this.subtitleOverlay,",
    "this._observe(this._captionObserver, this.subtitleOverlay,",
    "this._observe(this._captionObserver, this.subtitleOverlay,"
  );
  after = replaceReviewed(
    after, relative, "timeline mutation observer binding",
    "new MutationObserver(() => this.updateTimelineArrows()).observe(",
    "this._observe(new MutationObserver(() => this.updateTimelineArrows()), ",
    "this._observe(new MutationObserver(() => this.updateTimelineArrows()), "
  );
  after = replaceReviewed(
    after, relative, "timeline resize observer binding",
    "new ResizeObserver(() => this.updateTimelineArrows()).observe(",
    "this._observe(new ResizeObserver(() => this.updateTimelineArrows()), ",
    "this._observe(new ResizeObserver(() => this.updateTimelineArrows()), "
  );

  if (modular) {
    const original = `new MutationObserver(sync).observe(menu, {\n                attributes: true,\n                attributeFilter: ["class"],\n            })`;
    const patched = `this._observe(new MutationObserver(sync), menu, {\n                attributes: true,\n                attributeFilter: ["class"],\n            })`;
    after = replaceReviewed(after, relative, "settings observer binding", original, patched, patched);
  } else {
    after = replaceReviewed(
      after,
      relative,
      "settings observer binding",
      /new MutationObserver\(([\w$]+)\)\.observe\(([\w$]+), \{ attributes: true, attributeFilter: \["class"\] \}\)/g,
      /this\._observe\(new MutationObserver\([\w$]+\), [\w$]+, \{ attributes: true, attributeFilter: \["class"\] \}\)/g,
      "this._observe(new MutationObserver($1), $2, { attributes: true, attributeFilter: [\"class\"] })"
    );
  }

  after = replaceReviewed(
    after, relative, "shadow icon observer binding",
    "this._iconObserver.observe(this.shadowRoot,",
    "this._observe(this._iconObserver, this.shadowRoot,",
    "this._observe(this._iconObserver, this.shadowRoot,"
  );
  after = replaceReviewed(
    after, relative, "portal icon observer binding",
    "this._iconObserver.observe(this._menuPortalRoot,",
    "this._observe(this._iconObserver, this._menuPortalRoot,",
    "this._observe(this._iconObserver, this._menuPortalRoot,"
  );

  if (modular) {
    after = replaceReviewed(
      after, relative, "host resize observer reuse",
      "const resizeObserver = new ResizeObserver(() => {",
      "const resizeObserver = this._resizeObserver ??= new ResizeObserver(() => {",
      "const resizeObserver = this._resizeObserver ??= new ResizeObserver(() => {"
    );
    after = replaceReviewed(
      after, relative, "host resize observer binding",
      "resizeObserver.observe(this);",
      "this._observe(resizeObserver, this);",
      "this._observe(resizeObserver, this);"
    );
  } else {
    after = replaceReviewed(
      after, relative, "host resize observer reuse",
      '"undefined" != typeof ResizeObserver ? new ResizeObserver(() => {',
      '"undefined" != typeof ResizeObserver ? this._observe(this._resizeObserver ??= new ResizeObserver(() => {',
      '"undefined" != typeof ResizeObserver ? this._observe(this._resizeObserver ??= new ResizeObserver(() => {'
    );
    after = replaceReviewed(
      after, relative, "host resize observer binding",
      '}).observe(this) : window.addEventListener("resize", () => {',
      '}), this) : window.addEventListener("resize", this._resizeHandler = () => {',
      '}), this) : window.addEventListener("resize", this._resizeHandler = () => {'
    );
  }
  if (modular) {
    after = replaceReviewed(
      after, relative, "resize fallback ownership",
      'window.addEventListener("resize", () => {',
      'window.addEventListener("resize", this._resizeHandler = () => {',
      'window.addEventListener("resize", this._resizeHandler = () => {'
    );
  }
  stage(file, before, after);
}

// Constructor-created document/window listeners are another strong root: an
// anonymous listener on document retains its MoviElement, shadow tree, canvases,
// and GL contexts even after disconnectedCallback destroys the player. Register
// the previously unowned listeners, remove all of them on disconnect, and re-arm
// only persistent constructor listeners if the same element is reconnected.
// Existing connected/disconnected pairs and independent PiP-window listeners are
// deliberately not rewritten.
for (const relative of cacheFiles) {
  const file = path.join(packageDir, relative);
  const before = readCurrent(file);
  let after = before;
  const modular = relative.includes("/render/");
  const registryMarker = /^[ \t]*_globalListenerBindings = \[\];$/gm;
  if (occurrenceCount(after, registryMarker) === 0) {
    const anchor = /^([ \t]*)_observerBindings = new Map\(\);$/m.exec(after);
    if (!anchor || occurrenceCount(after, /^([ \t]*)_observerBindings = new Map\(\);$/gm) !== 1) {
      throw new Error(`${relative}: expected one reviewed observer registry anchor`);
    }
    const indent = anchor[1];
    const body = `${indent}  `;
    const registry = [
      `${indent}_globalListenerBindings = [];`,
      `${indent}_listenGlobal(target, type, listener, options, persistent = true) {`,
      `${body}const binding = { target, type, listener, options, persistent };`,
      `${body}this._globalListenerBindings.push(binding);`,
      `${body}target.addEventListener(type, listener, options);`,
      `${body}return listener;`,
      `${indent}}`,
      `${indent}_listenTemporaryGlobal(target, type, listener, options) {`,
      `${body}return this._listenGlobal(target, type, listener, options, false);`,
      `${indent}}`,
      `${indent}_unlistenGlobal(target, type, listener, options) {`,
      `${body}this._globalListenerBindings = this._globalListenerBindings.filter((binding) =>`,
      `${body}  binding.target !== target || binding.type !== type || binding.listener !== listener`,
      `${body});`,
      `${body}target.removeEventListener(type, listener, options);`,
      `${indent}}`,
      `${indent}_resumeGlobalListeners() {`,
      `${body}for (const binding of this._globalListenerBindings) {`,
      `${body}  if (binding.persistent) {`,
      `${body}    binding.target.addEventListener(binding.type, binding.listener, binding.options);`,
      `${body}  }`,
      `${body}}`,
      `${indent}}`,
      `${indent}_disconnectGlobalListeners() {`,
      `${body}const bindings = this._globalListenerBindings;`,
      `${body}this._globalListenerBindings = [];`,
      `${body}for (const binding of bindings) {`,
      `${body}  binding.target.removeEventListener(binding.type, binding.listener, binding.options);`,
      `${body}  if (binding.persistent) this._globalListenerBindings.push(binding);`,
      `${body}}`,
      `${indent}}`,
      "",
    ].join("\n");
    after = after.replace(anchor[0], `${registry}${anchor[0]}`);
  } else if (occurrenceCount(after, registryMarker) !== 1) {
    throw new Error(`${relative}: duplicate reviewed global listener registry`);
  }

  after = insertLifecycleCall(after, relative, "connectedCallback", "_resumeGlobalListeners");
  after = insertLifecycleCall(after, relative, "disconnectedCallback", "_disconnectGlobalListeners");

  after = mapMoviElementClass(after, relative, (classText) => {
    let scoped = classText;
    // The delayed volume-outside-click handler is temporary. Transform it before
    // the five persistent document click handlers so their reviewed counts stay
    // distinct in both readable and minified distributions.
    scoped = replaceReviewed(
      scoped, relative, "temporary volume listener",
      /(setTimeout\(\(\) => \{\s*)document\.addEventListener\("click", ([\w$]+)\);(\s*\}, 10\);)/g,
      /(setTimeout\(\(\) => \{\s*)this\._listenTemporaryGlobal\(document, "click", ([\w$]+)\);(\s*\}, 10\);)/g,
      (_match, prefix, listener, suffix) =>
        `${prefix}this._listenTemporaryGlobal(document, "click", ${listener});${suffix}`
    );
    scoped = replaceAllReviewed(
      scoped, relative, "persistent document click listeners",
      'document.addEventListener("click",',
      'this._listenGlobal(document, "click",',
      'this._listenGlobal(document, "click",',
      5
    );
    for (const type of ["mousemove", "mouseup", "touchmove", "touchend", "fullscreenchange"]) {
      const original = `document.addEventListener("${type}",`;
      const patched = `this._listenGlobal(document, "${type}",`;
      scoped = replaceReviewed(scoped, relative, `persistent ${type} listener`, original, patched, patched);
    }
    for (const type of ["pointermove", "pointerup", "pointercancel"]) {
      const original = `window.addEventListener("${type}",`;
      const patched = `this._listenTemporaryGlobal(window, "${type}",`;
      scoped = replaceReviewed(scoped, relative, `temporary ${type} listener`, original, patched, patched);
      const removeOriginal = `window.removeEventListener("${type}",`;
      const removePatched = `this._unlistenGlobal(window, "${type}",`;
      scoped = replaceReviewed(scoped, relative, `temporary ${type} removal`, removeOriginal, removePatched, removePatched);
    }
    scoped = replaceReviewed(
      scoped, relative, "temporary volume listener removal",
      'document.removeEventListener("click",',
      'this._unlistenGlobal(document, "click",',
      'this._unlistenGlobal(document, "click",'
    );
    return scoped;
  });

  // A reattached element needs a fresh source-request scope. Use the existing
  // reset method rather than leaving its initial AbortController aborted.
  if (modular) {
    const original = "        this._sourceAbort.abort();\n        // Drop any pending rounding re-applies";
    const patched = "        this.abortSourceRequests();\n        // Drop any pending rounding re-applies";
    after = replaceReviewed(after, relative, "reconnect source scope", original, patched, patched);
  } else {
    after = replaceReviewed(
      after, relative, "reconnect source scope",
      /this\._sourceAbort\.abort\(\);\n( +)for \(const ([\w$]+) of this\._roundingTimers\)/g,
      /this\.abortSourceRequests\(\);\n( +)for \(const ([\w$]+) of this\._roundingTimers\)/g,
      (_match, indent, variable) =>
        `this.abortSourceRequests();\n${indent}for (const ${variable} of this._roundingTimers)`
    );
  }
  stage(file, before, after);
}

// navigator.mediaSession retains action-handler closures after DOM removal.
// Track ownership per action so an old element cannot clear a replacement's
// handlers, and clear only the disconnecting element's own registrations.
for (const relative of cacheFiles) {
  const file = path.join(packageDir, relative);
  const before = readCurrent(file);
  let after = before;
  after = mapMoviElementClass(after, relative, (classText) =>
    replaceAllReviewed(
      classText, relative, "Media Session registration helpers",
      /([\w$]+)\.setActionHandler\(([\w$]+), ([\w$]+)\);/g,
      /this\._setMediaSessionAction\([\w$]+, [\w$]+, [\w$]+\);/g,
      (_match, mediaSession, action, handler) =>
        `this._setMediaSessionAction(${mediaSession}, ${action}, ${handler});`,
      2
    )
  );
  const teardownMarker = "_teardownMediaSession() {";
  if (occurrenceCount(after, teardownMarker) === 0) {
    const anchor = /^([ \t]*)setupMediaSession\(\) \{$/m.exec(after);
    if (!anchor || occurrenceCount(after, /^([ \t]*)setupMediaSession\(\) \{$/gm) !== 1) {
      throw new Error(`${relative}: expected one reviewed Media Session setup method`);
    }
    const indent = anchor[1];
    const body = `${indent}  `;
    const methods = [
      `${indent}_setMediaSessionAction(mediaSession, action, handler) {`,
      `${body}try {`,
      `${body}  mediaSession["setActionHandler"](action, handler);`,
      `${body}  const owners = mediaSession[Symbol.for("movi-player.media-session-actions")] ??= new Map();`,
      `${body}  if (handler) {`,
      `${body}    owners.set(action, this);`,
      `${body}    (this._mediaSessionActions ??= new Map()).set(action, handler);`,
      `${body}  } else {`,
      `${body}    if (owners.get(action) === this) owners.delete(action);`,
      `${body}    this._mediaSessionActions?.delete(action);`,
      `${body}  }`,
      `${body}} catch {`,
      `${body}  // Unsupported actions must not prevent the remaining registrations.`,
      `${body}}`,
      `${indent}}`,
      `${indent}_teardownMediaSession() {`,
      `${body}if (!("mediaSession" in navigator)) return;`,
      `${body}const mediaSession = navigator.mediaSession;`,
      `${body}const owners = mediaSession[Symbol.for("movi-player.media-session-actions")];`,
      `${body}for (const action of this._mediaSessionActions?.keys() ?? []) {`,
      `${body}  if (owners && owners.get(action) !== this) continue;`,
      `${body}  try {`,
      `${body}    mediaSession["setActionHandler"](action, null);`,
      `${body}    owners?.delete(action);`,
      `${body}  } catch {`,
      `${body}    // Keep the ownership record if the browser rejects removal.`,
      `${body}  }`,
      `${body}}`,
      `${body}const ownedByOther = owners && Array.from(owners.values()).some((owner) => owner !== this);`,
      `${body}if (!ownedByOther) {`,
      `${body}  mediaSession.playbackState = "none";`,
      `${body}  mediaSession.metadata = null;`,
      `${body}  try {`,
      `${body}    mediaSession.setPositionState?.();`,
      `${body}  } catch {`,
      `${body}    // Position state is optional and can reject transient values.`,
      `${body}  }`,
      `${body}}`,
      `${body}this._mediaSessionActions?.clear();`,
      `${body}this._mediaSessionReady = false;`,
      `${indent}}`,
      "",
    ].join("\n");
    after = after.replace(anchor[0], `${methods}${anchor[0]}`);
  } else if (occurrenceCount(after, teardownMarker) !== 1) {
    throw new Error(`${relative}: duplicate reviewed Media Session teardown`);
  }
  after = insertLifecycleCall(after, relative, "disconnectedCallback", "_teardownMediaSession");
  after = replaceReviewed(
    after, relative, "audio device listener ownership",
    'navigator.mediaDevices.addEventListener("devicechange", () => {',
    'navigator.mediaDevices.addEventListener("devicechange", this._audioOutputsHandler = () => {',
    'navigator.mediaDevices.addEventListener("devicechange", this._audioOutputsHandler = () => {'
  );
  const audioCleanupMarker = "this._audioOutputsHandler = null;";
  const audioCleanupCount = occurrenceCount(after, audioCleanupMarker);
  if (audioCleanupCount === 0) {
    const disconnected = /^([ \t]*)disconnectedCallback\(\) \{$/gm;
    const match = disconnected.exec(after);
    if (!match || occurrenceCount(after, disconnected) !== 1) {
      throw new Error(`${relative}: expected one reviewed audio device cleanup anchor`);
    }
    const indent = match[1];
    const body = `${indent}  `;
    const cleanup = [
      match[0],
      `${body}if (this._audioOutputsHandler && navigator.mediaDevices?.removeEventListener) {`,
      `${body}  navigator.mediaDevices.removeEventListener("devicechange", this._audioOutputsHandler);`,
      `${body}}`,
      `${body}${audioCleanupMarker}`,
      `${body}this._audioOutputsBound = false;`,
    ].join("\n");
    after = after.replace(match[0], cleanup);
  } else if (audioCleanupCount !== 1) {
    throw new Error(`${relative}: duplicate reviewed audio device cleanup`);
  }
  stage(file, before, after);
}

// NativeVideoWrapper.load() must not mistake a fatal media error for an
// autoplay-policy rejection. Otherwise its muted retry calls play() after the
// element has published the fatal error and destroyed the wrapper. Guard both
// that retry and the final companion-audio resume in every shipped bundle.
for (const relative of nativeWrapperFiles) {
  const file = path.join(packageDir, relative);
  const before = readCurrent(file);
  const after = mapClassMethod(before, relative, "NativeVideoWrapper", "load", (loadText) => {
    let scoped = replaceReviewed(
      loadText,
      relative,
      "native fatal-error autoplay guard",
      nativeCatchOriginal,
      nativeCatchPatched,
      (_match, catchEnd, indent) =>
        `${catchEnd}${indent}if (this._destroyed || this.video.error) {\n` +
        `${indent}  this._playIntent = false;\n${indent}  return;\n${indent}}\n${indent}`
    );
    scoped = replaceReviewed(
      scoped,
      relative,
      "native post-load resume guard",
      nativeResumeOriginal,
      nativeResumePatched,
      (match) => match.startsWith("if")
        ? match.replace(
            "if (this._playIntent)",
            "if (this._playIntent && !this._destroyed && !this.video.error)"
          )
        : "this._playIntent && !this._destroyed && !this.video.error && this.resumeAudio();"
    );
    return scoped;
  });
  stage(file, before, after);
}

for (const { relative, original, patched } of wrapperPatches) {
  const file = path.join(packageDir, relative);
  const before = readCurrent(file);
  if (before.split(patched).length - 1 === 1) {
    stage(file, before, before);
    continue;
  }
  const originalCount = before.split(original).length - 1;
  if (originalCount !== 1) {
    throw new Error(`${relative}: expected one reviewed React wrapper mount site`);
  }
  stage(file, before, before.replace(original, patched));
}

let changed = 0;
for (const { file, before, after } of updates) {
  if (after === before) continue;
  writeFileSync(file, after);
  changed += 1;
}
console.log(`movi-player buffer/lifecycle patch verified in ${updates.length} files (${changed} updated).`);
