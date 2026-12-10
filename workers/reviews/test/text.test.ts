import { describe, expect, it } from "vitest";
import { LEVEL_THRESHOLD_MINUTES, levelFor } from "../src/level";
import { cleanText, cleanWords, hasContact, hasLink, hitsReservedName, hitsWordList, storedWord } from "../src/text";

describe("cleanText", () => {
  it("removes tashkeel and tatweel", () => {
    expect(cleanText("كِتَابٌ")).toBe("كتاب");
    expect(cleanText("جـــميل")).toBe("جميل");
  });

  it("unifies alef, ya and ta marbuta forms", () => {
    expect(cleanText("أ إ آ ٱ")).toBe("ا ا ا ا");
    expect(cleanText("على")).toBe("علي");
    expect(cleanText("مكتبة")).toBe("مكتبه");
  });

  it("collapses a letter repeated three or more times but keeps doubles and digits", () => {
    expect(cleanText("رااااائع")).toBe("راائع");
    expect(cleanText("goood")).toBe("good");
    expect(cleanText("Mantoooooq")).toBe(cleanText("Mantooq"));
    expect(cleanText("good")).toBe("good");
    expect(cleanText("01000000000")).toBe("01000000000");
  });

  it("converts Arabic-Indic and extended digits", () => {
    expect(cleanText("٠١٢٣٤٥٦٧٨٩")).toBe("0123456789");
    expect(cleanText("۰۱۲۳۴۵۶۷۸۹")).toBe("0123456789");
  });

  it("removes zero-width characters and lower-cases Latin", () => {
    expect(cleanText("ك​ل‌ب﻿")).toBe("كلب");
    expect(cleanText("WWW")).toBe("ww");
  });
});

describe("hasLink", () => {
  it.each([
    "زوروا https://example.org/x",
    "www.example",
    "رابط example.com هنا",
    "t.me/channel",
    "EXAMPLE.NET",
    "موقع ex​ample.com",
  ])("refuses %s", (text) => {
    expect(hasLink(text)).toBe(true);
  });

  it.each(["كتاب رائع جدا", "الجزء 3.5 أفضل", "مثلا: أ.د. محمد"])("accepts %s", (text) => {
    expect(hasLink(text)).toBe(false);
  });
});

describe("hasContact", () => {
  it.each([
    "راسلني a.b@mail.co",
    "اتصل 01012345678",
    "اتصل 010 1234 5678",
    "اتصل 010-1234-5678",
    "اتصل (010) 123.45.678",
    "اتصل ٠١٠١٢٣٤٥٦٧٨",
    "اتصل ٠١٠ ١٢٣ ٤٥٦٧٨",
    "0​1​0​1​2​3​4​5",
  ])("refuses %s", (text) => {
    expect(hasContact(text)).toBe(true);
  });

  it.each(["سمعته 3 مرات", "عام 1445 هجري", "1234567"])("accepts %s", (text) => {
    expect(hasContact(text)).toBe(false);
  });
});

describe("word list", () => {
  const entries = [
    { word: storedWord("كلمة سيئة")!, kind: "word" as const },
    { word: storedWord("سب")!, kind: "word" as const },
    { word: storedWord("منطوق")!, kind: "reserved_name" as const },
    { word: storedWord("Support Team")!, kind: "reserved_name" as const },
  ];

  it("stores entries cleaned", () => {
    expect(storedWord("  كَلِمَةٌ   سَيِّئَةٌ ")).toBe("كلمه سيئه");
    expect(storedWord("   ")).toBeNull();
    expect(storedWord("ab".repeat(31))).toBeNull();
  });

  it("matches whole words and phrases after cleaning", () => {
    expect(hitsWordList("هذه كَلِمَـةٌ سيئة!", entries)).toBe(true);
    expect(hitsWordList("لا سب هنا", entries)).toBe(true);
    expect(hitsWordList("سبب وجيه", entries)).toBe(false);
  });

  it("ignores reserved names in comment checks", () => {
    expect(hitsWordList("منطوق رائع", entries)).toBe(false);
  });

  it("matches a reserved name contained in a name, spaces removed", () => {
    expect(hitsReservedName("فريق مَنْطُوق", entries)).toBe(true);
    expect(hitsReservedName("TheSupportTeam1", entries)).toBe(true);
    expect(hitsReservedName("أبو عمر", entries)).toBe(false);
  });

  it("cleans words to letters and digits", () => {
    expect(cleanWords("أهلاً، بِك!")).toBe("اهلا بك");
  });
});

describe("levelFor", () => {
  it("pins the app's eight thresholds", () => {
    expect(LEVEL_THRESHOLD_MINUTES).toEqual([0, 480, 960, 2400, 6000, 18000, 42000, 90000]);
  });

  it("maps total seconds to levels", () => {
    expect(levelFor(0)).toBe(0);
    expect(levelFor(480 * 60 - 1)).toBe(0);
    expect(levelFor(480 * 60)).toBe(1);
    expect(levelFor(36_000)).toBe(1);
    expect(levelFor(6000 * 60)).toBe(4);
    expect(levelFor(90000 * 60)).toBe(7);
    expect(levelFor(1e12)).toBe(7);
    expect(levelFor(Number.NaN)).toBe(0);
  });
});
