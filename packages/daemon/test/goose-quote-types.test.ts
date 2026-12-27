import { describe, it, expect } from "vitest";
import {
  parseQuoteResult,
  QuoteUnsupportedError,
  isValidQuotePick,
  isValidQuoteMetadata,
  type QuoteResult,
} from "../src/goose/quote-types.js";

describe("QuoteUnsupportedError", () => {
  it("defaults to expected message and name", () => {
    const err = new QuoteUnsupportedError();
    expect(err.name).toBe("QuoteUnsupportedError");
    expect(err.message).toBe("honkd does not support _honk/quote");
  });

  it("preserves custom message", () => {
    const err = new QuoteUnsupportedError("custom error");
    expect(err.message).toBe("custom error");
  });
});

describe("parseQuoteResult", () => {
  const validResult: QuoteResult = {
    summary: "# honk: trimmed by claude-opus-5-5, kept 12 of 80 lines",
    replies: [
      {
        header: "# 11-24 13:05 (wake: mail) · ask",
        passages: [["line 1", "", "line 2"], ["line 3"]],
        inProgress: false,
      },
    ],
    notices: ["fell back to last 3"],
    warnings: ["trim failed on 1 passage"],
    empty: null,
    model: "claude-opus-5-5",
  };

  it("parses a valid QuoteResult", () => {
    const parsed = parseQuoteResult(validResult);
    expect(parsed).toEqual(validResult);
  });

  it("normalizes optional/nullable fields when null or omitted", () => {
    const minimal = {
      replies: [
        {
          header: "reply 1",
          passages: [],
          inProgress: true,
        },
      ],
    };
    const parsed = parseQuoteResult(minimal);
    expect(parsed).toEqual({
      summary: null,
      replies: [
        {
          header: "reply 1",
          passages: [],
          inProgress: true,
        },
      ],
      notices: [],
      warnings: [],
      empty: null,
      model: null,
    });
  });

  it("accepts all valid empty reasons", () => {
    const reasons = [
      "no_replies",
      "never_spoke",
      "nothing_since",
      "one_prompt",
      "nothing_kept",
    ] as const;

    for (const empty of reasons) {
      const parsed = parseQuoteResult({ replies: [], empty });
      expect(parsed.empty).toBe(empty);
    }
  });

  it("throws on non-object or null input", () => {
    expect(() => parseQuoteResult(null)).toThrow(/malformed _honk\/quote result/);
    expect(() => parseQuoteResult(undefined)).toThrow(/malformed _honk\/quote result/);
    expect(() => parseQuoteResult("string")).toThrow(/malformed _honk\/quote result/);
    expect(() => parseQuoteResult(123)).toThrow(/malformed _honk\/quote result/);
  });

  it("throws on missing or non-array replies", () => {
    expect(() => parseQuoteResult({})).toThrow(/malformed _honk\/quote result/);
    expect(() => parseQuoteResult({ replies: "not-an-array" })).toThrow(/malformed _honk\/quote result/);
  });

  it("throws on invalid reply header or inProgress", () => {
    expect(() =>
      parseQuoteResult({
        replies: [{ passages: [], inProgress: false }],
      }),
    ).toThrow(/malformed _honk\/quote result/);

    expect(() =>
      parseQuoteResult({
        replies: [{ header: 123, passages: [], inProgress: false }],
      }),
    ).toThrow(/malformed _honk\/quote result/);

    expect(() =>
      parseQuoteResult({
        replies: [{ header: "h", passages: [], inProgress: "yes" }],
      }),
    ).toThrow(/malformed _honk\/quote result/);
  });

  it("throws on non-array passages or passage containing non-string", () => {
    expect(() =>
      parseQuoteResult({
        replies: [{ header: "h", inProgress: false }],
      }),
    ).toThrow(/malformed _honk\/quote result/);

    expect(() =>
      parseQuoteResult({
        replies: [{ header: "h", passages: ["not an array of arrays"], inProgress: false }],
      }),
    ).toThrow(/malformed _honk\/quote result/);

    expect(() =>
      parseQuoteResult({
        replies: [{ header: "h", passages: [[123]], inProgress: false }],
      }),
    ).toThrow(/malformed _honk\/quote result/);

    expect(() =>
      parseQuoteResult({
        replies: [{ header: "h", passages: [[null]], inProgress: false }],
      }),
    ).toThrow(/malformed _honk\/quote result/);
  });

  it("throws on invalid empty reason", () => {
    expect(() =>
      parseQuoteResult({
        replies: [],
        empty: "invalid_reason",
      }),
    ).toThrow(/malformed _honk\/quote result/);
  });

  it("throws on invalid summary or model", () => {
    expect(() =>
      parseQuoteResult({
        replies: [],
        summary: 123,
      }),
    ).toThrow(/malformed _honk\/quote result/);

    expect(() =>
      parseQuoteResult({
        replies: [],
        model: {},
      }),
    ).toThrow(/malformed _honk\/quote result/);
  });

  it("throws on invalid notices or warnings", () => {
    expect(() =>
      parseQuoteResult({
        replies: [],
        notices: "not-an-array",
      }),
    ).toThrow(/malformed _honk\/quote result/);

    expect(() =>
      parseQuoteResult({
        replies: [],
        notices: [123],
      }),
    ).toThrow(/malformed _honk\/quote result/);

    expect(() =>
      parseQuoteResult({
        replies: [],
        warnings: [null],
      }),
    ).toThrow(/malformed _honk\/quote result/);
  });
});

describe("isValidQuotePick and isValidQuoteMetadata", () => {
  it("validates quote picks", () => {
    expect(isValidQuotePick({ kind: "since" })).toBe(true);
    expect(isValidQuotePick({ kind: "prev" })).toBe(true);
    expect(isValidQuotePick({ kind: "last", n: 3 })).toBe(true);
    expect(isValidQuotePick({ kind: "last", n: 0 })).toBe(false);
    expect(isValidQuotePick({ kind: "last", n: -1 })).toBe(false);
    expect(isValidQuotePick({ kind: "last", n: 1.5 })).toBe(false);
    expect(isValidQuotePick({ kind: "unknown" })).toBe(false);
    expect(isValidQuotePick(null)).toBe(false);
    expect(isValidQuotePick("since")).toBe(false);
  });

  it("validates quote metadata", () => {
    expect(isValidQuoteMetadata({ pick: { kind: "since" }, full: false })).toBe(true);
    expect(isValidQuoteMetadata({ pick: { kind: "prev" }, full: true })).toBe(true);
    expect(isValidQuoteMetadata({ pick: { kind: "last", n: 5 }, full: false })).toBe(true);
    expect(
      isValidQuoteMetadata({ pick: { kind: "since" }, full: false, notes: "approve PR 264" }),
    ).toBe(true);
    expect(isValidQuoteMetadata({ pick: { kind: "since" }, full: false, notes: 123 })).toBe(false);
    expect(isValidQuoteMetadata({ pick: { kind: "since" } })).toBe(false);
    expect(isValidQuoteMetadata({ pick: "since", full: false })).toBe(false);
    expect(isValidQuoteMetadata(null)).toBe(false);
    expect(isValidQuoteMetadata({})).toBe(false);
  });

  it("parses replies[].prefills and unmatchedNotes in parseQuoteResult", () => {
    const parsed = parseQuoteResult({
      summary: "# trimmed",
      replies: [
        {
          header: "# 11-28 08:00 · ask",
          passages: [["line 1"], ["line 2"]],
          prefills: ["yes, approve", null],
          inProgress: false,
        },
      ],
      notices: [],
      warnings: [],
      empty: null,
      model: "claude-opus-5-5",
      unmatchedNotes: ["also check CI"],
    });
    expect(parsed.replies[0]!.prefills).toEqual(["yes, approve", null]);
    expect(parsed.unmatchedNotes).toEqual(["also check CI"]);

    // Empty unmatchedNotes is omitted
    const emptyUnmatched = parseQuoteResult({
      summary: null,
      replies: [],
      notices: [],
      warnings: [],
      empty: "nothing_since",
      model: null,
      unmatchedNotes: [],
    });
    expect(emptyUnmatched.unmatchedNotes).toBeUndefined();

    // Mismatched prefills length throws
    expect(() =>
      parseQuoteResult({
        summary: null,
        replies: [
          {
            header: "# H",
            passages: [["a"], ["b"]],
            prefills: ["only one"],
            inProgress: false,
          },
        ],
        notices: [],
        warnings: [],
        empty: null,
        model: null,
      }),
    ).toThrow(/prefills/);

    // Invalid unmatchedNotes throws
    expect(() =>
      parseQuoteResult({
        summary: null,
        replies: [],
        notices: [],
        warnings: [],
        empty: null,
        model: null,
        unmatchedNotes: [42],
      }),
    ).toThrow(/unmatchedNotes/);
  });

  it("parses optional skippedSinceLastPrompt and rejects invalid values", () => {
    const withPositive = parseQuoteResult({
      summary: "# trimmed",
      replies: [],
      notices: [],
      warnings: [],
      empty: null,
      model: "m",
      skippedSinceLastPrompt: 8,
    });
    expect(withPositive.skippedSinceLastPrompt).toBe(8);

    const withZero = parseQuoteResult({
      summary: null,
      replies: [],
      notices: [],
      warnings: [],
      empty: null,
      model: null,
      skippedSinceLastPrompt: 0,
    });
    expect(withZero.skippedSinceLastPrompt).toBe(0);

    const withNull = parseQuoteResult({
      summary: null,
      replies: [],
      notices: [],
      warnings: [],
      empty: null,
      model: null,
      skippedSinceLastPrompt: null,
    });
    expect(withNull.skippedSinceLastPrompt).toBeUndefined();

    const omitted = parseQuoteResult({
      summary: null,
      replies: [],
      notices: [],
      warnings: [],
      empty: null,
      model: null,
    });
    expect(omitted.skippedSinceLastPrompt).toBeUndefined();

    for (const bad of [-1, 1.5, "8", Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(() =>
        parseQuoteResult({
          summary: null,
          replies: [],
          notices: [],
          warnings: [],
          empty: null,
          model: null,
          skippedSinceLastPrompt: bad,
        }),
      ).toThrow(/skippedSinceLastPrompt/);
    }
  });

  it("parses optional lastReplyId and rejects malformed values", () => {
    const withId = parseQuoteResult({
      summary: null,
      replies: [],
      notices: [],
      warnings: [],
      empty: null,
      model: null,
      lastReplyId: "msg_abc123",
    });
    expect(withId.lastReplyId).toBe("msg_abc123");

    const withNull = parseQuoteResult({
      summary: null,
      replies: [],
      notices: [],
      warnings: [],
      empty: null,
      model: null,
      lastReplyId: null,
    });
    expect(withNull.lastReplyId).toBeUndefined();

    for (const bad of ["", 123, {}, []]) {
      expect(() =>
        parseQuoteResult({
          summary: null,
          replies: [],
          notices: [],
          warnings: [],
          empty: null,
          model: null,
          lastReplyId: bad,
        }),
      ).toThrow(/lastReplyId/);
    }
  });
});

describe("after pick & parentQuoteId validation", () => {
  it("accepts valid after picks and rejects malformed ones", () => {
    expect(isValidQuotePick({ kind: "after", id: "msg_1" })).toBe(true);
    expect(isValidQuotePick({ kind: "after", id: "msg_1", inclusive: true })).toBe(true);
    expect(isValidQuotePick({ kind: "after", id: "msg_1", inclusive: false })).toBe(true);
    expect(isValidQuotePick({ kind: "after", id: "" })).toBe(false);
    expect(isValidQuotePick({ kind: "after" })).toBe(false);
    expect(isValidQuotePick({ kind: "after", id: "msg_1", inclusive: "yes" })).toBe(false);
  });

  it("validates optional parentQuoteId on metadata", () => {
    expect(
      isValidQuoteMetadata({
        pick: { kind: "after", id: "msg_1" },
        full: false,
        parentQuoteId: "cmd_prev",
      }),
    ).toBe(true);
    expect(
      isValidQuoteMetadata({
        pick: { kind: "after", id: "msg_1" },
        full: false,
        parentQuoteId: "",
      }),
    ).toBe(false);
    expect(
      isValidQuoteMetadata({
        pick: { kind: "after", id: "msg_1" },
        full: false,
        parentQuoteId: 42,
      }),
    ).toBe(false);
  });
});

describe("time pick validation", () => {
  it("accepts valid time picks and rejects malformed ones", () => {
    expect(isValidQuotePick({ kind: "time", from: "00:07" })).toBe(true);
    expect(isValidQuotePick({ kind: "time", from: "12-27 00:07" })).toBe(true);
    expect(isValidQuotePick({ kind: "time", from: "2026-12-27T00:07:00Z" })).toBe(true);
    expect(isValidQuotePick({ kind: "time", from: "" })).toBe(false);
    expect(isValidQuotePick({ kind: "time", from: "   " })).toBe(false);
    expect(isValidQuotePick({ kind: "time", from: 123 })).toBe(false);
    expect(isValidQuotePick({ kind: "time" })).toBe(false);
  });

  it("validates time pick in metadata", () => {
    expect(
      isValidQuoteMetadata({
        pick: { kind: "time", from: "00:07" },
        full: false,
      }),
    ).toBe(true);
    expect(
      isValidQuoteMetadata({
        pick: { kind: "time", from: "12-27 00:07" },
        full: true,
        notes: "check this",
      }),
    ).toBe(true);
    expect(
      isValidQuoteMetadata({
        pick: { kind: "time", from: "" },
        full: false,
      }),
    ).toBe(false);
    expect(
      isValidQuoteMetadata({
        pick: { kind: "time", from: "   " },
        full: false,
      }),
    ).toBe(false);
    expect(
      isValidQuoteMetadata({
        pick: { kind: "time" },
        full: false,
      }),
    ).toBe(false);
  });
});
