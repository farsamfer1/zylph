import { describe, expect, it } from "vitest";
import {
  buildFtsQuery,
  FTS_WEIGHTS,
  foldText,
  foldedPrefixBounds,
  SEARCH_GROUP_LIMIT,
  SEARCH_TRACK_LIMIT_DEFAULT,
  sortTitle,
  tokenizeSearchText,
} from "../../../src/main/db/fts";

describe("foldText / sortTitle", () => {
  it("strips diacritics, ligatures and case", () => {
    expect(foldText("Sigur Rós")).toBe("sigur ros");
    expect(foldText("Ágætis byrjun")).toBe("agaetis byrjun");
    expect(foldText("Björk — Jóga")).toBe("bjork — joga");
    expect(foldText("Straße")).toBe("strasse");
    expect(foldText("Œuvre")).toBe("oeuvre");
    expect(foldText("  Hello   World  ")).toBe("hello world");
  });

  it("leaves RTL and CJK text intact", () => {
    expect(foldText("أغنية الغروب")).toBe("أغنية الغروب");
    expect(foldText("夜の音楽")).toBe("夜の音楽");
    expect(foldText("שיר עברי")).toBe("שיר עברי");
  });

  it("removes exactly one leading article for the sort key", () => {
    expect(sortTitle("The Beatles")).toBe("beatles");
    expect(sortTitle("A Day in the Life")).toBe("day in the life");
    expect(sortTitle("An Awesome Wave")).toBe("awesome wave");
    expect(sortTitle("The The")).toBe("the");
    expect(sortTitle("There There")).toBe("there there");
    expect(sortTitle("Ólafur Arnalds")).toBe("olafur arnalds");
  });
});

describe("tokenizeSearchText / buildFtsQuery", () => {
  it("returns null when there is nothing searchable", () => {
    expect(buildFtsQuery("")).toBeNull();
    expect(buildFtsQuery("   ")).toBeNull();
    expect(buildFtsQuery('*** "')).toBeNull();
  });

  it("makes the last token a prefix query and quotes every token", () => {
    expect(buildFtsQuery("Glas")).toBe('"glas"*');
    expect(buildFtsQuery("sigur ros")).toBe('"sigur" "ros"*');
    expect(buildFtsQuery("  Björk   Jóga ")).toBe('"bjork" "joga"*');
  });

  it("neutralises FTS5 operators and syntax", () => {
    expect(buildFtsQuery('rock OR jazz')).toBe('"rock" "or" "jazz"*');
    expect(buildFtsQuery('NOT(blues) AND -metal:')).toBe('"not" "blues" "and" "metal"*');
    expect(buildFtsQuery('"phrase"*^')).toBe('"phrase"*');
    expect(buildFtsQuery("a:b-c")).toBe('"a" "b" "c"*');
  });

  it("keeps unicode and RTL tokens", () => {
    expect(buildFtsQuery("أغنية الغروب")).toBe('"أغنية" "الغروب"*');
    expect(buildFtsQuery("夜の音楽")).toBe('"夜の音楽"*');
  });

  it("bounds the number of tokens", () => {
    const many = Array.from({ length: 40 }, (_, index) => `word${index}`).join(" ");
    expect(tokenizeSearchText(many)).toHaveLength(16);
    expect(tokenizeSearchText(many)[15]).toBe("word15");
  });

  it("computes prefix bounds for folded-range scans", () => {
    const { lower, upper } = foldedPrefixBounds("esj");
    expect(lower).toBe("esj");
    expect(upper > lower).toBe(true);
    expect("esja" >= lower && "esja" < upper).toBe(true);
    expect("fado" < upper).toBe(false);
  });

  it("exposes the documented bm25 weights and limits", () => {
    expect([...FTS_WEIGHTS]).toEqual([10, 4, 2, 1.5]);
    expect(SEARCH_TRACK_LIMIT_DEFAULT).toBe(50);
    expect(SEARCH_GROUP_LIMIT).toBe(8);
  });
});
