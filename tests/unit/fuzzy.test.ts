/**
 * Unit tests for the conference-name fuzzy resolver.
 *
 * Pins four contracts:
 *   1. Common abbreviations / casing variants resolve to the canonical
 *      `short_name` (`usenix sec` → `USENIX Security`).
 *   2. The matcher is strict: typos, single letters and the acronyms of
 *      venues outside the catalog do NOT silently route an agent's query to
 *      the wrong conference.
 *   3. When multiple candidates tie at the most-specific match level, we
 *      flag `ambiguous` and surface the candidate list (e.g. `usenix`
 *      against a corpus that contains both `USENIX Security` and
 *      `USENIX Privacy`).
 *   4. Unmatched inputs return `kind: "none"` so the caller can pass the
 *      raw input through and let the API surface its own error.
 */
import { describe, expect, it } from "vitest";

import {
  resolveConferenceShortName,
  type ConferenceCandidate,
} from "../../src/tools/_fuzzy.js";

const CONFERENCES: ConferenceCandidate[] = [
  {
    short_name: "ICML",
    full_name: "International Conference on Machine Learning",
  },
  {
    short_name: "ICLR",
    full_name: "International Conference on Learning Representations",
  },
  { short_name: "NeurIPS", full_name: "Neural Information Processing Systems" },
  {
    short_name: "ACL",
    full_name:
      "Annual Meeting of the Association for Computational Linguistics",
  },
  {
    short_name: "CVPR",
    full_name: "IEEE/CVF Conference on Computer Vision and Pattern Recognition",
  },
  {
    short_name: "NDSS",
    full_name: "Network and Distributed System Security Symposium",
  },
  {
    short_name: "CCS",
    full_name: "ACM Conference on Computer and Communications Security",
  },
  { short_name: "S&P", full_name: "IEEE Symposium on Security and Privacy" },
  { short_name: "USENIX Security", full_name: "USENIX Security Symposium" },
];

describe("resolveConferenceShortName: exact + abbreviated matches", () => {
  it("returns the exact short_name unchanged", () => {
    expect(resolveConferenceShortName("CVPR", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "CVPR",
    });
    expect(resolveConferenceShortName("USENIX Security", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "USENIX Security",
    });
  });

  it("is case-insensitive on short_name", () => {
    expect(resolveConferenceShortName("cvpr", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "CVPR",
    });
    expect(resolveConferenceShortName("Cvpr", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "CVPR",
    });
    expect(resolveConferenceShortName("neurips", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "NeurIPS",
    });
  });

  it("matches abbreviated tokens via prefix (USENIX SEC → USENIX Security)", () => {
    expect(resolveConferenceShortName("USENIX SEC", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "USENIX Security",
    });
    expect(resolveConferenceShortName("usenix sec", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "USENIX Security",
    });
  });

  it("strips punctuation in both directions (S&P, sp, S P)", () => {
    expect(resolveConferenceShortName("S&P", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "S&P",
    });
    expect(resolveConferenceShortName("s&p", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "S&P",
    });
    expect(resolveConferenceShortName("S P", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "S&P",
    });
  });

  it("widens to full_name when no short_name match (machine learning → ICML)", () => {
    expect(resolveConferenceShortName("machine learning", CONFERENCES)).toEqual(
      {
        kind: "match",
        short_name: "ICML",
      },
    );
  });

  it("token order is irrelevant", () => {
    expect(resolveConferenceShortName("Security USENIX", CONFERENCES)).toEqual({
      kind: "match",
      short_name: "USENIX Security",
    });
  });

  it("a single letter matches nothing, though S&P tokenises to 's' and 'p'", () => {
    expect(resolveConferenceShortName("S", CONFERENCES)).toEqual({
      kind: "none",
    });
    expect(resolveConferenceShortName("p", CONFERENCES)).toEqual({
      kind: "none",
    });
  });

  it("still resolves a two-letter name and one-letter tokens beside others", () => {
    const corpus: ConferenceCandidate[] = [
      ...CONFERENCES,
      {
        short_name: "ACM MM",
        full_name: "ACM International Conference on Multimedia",
      },
    ];

    expect(resolveConferenceShortName("MM", corpus)).toEqual({
      kind: "match",
      short_name: "ACM MM",
    });
    expect(resolveConferenceShortName("IEEE S&P", corpus)).toEqual({
      kind: "match",
      short_name: "S&P",
    });
  });
});

describe("resolveConferenceShortName: ambiguity", () => {
  it("flags ambiguity when two short names share the input word", () => {
    // The case the user raised: `usenix` alone is consistent with USENIX
    // Security and USENIX Privacy; guessing routes the query to the wrong one.
    const corpus: ConferenceCandidate[] = [
      ...CONFERENCES,
      { short_name: "USENIX Privacy", full_name: "USENIX Privacy Conference" },
    ];

    const result = resolveConferenceShortName("usenix", corpus);
    expect(result.kind).toBe("ambiguous");

    if (result.kind === "ambiguous") {
      // Both must be reported. Order doesn't matter; agents render this
      // back to the user / chooses one.
      expect(result.candidates.sort()).toEqual([
        "USENIX Privacy",
        "USENIX Security",
      ]);
    }
  });

  it("ambiguity scope is limited to equally-specific candidates", () => {
    // The two 2-token short_names tie at the most-specific level; a 3-token
    // candidate is strictly less specific, so it does not change the ambiguity.
    const corpus: ConferenceCandidate[] = [
      { short_name: "USENIX Security", full_name: "USENIX Security Symposium" },
      { short_name: "USENIX Privacy", full_name: "USENIX Privacy Conference" },
      {
        short_name: "USENIX ATC HotOS",
        full_name: "USENIX Annual Technical Conference HotOS",
      },
    ];

    const result = resolveConferenceShortName("usenix", corpus);
    expect(result.kind).toBe("ambiguous");

    if (result.kind === "ambiguous") {
      expect(result.candidates.sort()).toEqual([
        "USENIX Privacy",
        "USENIX Security",
      ]);
    }
  });

  it("more specific input (USENIX SEC) disambiguates the same corpus", () => {
    const corpus: ConferenceCandidate[] = [
      ...CONFERENCES,
      { short_name: "USENIX Privacy", full_name: "USENIX Privacy Conference" },
    ];

    expect(resolveConferenceShortName("USENIX SEC", corpus)).toEqual({
      kind: "match",
      short_name: "USENIX Security",
    });
    expect(resolveConferenceShortName("usenix priv", corpus)).toEqual({
      kind: "match",
      short_name: "USENIX Privacy",
    });
  });
});

describe("resolveConferenceShortName: non-matches", () => {
  it("returns kind:none for arbitrary typos", () => {
    expect(resolveConferenceShortName("usnix sec", CONFERENCES)).toEqual({
      kind: "none",
    });
  });

  it("returns kind:none when nothing matches", () => {
    expect(resolveConferenceShortName("OOPSLA", CONFERENCES)).toEqual({
      kind: "none",
    });
    expect(resolveConferenceShortName("totally-fake", CONFERENCES)).toEqual({
      kind: "none",
    });
  });

  // Live catalog rows. Prefix matching routed each venue below, none of them
  // listed, to one of these (2026-12-21: `DIS` read as SODA or NDSS).
  const LISTED: ConferenceCandidate[] = [
    {
      short_name: "SODA",
      full_name: "ACM-SIAM Symposium on Discrete Algorithms",
    },
    {
      short_name: "NDSS",
      full_name: "Network and Distributed System Security Symposium",
    },
    {
      short_name: "ICSE",
      full_name: "International Conference on Software Engineering",
    },
    {
      short_name: "ICCV",
      full_name: "IEEE/CVF International Conference on Computer Vision",
    },
    {
      short_name: "CCS",
      full_name: "ACM Conference on Computer and Communications Security",
    },
    {
      short_name: "HPCA",
      full_name:
        "IEEE International Symposium on High-Performance Computer Architecture",
    },
    {
      short_name: "ICLR",
      full_name: "International Conference on Learning Representations",
    },
    { short_name: "RTSS", full_name: "IEEE Real-Time Systems Symposium" },
  ];

  it.each([
    "DIS",
    "ACM DIS",
    "DISC",
    "ICS",
    "ICC",
    "IEEE ICC",
    "CC",
    "HPC",
    "RE",
  ])("a venue outside the catalog (%s) matches nothing", (name) => {
    expect(resolveConferenceShortName(name, LISTED)).toEqual({
      kind: "none",
    });
  });

  it("never matches a lone word against full names", () => {
    const corpus: ConferenceCandidate[] = [
      ...LISTED,
      {
        short_name: "FOCS",
        full_name: "IEEE Annual Symposium on Foundations of Computer Science",
      },
      {
        short_name: "LICS",
        full_name: "ACM/IEEE Symposium on Logic in Computer Science",
      },
      {
        short_name: "KDD",
        full_name:
          "ACM SIGKDD Conference on Knowledge Discovery and Data Mining",
      },
    ];

    for (const word of ["Science", "Distributed", "SIGKDD"]) {
      expect(resolveConferenceShortName(word, corpus)).toEqual({
        kind: "none",
      });
    }

    expect(resolveConferenceShortName("ACM SIGKDD", corpus)).toEqual({
      kind: "match",
      short_name: "KDD",
    });
  });

  it("still resolves a listed venue named with its publisher", () => {
    expect(resolveConferenceShortName("ACM CCS", LISTED)).toEqual({
      kind: "match",
      short_name: "CCS",
    });
    expect(resolveConferenceShortName("IEEE ICCV", LISTED)).toEqual({
      kind: "match",
      short_name: "ICCV",
    });
  });

  it("handles empty / whitespace input", () => {
    expect(resolveConferenceShortName("", CONFERENCES)).toEqual({
      kind: "none",
    });
    expect(resolveConferenceShortName("   ", CONFERENCES)).toEqual({
      kind: "none",
    });
  });

  it("handles candidates with null full_name", () => {
    const candidates: ConferenceCandidate[] = [
      { short_name: "FOO", full_name: null },
      { short_name: "BAR" },
    ];

    expect(resolveConferenceShortName("foo", candidates)).toEqual({
      kind: "match",
      short_name: "FOO",
    });
    expect(resolveConferenceShortName("BAR", candidates)).toEqual({
      kind: "match",
      short_name: "BAR",
    });
  });
});

describe("resolveConferenceShortName: full_name exact match", () => {
  it("returns the short_name on an exact, case-insensitive full_name hit", () => {
    // Stage 2: the input matches a full_name verbatim (not a short_name).
    expect(
      resolveConferenceShortName(
        "neural information processing systems",
        CONFERENCES,
      ),
    ).toEqual({ kind: "match", short_name: "NeurIPS" });
  });

  it("flags ambiguity when two candidates share an identical full_name", () => {
    // Stage 2 with a duplicate full_name → `fullExact.length > 1`.
    const corpus: ConferenceCandidate[] = [
      { short_name: "AAA", full_name: "Shared Long Name" },
      { short_name: "BBB", full_name: "Shared Long Name" },
    ];

    const result = resolveConferenceShortName("shared long name", corpus);
    expect(result.kind).toBe("ambiguous");

    if (result.kind === "ambiguous") {
      expect(result.candidates.sort()).toEqual(["AAA", "BBB"]);
    }
  });
});

describe("resolveConferenceShortName: degenerate candidates", () => {
  it("skips a candidate whose short_name tokenises to nothing in stage 3a", () => {
    // The input misses stages 1 and 2, so it reaches the prefix stage, where
    // a pure-punctuation short_name has zero target tokens and is skipped.
    const corpus: ConferenceCandidate[] = [
      { short_name: "!!!", full_name: "@@@" },
      { short_name: "USENIX Security", full_name: "USENIX Security Symposium" },
    ];

    expect(resolveConferenceShortName("usenix sec", corpus)).toEqual({
      kind: "match",
      short_name: "USENIX Security",
    });
  });

  it("widens to stage 3b and tolerates a null full_name in the combined selector", () => {
    // `learning representations` matches no short_name token, so stage 3b
    // builds `${short_name} ${full_name ?? ""}`, never the word "null".
    const corpus: ConferenceCandidate[] = [
      { short_name: "ZZZ", full_name: null },
      {
        short_name: "ICLR",
        full_name: "International Conference on Learning Representations",
      },
    ];

    expect(
      resolveConferenceShortName("learning representations", corpus),
    ).toEqual({ kind: "match", short_name: "ICLR" });
    expect(resolveConferenceShortName("zzz null", corpus)).toEqual({
      kind: "none",
    });
  });

  it("picks the most-specific candidate when a later match is smaller", () => {
    // `linguistics` is a token of a 3-token and a 2-token short_name; the
    // smaller target wins, which forces the `m.targetSize < minSize` update.
    const corpus: ConferenceCandidate[] = [
      { short_name: "Computational Linguistics Workshop", full_name: "x" },
      { short_name: "Linguistics Workshop", full_name: "y" },
    ];

    expect(resolveConferenceShortName("linguistics", corpus)).toEqual({
      kind: "match",
      short_name: "Linguistics Workshop",
    });
  });
});
