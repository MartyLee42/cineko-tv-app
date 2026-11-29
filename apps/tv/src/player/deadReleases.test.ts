import { afterEach, describe, expect, it } from "vitest";
import type { Release } from "@martytv/contracts";
import { nextRelease, rankForTv } from "./codecs";
import { DEAD_RELEASE_MS, deadReleases } from "./deadReleases";

const rel = (id: string, score: number) => ({ id, score, video_codec: "h264", audio_codecs: ["aac"], warnings: [], size_bytes: 2e9, is_season_pack: false }) as unknown as Release;

describe("releases whose torrent just gave nothing (no peers / no metadata)", () => {
  afterEach(() => deadReleases.clear());

  it("rank below every live release but stay listed", () => {
    const items = [rel("dead", 0.9), rel("live", 0.3)];
    deadReleases.mark("dead", 1_000);
    const ranked = rankForTv(items, { dead: deadReleases.ids(2_000) });
    expect(ranked.map((r) => r.id)).toEqual(["live", "dead"]);
  });

  it("the next Play (a list fetched before the failure) skips the dead copy", () => {
    const items = [rel("dead", 0.9), rel("live", 0.3)];
    deadReleases.mark("dead", 1_000);
    expect(nextRelease(items, [], [], undefined, { dead: deadReleases.ids(2_000) })?.id).toBe("live");
  });

  it("is forgotten after DEAD_RELEASE_MS (seeders come back)", () => {
    deadReleases.mark("dead", 0);
    expect(deadReleases.ids(DEAD_RELEASE_MS - 1).has("dead")).toBe(true);
    expect(deadReleases.ids(DEAD_RELEASE_MS).has("dead")).toBe(false);
  });

  it("without marks the server order is kept", () => {
    const items = [rel("a", 0.9), rel("b", 0.3)];
    expect(rankForTv(items, { dead: deadReleases.ids() }).map((r) => r.id)).toEqual(["a", "b"]);
  });
});

describe("deadReleases.version / subscribe", () => {
  it("a mark notifies subscribers and bumps the version", () => {
    let calls = 0;
    const off = deadReleases.subscribe(() => calls++);
    const v = deadReleases.version();
    deadReleases.mark("x");
    expect(deadReleases.version()).toBe(v + 1);
    expect(calls).toBe(1);
    off();
    deadReleases.mark("y");
    expect(calls).toBe(1);
    deadReleases.clear();
  });
});
