import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractVideoPathsFromText } from "./path-extract.js";

describe("extractVideoPathsFromText", () => {
  it("extracts Markdown links including file:/// URIs and strips fragments", () => {
    const text = [
      "See [demo](episodes/ep01/preview.mp4#t=10) and",
      "[win](file:///C:/Users/alice/my%20videos/clip.MOV?foo=1).",
      "Also [posix](file:///tmp/out.webm).",
      "Ignore [remote](https://example.com/video.mp4) and [app](paseo://h/1/a.mp4).",
    ].join(" ");

    const paths = extractVideoPathsFromText(text);
    assert.deepEqual(paths, [
      "episodes/ep01/preview.mp4",
      "C:/Users/alice/my videos/clip.MOV",
      "/tmp/out.webm",
    ]);
  });

  it("extracts backticked and quoted Windows paths with spaces", () => {
    const text = [
      "Saved to `C:\\Projects\\My App\\demo output.mp4`.",
      'Backup at "D:\\Videos\\cut 01.mkv".',
      "Another one: 'episodes/ep02/final.m4v'.",
    ].join("\n");

    const paths = extractVideoPathsFromText(text);
    assert.deepEqual(paths, [
      "C:\\Projects\\My App\\demo output.mp4",
      "D:\\Videos\\cut 01.mkv",
      "episodes/ep02/final.m4v",
    ]);
  });

  it("extracts bare paths and deduplicates case-insensitively", () => {
    const text =
      "Rendered renders/out.mp4, see also renders/OUT.mp4 and C:/temp/clip.mp4! Not https://cdn.test/a.mp4.";
    const paths = extractVideoPathsFromText(text);
    assert.deepEqual(paths, ["renders/out.mp4", "C:/temp/clip.mp4"]);
  });

  it("rejects bare extensions and data/blob URLs", () => {
    const text = "Formats: .mp4, foo/.webm, data:video/mp4;base64,abc, blob:https://x/y.mp4";
    assert.deepEqual(extractVideoPathsFromText(text), []);
  });
});
