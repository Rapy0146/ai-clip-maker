import { describe, expect, it } from "vitest";
import { formatTime, parseTime, parseTimingList } from "../time";
import { cropRect } from "../crop";

describe("parseTime", () => {
  it("parses common formats", () => {
    expect(parseTime("00:12:35")).toBe(755);
    expect(parseTime("12:35")).toBe(755);
    expect(parseTime("1:02:03,5")).toBe(3723.5);
    expect(parseTime("90")).toBe(90);
    expect(parseTime("12:75")).toBeNull();
    expect(parseTime("abc")).toBeNull();
  });
  it("formats back", () => {
    expect(formatTime(755, 1)).toBe("12:35.0");
    expect(formatTime(3723.5, 1)).toBe("1:02:03.5");
  });
});

describe("parseTimingList", () => {
  it("accepts the user's example with different dashes", () => {
    const r = parseTimingList("00:12:35 — 00:13:42\n00:25:10 – 00:26:05\n00:48:20-00:49:30 Финал\n\n", 3600);
    expect(r.errors).toEqual([]);
    expect(r.segments).toEqual([
      { start: 755, end: 822 },
      { start: 1510, end: 1565 },
      { start: 2900, end: 2970 },
    ]);
  });
  it("reports bad lines", () => {
    const r = parseTimingList("10:00 — 09:00\nпросто текст\n70:00 - 71:00", 3600);
    expect(r.segments).toEqual([]);
    expect(r.errors.map((e) => e.line)).toEqual([1, 2, 3]);
  });
  it("clamps end to video length", () => {
    expect(parseTimingList("0:50 - 1:30", 60).segments).toEqual([{ start: 50, end: 60 }]);
  });
});

describe("cropRect matches Rust crop_rect", () => {
  // Same cases as src-tauri/src/export.rs tests.
  it("center", () => expect(cropRect(1920, 1080, 1080, 1920, { mode: "center", x: 0.5, y: 0.5, zoom: 1 })).toEqual({ w: 608, h: 1080, x: 656, y: 0 }));
  it("edges", () => {
    expect(cropRect(1920, 1080, 1080, 1920, { mode: "manual", x: 0, y: 0.5, zoom: 1 }).x).toBe(0);
    expect(cropRect(1920, 1080, 1080, 1920, { mode: "manual", x: 1, y: 0.5, zoom: 1 }).x).toBe(1312);
  });
  it("zoom", () => {
    const r = cropRect(1920, 1080, 1080, 1920, { mode: "manual", x: 0.5, y: 0.5, zoom: 2 });
    expect([r.w, r.h]).toEqual([304, 540]);
  });
  it("vertical source", () => expect(cropRect(1080, 1920, 1080, 1920, { mode: "center", x: 0.5, y: 0.5, zoom: 1 })).toEqual({ w: 1080, h: 1920, x: 0, y: 0 }));
});

import { cleanTitle } from "../importer";
describe("cleanTitle", () => {
  it("strips the video id from downloaded names", () => {
    expect(cleanTitle("Big Buck Bunny 4K [40108642].webm", "youtube")).toBe("Big Buck Bunny 4K");
    expect(cleanTitle("Мой ролик [draft].mp4", "file")).toBe("Мой ролик [draft]");
  });
});
