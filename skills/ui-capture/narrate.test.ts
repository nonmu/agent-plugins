import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cameraKeyframes,
  Clock,
  easeExpr,
  Failure,
  hdSize,
  keyGroups,
  keyLabel,
  recordViewport,
  sceneCaption,
  timelineKey,
  validateScript,
} from "./narrate.ts";

const script = (over: object = {}) => validateScript({
  url: "https://example.com",
  viewport: [1280, 720],
  scenes: [{ do: [["click", "#a"]] }],
  ...over,
});

describe("validateScript", () => {
  it("fills in missing display defaults", () => {
    assert.deepEqual(script({ show: { voice: true } }).show, {
      pointer: true, keys: true, zoom: true, captions: false, voice: true,
    });
  });

  it("converts action arguments to strings", () => {
    assert.deepEqual(script({ scenes: [{ do: [["wait", 1000]] }] }).scenes[0].do, [["wait", "1000"]]);
  });

  it("requires one device or viewport", () => {
    assert.throws(() => script({ device: "iPhone 15" }), /exactly one/);
    assert.throws(() => validateScript({ url: "about:blank", scenes: [{ do: [] }] }), /exactly one/);
  });

  it("rejects unknown display options", () => {
    assert.throws(() => script({ show: { cursor: true } }), /cursor/);
  });

  it("checks zoom arity", () => {
    assert.throws(() => script({ scenes: [{ do: [["zoom"]] }] }), /zoom needs/);
  });

  it("rejects modifier shortcuts but accepts the plus key", () => {
    assert.throws(() => script({ scenes: [{ do: [["press", "Meta+k"]] }] }), Failure);
    assert.doesNotThrow(() => script({ scenes: [{ do: [["press", "+"]] }] }));
  });

  it("requires a title string", () => {
    assert.throws(() => script({ title: { label: "PR #1" } }), /title.title is required/);
    assert.equal(script({ title: { title: "見出し" } }).title?.title, "見出し");
  });

  it("rejects removed summary and focus fields", () => {
    assert.throws(() => script({ summary: {} }), /summary/);
    assert.throws(() => script({ scenes: [{ focus: "#a", do: [] }] }), /focus/);
  });
});

describe("sceneCaption", () => {
  it("defaults to speech unless captions are explicitly empty", () => {
    assert.equal(sceneCaption({ say: "読み上げ", do: [] }), "読み上げ");
    assert.equal(sceneCaption({ say: "読み上げ", caption: "字幕", do: [] }), "字幕");
    assert.equal(sceneCaption({ say: "読み上げ", caption: "", do: [] }), "");
  });
});

describe("recordViewport", () => {
  it("uses at least 2x DPR when zooming", () => {
    assert.deepEqual(recordViewport(script({ scenes: [{ do: [["zoom", "#a"]] }] })), [1280, 720, 2]);
    assert.deepEqual(recordViewport(script({ viewport: [1280, 720, 3], scenes: [{ do: [["zoom", "#a"]] }] })), [1280, 720, 3]);
  });

  it("preserves DPR without zoom", () => {
    assert.deepEqual(recordViewport(script()), [1280, 720, 1]);
  });

  it("leaves mobile DPR to the device", () => {
    assert.equal(recordViewport(validateScript({ url: "about:blank", device: "iPhone 15", scenes: [{ do: [] }] })), null);
  });
});

describe("timelineKey", () => {
  it("serializes missing device and viewport settings as null", () => {
    const key = timelineKey(script());
    assert.equal(key.device, null);
    assert.deepEqual(JSON.parse(JSON.stringify(key)), key);
  });
});

describe("keyLabel", () => {
  it("labels special keys without showing typed characters", () => {
    assert.equal(keyLabel("Enter"), "⏎");
    assert.equal(keyLabel("a"), null);
    assert.equal(keyLabel("F5"), "F5");
  });
});

describe("hdSize", () => {
  it("fits both orientations into even HD dimensions", () => {
    assert.deepEqual(hdSize(2560, 1440), [1920, 1080]);
    assert.deepEqual(hdSize(1179, 2556), [884, 1920]);
  });

  it("avoids upscaling", () => {
    assert.deepEqual(hdSize(1281, 721), [1280, 720]);
  });
});

const timeline = { scenes: [{ start: 1, do: [] }, { start: 3, do: [] }], video: { width: 2560, height: 1440, duration: 5 } };

describe("Clock", () => {
  it("preserves timing without narration", () => {
    const clock = new Clock(timeline, [null, null]);
    assert.equal(clock.total, 5);
    assert.equal(clock.at(2), 2);
    assert.deepEqual(clock.scene(0), [1, 3]);
  });

  it("extends only scenes whose narration needs extra time", () => {
    const clock = new Clock(timeline, [{ path: "v.wav", duration: 2.7 }, null]);
    assert.deepEqual(clock.scene(0), [1, 4]);
    assert.equal(clock.at(3), 4);
    assert.equal(clock.total, 6);
  });
});

describe("keyGroups", () => {
  it("groups at most six consecutive key presses", () => {
    const clock = new Clock(timeline, [null, null]);
    const presses = ["a", "b", "c", "d", "e", "f", "g"].map((label, i) => ({ t: 1 + i * 0.1, label }));
    assert.deepEqual(keyGroups(presses, clock).slice(-1), ["b c d e f g"]);
  });

  it("starts a new group after a pause", () => {
    const clock = new Clock(timeline, [null, null]);
    assert.deepEqual(keyGroups([{ t: 1, label: "⏎" }, { t: 4, label: "⇥" }], clock), ["⏎", "⇥"]);
  });
});

describe("cameraKeyframes", () => {
  const clock = new Clock(timeline, [null, null]);

  it("centers the target and preserves padding", () => {
    const keys = cameraKeyframes({ ...timeline, zooms: [{ t: 1, rect: [100, 100, 200, 100], vw: 1280 }] }, clock, 2);
    assert.deepEqual(keys[2], [1.8, 2, 400, 300]);
  });

  it("skips zoom below the minimum magnification", () => {
    const keys = cameraKeyframes({ ...timeline, zooms: [{ t: 1, rect: [0, 0, 1200, 600], vw: 1280 }] }, clock, 2);
    assert.deepEqual(keys[2].slice(1), [1, 1280, 720]);
  });
});

describe("easeExpr", () => {
  it("skips constant intervals and holds the last value", () => {
    const expr = easeExpr([[0, 1, 0, 0], [0, 1, 0, 0], [1, 2, 0, 0]], 1);
    assert.equal(
      expr,
      "lt(it,0.000)*1.00+gte(it,0.000)*lt(it,1.000)*(1.00+1.00*((it-0.000)/1.000)*((it-0.000)/1.000)*(3-2*((it-0.000)/1.000)))+gte(it,1.000)*2.00",
    );
  });
});
